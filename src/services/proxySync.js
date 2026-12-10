'use strict';

const { normalizeProxy, POOL_PROXY } = require('../core/credentials');

const STATE_SETTING_KEY = 'proxy_sync_state';
const MAX_SYNC_ID_LENGTH = 128;
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pickRawProxyString(entry) {
  if (typeof entry === 'string') return entry;
  if (!isPlainObject(entry)) return null;
  for (const key of ['url', 'http_url', 'socks_url']) {
    const val = entry[key];
    if (typeof val === 'string' && val.trim() !== '') return val;
  }
  return null;
}

/**
 * Normalizes and strictly validates a single proxy entry from a Proxy Sync v1 payload.
 * Accepts either a string or an object with { url | http_url | socks_url }.
 * Returns a normalized proxy URL string or null if malformed.
 */
function normalizeProxyEntry(entry) {
  const raw = pickRawProxyString(entry);
  if (typeof raw !== 'string') return null;

  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  const normalized = normalizeProxy(trimmed);
  if (!normalized || normalized === POOL_PROXY) return null;

  let parsed;
  try {
    parsed = new URL(normalized);
  } catch (_) {
    return null;
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol.toLowerCase())) return null;
  if (!parsed.hostname) return null;

  if (parsed.port !== '') {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }

  return normalized;
}

function extractPoolUrls(entries) {
  const urls = [];
  const seen = new Set();
  let rejectedCount = 0;

  for (const item of entries) {
    const normalized = normalizeProxyEntry(item);
    if (!normalized) {
      rejectedCount += 1;
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      urls.push(normalized);
    }
  }

  return { urls, rejectedCount };
}

function parseOptionalIsoDate(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false };
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(trimmed)) return { ok: false };
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return { ok: false };
  return { ok: true, value: new Date(ms).toISOString() };
}

/**
 * Pure boundary validator for PUT /api/v1/proxy-sync payloads.
 * Returns { ok: true, data } or { ok: false, status: 400, code, message }.
 */
function validateSyncPayload(body) {
  if (!isPlainObject(body)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PAYLOAD',
      message: 'Request body must be a JSON object.'
    };
  }

  const syncId = typeof body.sync_id === 'string' ? body.sync_id.trim() : '';
  if (!syncId || syncId.length > MAX_SYNC_ID_LENGTH) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SYNC_ID',
      message: `sync_id must be a non-empty string of at most ${MAX_SYNC_ID_LENGTH} characters.`
    };
  }

  if (body.mode !== 'replace') {
    return {
      ok: false,
      status: 400,
      code: 'UNSUPPORTED_MODE',
      message: 'Unsupported sync mode. Only "replace" is supported.'
    };
  }

  if (!isPlainObject(body.source_node)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SOURCE_NODE',
      message: 'source_node must be an object with a non-empty id.'
    };
  }

  const sourceId = typeof body.source_node.id === 'string' ? body.source_node.id.trim() : '';
  if (!sourceId) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SOURCE_NODE',
      message: 'source_node.id must be a non-empty string.'
    };
  }

  const rotatedAtParsed = parseOptionalIsoDate(body.source_node.rotated_at);
  const sourceNode = {
    id: sourceId,
    name: typeof body.source_node.name === 'string' && body.source_node.name.trim()
      ? body.source_node.name.trim()
      : null,
    rotated_at: rotatedAtParsed.ok ? rotatedAtParsed.value : null
  };

  const expiresParsed = parseOptionalIsoDate(body.expires_at);
  if (!expiresParsed.ok) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_EXPIRES_AT',
      message: 'expires_at must be a valid ISO-8601 timestamp string or null.'
    };
  }

  if (!isPlainObject(body.pools)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_POOLS',
      message: 'pools must be an object containing proxy arrays.'
    };
  }

  for (const key of ['default', 'wake', 'job']) {
    if (body.pools[key] !== undefined && !Array.isArray(body.pools[key])) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_POOLS',
        message: `pools.${key} must be an array when provided.`
      };
    }
  }

  const defaultRaw = body.pools.default;
  const wakeRaw = body.pools.wake !== undefined ? body.pools.wake : defaultRaw;
  const jobRaw = body.pools.job !== undefined ? body.pools.job : defaultRaw;

  if (!wakeRaw || !jobRaw) {
    return {
      ok: false,
      status: 400,
      code: 'EMPTY_PROXY_LIST',
      message: 'Both wake and job proxy lists must resolve to at least one valid proxy.'
    };
  }

  let wakeUrls;
  let jobUrls;
  let rejectedCount;

  if (wakeRaw === jobRaw) {
    const parsed = extractPoolUrls(wakeRaw);
    wakeUrls = parsed.urls;
    jobUrls = parsed.urls;
    rejectedCount = parsed.rejectedCount;
  } else {
    const wakeParsed = extractPoolUrls(wakeRaw);
    const jobParsed = extractPoolUrls(jobRaw);
    wakeUrls = wakeParsed.urls;
    jobUrls = jobParsed.urls;
    rejectedCount = wakeParsed.rejectedCount + jobParsed.rejectedCount;
  }

  if (wakeUrls.length === 0 || jobUrls.length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'EMPTY_PROXY_LIST',
      message: 'Resulting wake and job proxy lists must each contain at least one valid proxy.'
    };
  }

  return {
    ok: true,
    data: {
      sync_id: syncId,
      mode: 'replace',
      source_node: sourceNode,
      expires_at: expiresParsed.value,
      wake_urls: wakeUrls,
      job_urls: jobUrls,
      rejected_count: rejectedCount
    }
  };
}

function getPoolCounts(pool) {
  const list = typeof pool?.list === 'function' ? pool.list() : [];
  const total = list.length;
  let alive = total;
  if (typeof pool?.aliveCount === 'function') {
    alive = pool.aliveCount();
  } else if (typeof pool?.status === 'function') {
    alive = pool.status().filter((entry) => entry && entry.alive !== false && !entry.expired).length;
  }
  return { total, alive };
}

function createProxySyncService({
  wakePool,
  jobPool,
  settingModel,
  serviceId = 'muse-api-server',
  serviceName = 'Muse API Server',
  nowFn = () => new Date(),
  logger = null
} = {}) {
  let syncQueue = Promise.resolve();

  function enqueue(fn) {
    const next = syncQueue.then(fn, fn);
    syncQueue = next.catch(() => {});
    return next;
  }

  function nowIso() {
    const value = nowFn();
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
  }

  async function readState() {
    if (!settingModel || typeof settingModel.findOne !== 'function') return null;
    const query = settingModel.findOne({ key: STATE_SETTING_KEY });
    const doc = query && typeof query.lean === 'function' ? await query.lean() : await query;
    return isPlainObject(doc?.value) ? doc.value : null;
  }

  async function writeState(state) {
    if (!settingModel || typeof settingModel.findOneAndUpdate !== 'function') return;
    await settingModel.findOneAndUpdate(
      { key: STATE_SETTING_KEY },
      {
        $set: {
          key: STATE_SETTING_KEY,
          value: state,
          description: 'Proxy Sync v1 state and last applied sync metadata'
        }
      },
      { upsert: true, new: true }
    );
  }

  async function getHealth() {
    const state = await readState();
    const wakeList = typeof wakePool?.list === 'function' ? wakePool.list() : [];
    const jobList = typeof jobPool?.list === 'function' ? jobPool.list() : [];
    const currentProxyCount = new Set([...wakeList, ...jobList]).size;

    return {
      ok: true,
      service_id: serviceId,
      service_name: serviceName,
      protocol_support: ['http', 'socks5'],
      pools: ['wake', 'job'],
      current_node_id: state?.current_node_id ?? null,
      current_proxy_count: currentProxyCount,
      last_synced_at: state?.last_synced_at ?? null
    };
  }

  async function getStatus() {
    const state = await readState();
    return {
      ok: true,
      service_id: serviceId,
      current_node_id: state?.current_node_id ?? null,
      last_sync_id: state?.last_sync_id ?? null,
      last_synced_at: state?.last_synced_at ?? null,
      expires_at: state?.expires_at ?? null,
      pools: {
        wake: getPoolCounts(wakePool),
        job: getPoolCounts(jobPool)
      }
    };
  }

  async function applySync(body, options = {}) {
    const parsed = validateSyncPayload(body);
    if (!parsed.ok) return parsed;

    const { data } = parsed;
    const headerSyncId = typeof options.syncIdHeader === 'string' ? options.syncIdHeader.trim() : '';
    if (headerSyncId && headerSyncId !== data.sync_id) {
      return {
        ok: false,
        status: 400,
        code: 'SYNC_ID_MISMATCH',
        message: 'X-Sync-Id header does not match body.sync_id.'
      };
    }

    return enqueue(async () => {
      const state = await readState();
      if (state && state.last_sync_id === data.sync_id) {
        return {
          ok: true,
          sync_id: data.sync_id,
          idempotent_replay: true,
          service_id: serviceId,
          replaced: state.replaced || {
            previous_count: 0,
            applied_count: 0,
            rejected_count: 0
          },
          pools_applied: state.pools_applied || { wake: 0, job: 0 },
          applied_at: state.applied_at || state.last_synced_at || nowIso()
        };
      }

      const prevWake = typeof wakePool?.list === 'function' ? wakePool.list() : [];
      const prevJob = typeof jobPool?.list === 'function' ? jobPool.list() : [];
      const previousCount = new Set([...prevWake, ...prevJob]).size;

      const savedWake = (await wakePool.save(data.wake_urls)) || data.wake_urls;
      let savedJob;
      try {
        savedJob = (await jobPool.save(data.job_urls)) || data.job_urls;
      } catch (err) {
        await wakePool.save(prevWake).catch(() => {});
        throw err;
      }

      const appliedCount = new Set([...savedWake, ...savedJob]).size;
      const appliedAt = nowIso();
      const replaced = {
        previous_count: previousCount,
        applied_count: appliedCount,
        rejected_count: data.rejected_count
      };
      const poolsApplied = {
        wake: savedWake.length,
        job: savedJob.length
      };

      await writeState({
        last_sync_id: data.sync_id,
        current_node_id: data.source_node.id,
        source_node: data.source_node,
        last_synced_at: appliedAt,
        expires_at: data.expires_at,
        replaced,
        pools_applied: poolsApplied,
        applied_at: appliedAt
      });

      const runChecks = async () => {
        const tasks = [];
        if (typeof wakePool?.checkAll === 'function') tasks.push(wakePool.checkAll());
        if (typeof jobPool?.checkAll === 'function') tasks.push(jobPool.checkAll());
        if (tasks.length) await Promise.all(tasks);
      };

      if (options.check === true) {
        await runChecks();
      } else {
        runChecks().catch((err) => {
          logger?.warn?.({ err: err?.message }, 'Background proxy sync health check failed');
        });
      }

      logger?.info?.(
        {
          sync_id: data.sync_id,
          source_node_id: data.source_node.id,
          previous_count: previousCount,
          applied_count: appliedCount,
          rejected_count: data.rejected_count
        },
        'Proxy sync applied'
      );

      return {
        ok: true,
        sync_id: data.sync_id,
        idempotent_replay: false,
        service_id: serviceId,
        replaced,
        pools_applied: poolsApplied,
        applied_at: appliedAt
      };
    });
  }

  return {
    getHealth,
    getStatus,
    applySync
  };
}

let defaultInstance = null;

function getDefaultService() {
  if (!defaultInstance) {
    const config = require('../config');
    const { Setting } = require('../models');
    const proxyPool = require('./proxyPool');
    const { logger } = require('../logger');

    defaultInstance = createProxySyncService({
      wakePool: proxyPool,
      jobPool: proxyPool.job,
      settingModel: Setting,
      serviceId: config.security.serviceId,
      serviceName: config.security.serviceName,
      logger: logger.child({ component: 'proxy-sync' })
    });
  }
  return defaultInstance;
}

module.exports = {
  STATE_SETTING_KEY,
  createProxySyncService,
  validateSyncPayload,
  normalizeProxyEntry,
  getDefaultService,
  getHealth: (...args) => getDefaultService().getHealth(...args),
  getStatus: (...args) => getDefaultService().getStatus(...args),
  applySync: (...args) => getDefaultService().applySync(...args)
};
