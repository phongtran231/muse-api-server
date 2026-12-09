'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const cryptoUtils = require('../src/utils/crypto');
const credentials = require('../src/core/credentials');
const {
  createProxySyncService,
  validateSyncPayload,
  normalizeProxyEntry,
  STATE_SETTING_KEY
} = require('../src/services/proxySync');

function createInMemorySettingModel(initial = {}) {
  const store = new Map(Object.entries(initial));

  return {
    store,
    findOne(query) {
      const doc = store.get(query.key) || null;
      const result = doc ? structuredClone(doc) : null;
      return {
        lean: async () => result,
        then: (resolve, reject) => Promise.resolve(result).then(resolve, reject)
      };
    },
    async findOneAndUpdate(query, update) {
      const key = query.key;
      const current = store.get(key) || { key, value: {} };
      const next = structuredClone(current);
      if (update.$set) {
        Object.assign(next, structuredClone(update.$set));
      }
      store.set(key, next);
      return structuredClone(next);
    },
    async updateOne(query, update) {
      const key = query.key;
      const current = store.get(key) || { key, value: { proxies: [], meta: [] } };
      const next = structuredClone(current);
      if (update.$setOnInsert && !store.has(key)) {
        Object.assign(next, structuredClone(update.$setOnInsert));
      }
      if (update.$pull?.['value.meta']?.proxy?.$in) {
        const drop = new Set(update.$pull['value.meta'].proxy.$in);
        next.value.meta = (next.value.meta || []).filter((m) => !drop.has(m.proxy));
      }
      if (update.$addToSet?.['value.proxies']?.$each) {
        const set = new Set(next.value.proxies || []);
        for (const p of update.$addToSet['value.proxies'].$each) set.add(p);
        next.value.proxies = [...set];
      }
      if (update.$push?.['value.meta']?.$each) {
        next.value.meta = [...(next.value.meta || []), ...structuredClone(update.$push['value.meta'].$each)];
      }
      store.set(key, next);
      return { acknowledged: true };
    }
  };
}

function createFakePool(initial = []) {
  let entries = [...initial];
  const saveCalls = [];
  const checkCalls = [];

  return {
    saveCalls,
    checkCalls,
    list: () => [...entries],
    aliveCount: () => entries.length,
    status: () => entries.map((proxy) => ({ proxy, alive: true, expired: false })),
    async save(next) {
      saveCalls.push([...next]);
      entries = [...next];
      return [...entries];
    },
    async checkAll() {
      checkCalls.push(Date.now());
    }
  };
}

function createExpressAdapter() {
  try {
    return require('express');
  } catch (_) {
    // Fallback minimalist Express Router adapter when node_modules is absent.
    function Router() {
      const layers = [];
      const router = {
        layers,
        use(fn) {
          layers.push({ method: null, path: null, fn });
        },
        get(routePath, fn) {
          layers.push({ method: 'GET', path: routePath, fn });
        },
        put(routePath, fn) {
          layers.push({ method: 'PUT', path: routePath, fn });
        },
        async handle(req, res) {
          const middlewares = layers.filter((l) => l.method === null && l.fn.length < 4);
          const errorHandlers = layers.filter((l) => l.method === null && l.fn.length === 4);
          const route = layers.find((l) => l.method === req.method && l.path === req.path);

          const dispatchError = async (err) => {
            for (const eh of errorHandlers) {
              let nextCalled = false;
              await eh.fn(err, req, res, () => { nextCalled = true; });
              if (!nextCalled || res.writableEnded) return;
            }
          };

          try {
            for (const mw of middlewares) {
              let nextCalled = false;
              await new Promise((resolve, reject) => {
                const next = (err) => {
                  if (err) return reject(err);
                  nextCalled = true;
                  return resolve();
                };
                Promise.resolve(mw.fn(req, res, next))
                  .then(() => { if (!nextCalled && res.writableEnded) resolve(); })
                  .catch(reject);
              });
              if (res.writableEnded) return;
              if (!nextCalled) break;
            }
            if (!route) {
              res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
              return;
            }
            await route.fn(req, res);
          } catch (err) {
            await dispatchError(err);
          }
        }
      };
      return router;
    }

    const express = () => ({});
    express.Router = Router;
    return express;
  }
}

function loadRouteModule({ securityConfig, service } = {}) {
  const express = createExpressAdapter();
  const noopLogger = { child: () => noopLogger, info() {}, warn() {}, error() {} };
  const filename = path.join(ROOT, 'src', 'routes', 'proxySync.js');
  const mocks = {
    express,
    '../config': { security: securityConfig || { adminApiKey: 'admin_key_123456789012345678901234', proxySyncToken: '' } },
    '../logger': { logger: noopLogger },
    '../utils/crypto': cryptoUtils,
    '../services/proxySync': service || require('../src/services/proxySync')
  };

  const context = {
    module: { exports: {} },
    exports: {},
    require(id) {
      if (Object.hasOwn(mocks, id)) return mocks[id];
      if (id.startsWith('.')) return require(path.resolve(path.dirname(filename), id));
      return require(id);
    },
    __filename: filename,
    __dirname: path.dirname(filename),
    Buffer,
    URL,
    Promise,
    process,
    setTimeout,
    clearTimeout
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return context.module.exports;
}

async function startProxySyncHttpServer({ router, mountPath = '/api/v1/proxy-sync' }) {
  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;

    let body;
    if (rawBody) {
      try {
        body = JSON.parse(rawBody);
      } catch (err) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: { code: 'INVALID_JSON', message: err.message } }));
        return;
      }
    }

    if (!parsedUrl.pathname.startsWith(mountPath)) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'Not found' } }));
      return;
    }

    const subPath = parsedUrl.pathname.slice(mountPath.length) || '/';
    const expressReq = {
      method: req.method,
      path: subPath,
      url: subPath + parsedUrl.search,
      query: Object.fromEntries(parsedUrl.searchParams.entries()),
      headers: req.headers,
      body,
      id: 'req_test_1',
      get(name) {
        const val = req.headers[String(name).toLowerCase()];
        return Array.isArray(val) ? val[0] : val;
      }
    };

    let statusCode = 200;
    const expressRes = {
      writableEnded: false,
      status(code) {
        statusCode = code;
        return this;
      },
      setHeader(k, v) {
        res.setHeader(k, v);
      },
      json(payload) {
        this.writableEnded = true;
        res.statusCode = statusCode;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
        return this;
      }
    };

    if (typeof router.handle === 'function' && router.layers) {
      await router.handle(expressReq, expressRes);
    } else {
      await new Promise((resolve, reject) => {
        router(expressReq, expressRes, (err) => (err ? reject(err) : resolve()));
      });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}${mountPath}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function makeValidPayload(overrides = {}) {
  return {
    sync_id: '20261209-101000-ab12',
    mode: 'replace',
    source_node: {
      id: 'node-us-1',
      name: 'US West Proxy Node',
      rotated_at: '2026-12-09T10:09:00.000Z'
    },
    expires_at: '2026-12-09T10:20:00.000Z',
    pools: {
      default: [
        {
          id: 'us_ca_1',
          url: 'http://user1:pass1@198.51.100.10:18001',
          http_url: 'http://user1:pass1@198.51.100.10:18001',
          socks_url: 'socks5://user1:pass1@198.51.100.10:19001'
        },
        {
          id: 'us_ca_2',
          http_url: 'http://user2:pass2@198.51.100.11:18002',
          socks_url: 'socks5://user2:pass2@198.51.100.11:19002'
        }
      ],
      rotating: {
        http_url: 'http://user:pass@198.51.100.10:18000',
        socks_url: 'socks5://user:pass@198.51.100.10:19000'
      }
    },
    ...overrides
  };
}

test('validateSyncPayload rejects invalid payloads and counts malformed URLs without dropping valid ones', () => {
  assert.deepEqual(
    validateSyncPayload(makeValidPayload({ sync_id: '   ' })).code,
    'INVALID_SYNC_ID'
  );
  assert.equal(
    validateSyncPayload(makeValidPayload({ sync_id: 'x'.repeat(129) })).code,
    'INVALID_SYNC_ID'
  );
  assert.equal(
    validateSyncPayload(makeValidPayload({ mode: 'append' })).code,
    'UNSUPPORTED_MODE'
  );
  assert.equal(
    validateSyncPayload(makeValidPayload({ source_node: { id: '' } })).code,
    'INVALID_SOURCE_NODE'
  );
  assert.equal(
    validateSyncPayload(makeValidPayload({ expires_at: 'not-a-timestamp' })).code,
    'INVALID_EXPIRES_AT'
  );
  assert.equal(
    validateSyncPayload(makeValidPayload({ pools: { default: [] } })).code,
    'EMPTY_PROXY_LIST'
  );
  assert.equal(
    validateSyncPayload(makeValidPayload({ pools: { default: ['not-a-url', 'ftp://1.2.3.4:21', 'pool'] } })).code,
    'EMPTY_PROXY_LIST'
  );

  const mixed = validateSyncPayload(makeValidPayload({
    pools: {
      default: [
        'http://user:pass@198.51.100.1:18001',
        '198.51.100.2:8080:u2:p2',
        { socks_url: 'socks5://u3:p3@198.51.100.3:19001' },
        'bad-proxy-string',
        { url: 'http://198.51.100.4:99999' },
        {}
      ]
    }
  }));

  assert.equal(mixed.ok, true);
  assert.equal(mixed.data.rejected_count, 3);
  assert.deepEqual(mixed.data.wake_urls, [
    'http://user:pass@198.51.100.1:18001',
    'http://u2:p2@198.51.100.2:8080',
    'socks5://u3:p3@198.51.100.3:19001'
  ]);
  assert.deepEqual(mixed.data.job_urls, mixed.data.wake_urls);
  assert.equal(normalizeProxyEntry('1.2.3.4:0'), null);
});

test('applySync atomically replaces wake and job pools, supports overrides, and preserves live pools on invalid payload', async () => {
  const wakePool = createFakePool(['http://old-wake:8080']);
  const jobPool = createFakePool(['http://old-job:8080', 'http://old-job-2:8080']);
  const settingModel = createInMemorySettingModel();
  let tick = 0;
  const timestamps = ['2026-12-09T10:10:00.000Z', '2026-12-09T10:20:00.000Z'];

  const service = createProxySyncService({
    wakePool,
    jobPool,
    settingModel,
    serviceId: 'muse-api-1',
    serviceName: 'Muse API Server',
    nowFn: () => timestamps[tick++] || '2026-12-09T10:30:00.000Z'
  });

  // Invalid empty payload leaves existing pools completely untouched.
  const badRes = await service.applySync(makeValidPayload({ pools: { default: [] } }));
  assert.equal(badRes.ok, false);
  assert.equal(badRes.status, 400);
  assert.equal(badRes.code, 'EMPTY_PROXY_LIST');
  assert.deepEqual(wakePool.list(), ['http://old-wake:8080']);
  assert.deepEqual(jobPool.list(), ['http://old-job:8080', 'http://old-job-2:8080']);
  assert.equal(wakePool.saveCalls.length, 0);

  // Valid default sync replaces both wake and job pools.
  const res1 = await service.applySync(makeValidPayload());
  assert.deepEqual(res1, {
    ok: true,
    sync_id: '20261209-101000-ab12',
    idempotent_replay: false,
    service_id: 'muse-api-1',
    replaced: {
      previous_count: 3,
      applied_count: 2,
      rejected_count: 0
    },
    pools_applied: { wake: 2, job: 2 },
    applied_at: '2026-12-09T10:10:00.000Z'
  });
  assert.deepEqual(wakePool.list(), [
    'http://user1:pass1@198.51.100.10:18001',
    'http://user2:pass2@198.51.100.11:18002'
  ]);
  assert.deepEqual(jobPool.list(), [
    'http://user1:pass1@198.51.100.10:18001',
    'http://user2:pass2@198.51.100.11:18002'
  ]);

  // Overrides: pools.wake and pools.job replace each pool independently.
  const res2 = await service.applySync(makeValidPayload({
    sync_id: '20261209-102000-cd34',
    source_node: { id: 'node-eu-2', name: 'EU Node', rotated_at: null },
    pools: {
      default: ['http://fallback:8080'],
      wake: ['http://wake-only:18001'],
      job: ['socks5://job-a:19001', 'socks5://job-b:19002']
    }
  }));
  assert.equal(res2.ok, true);
  assert.equal(res2.idempotent_replay, false);
  assert.deepEqual(res2.replaced, { previous_count: 2, applied_count: 3, rejected_count: 0 });
  assert.deepEqual(res2.pools_applied, { wake: 1, job: 2 });
  assert.deepEqual(wakePool.list(), ['http://wake-only:18001']);
  assert.deepEqual(jobPool.list(), ['socks5://job-a:19001', 'socks5://job-b:19002']);

  const savedState = settingModel.store.get(STATE_SETTING_KEY)?.value;
  assert.equal(savedState.last_sync_id, '20261209-102000-cd34');
  assert.equal(savedState.current_node_id, 'node-eu-2');
});

test('applySync is idempotent across sequential and concurrent duplicate sync_id retries', async () => {
  const wakePool = createFakePool();
  const jobPool = createFakePool();
  const settingModel = createInMemorySettingModel();
  const service = createProxySyncService({
    wakePool,
    jobPool,
    settingModel,
    serviceId: 'muse-api-1',
    nowFn: () => '2026-12-09T10:10:00.000Z'
  });

  const payload = makeValidPayload({ sync_id: 'sync-dup-01' });

  // Fire two identical syncs concurrently: only one write must occur.
  const [first, second] = await Promise.all([
    service.applySync(payload),
    service.applySync(payload)
  ]);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.idempotent_replay, false);
  assert.equal(second.idempotent_replay, true);
  assert.equal(wakePool.saveCalls.length, 1);
  assert.equal(jobPool.saveCalls.length, 1);

  // Subsequent sequential retry also replays without rewriting pools.
  const third = await service.applySync(payload);
  assert.equal(third.idempotent_replay, true);
  assert.deepEqual(third.pools_applied, { wake: 2, job: 2 });
  assert.equal(wakePool.saveCalls.length, 1);
  assert.equal(jobPool.saveCalls.length, 1);
});

test('proxySync integration with real createProxyPool replaces proxy_pool and job_proxy_pool', async () => {
  const settingModel = createInMemorySettingModel();
  const noopLogger = { child: () => noopLogger, info() {}, warn() {}, error() {} };
  const filename = path.join(ROOT, 'src', 'services', 'proxyPool.js');
  const context = {
    module: { exports: {} },
    require(id) {
      if (id === '../models') return { Setting: settingModel };
      if (id === '../core/credentials') return credentials;
      if (id === '../logger') return { logger: noopLogger };
      if (id.startsWith('.')) return require(path.resolve(path.dirname(filename), id));
      return require(id);
    },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    URL,
    Date,
    Map,
    Set
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  const realProxyPool = context.module.exports;

  await realProxyPool.save(['http://stale-wake:8080']);
  await realProxyPool.job.save(['http://stale-job:8080']);

  const service = createProxySyncService({
    wakePool: realProxyPool,
    jobPool: realProxyPool.job,
    settingModel,
    serviceId: 'muse-real-pool'
  });

  const result = await service.applySync(makeValidPayload({
    pools: {
      default: ['http://fresh1:18001', 'socks5://fresh2:19001']
    }
  }));

  assert.equal(result.ok, true);
  assert.equal(result.replaced.previous_count, 2);
  assert.equal(result.replaced.applied_count, 2);
  assert.deepEqual([...realProxyPool.list()], ['http://fresh1:18001', 'socks5://fresh2:19001']);
  assert.deepEqual([...realProxyPool.job.list()], ['http://fresh1:18001', 'socks5://fresh2:19001']);
});

test('HTTP server auth, GET /health, GET /, and PUT / enforce Proxy Sync v1 contract over localhost', async (t) => {
  const wakePool = createFakePool();
  const jobPool = createFakePool();
  const settingModel = createInMemorySettingModel();
  const service = createProxySyncService({
    wakePool,
    jobPool,
    settingModel,
    serviceId: 'muse-http-1',
    serviceName: 'Muse API Server',
    nowFn: () => '2026-12-09T10:15:00.000Z'
  });

  const securityConfig = {
    adminApiKey: 'admin_key_fallback_secret_1234567890',
    proxySyncToken: 'sync_token_primary_secret_1234567890'
  };

  const routerModule = loadRouteModule({ securityConfig, service });
  const srv = await startProxySyncHttpServer({ router: routerModule });
  t.after(() => srv.close());

  // 1. Missing token -> 401
  const noAuth = await fetch(`${srv.baseUrl}/health`);
  assert.equal(noAuth.status, 401);
  assert.deepEqual(await noAuth.json(), {
    ok: false,
    error: {
      code: 'UNAUTHORIZED',
      message: 'Missing or invalid proxy sync token.'
    }
  });

  // 2. Wrong token -> 401
  const badAuth = await fetch(srv.baseUrl, {
    headers: { Authorization: 'Bearer wrong-token' }
  });
  assert.equal(badAuth.status, 401);

  // 3. Valid PROXY_SYNC_TOKEN -> 200 GET /health (initial empty state)
  const healthBefore = await fetch(`${srv.baseUrl}/health`, {
    headers: { Authorization: `Bearer ${securityConfig.proxySyncToken}` }
  });
  assert.equal(healthBefore.status, 200);
  assert.deepEqual(await healthBefore.json(), {
    ok: true,
    service_id: 'muse-http-1',
    service_name: 'Muse API Server',
    protocol_support: ['http', 'socks5'],
    pools: ['wake', 'job'],
    current_node_id: null,
    current_proxy_count: 0,
    last_synced_at: null
  });

  // 4. PUT / with X-Sync-Token header & X-Sync-Id -> 200
  const payload = makeValidPayload({
    sync_id: '20261209-101500-http1',
    pools: {
      default: [
        'http://user1:pass1@198.51.100.10:18001',
        'bad-entry'
      ]
    }
  });
  const putRes = await fetch(`${srv.baseUrl}?check=true`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-Sync-Token': securityConfig.proxySyncToken,
      'X-Sync-Id': payload.sync_id
    },
    body: JSON.stringify(payload)
  });
  assert.equal(putRes.status, 200);
  const putJson = await putRes.json();
  assert.deepEqual(putJson, {
    ok: true,
    sync_id: '20261209-101500-http1',
    idempotent_replay: false,
    service_id: 'muse-http-1',
    replaced: { previous_count: 0, applied_count: 1, rejected_count: 1 },
    pools_applied: { wake: 1, job: 1 },
    applied_at: '2026-12-09T10:15:00.000Z'
  });
  assert.equal(wakePool.checkCalls.length, 1);
  assert.equal(jobPool.checkCalls.length, 1);

  // 5. GET /health and GET / reflect updated state
  const healthAfter = await fetch(`${srv.baseUrl}/health`, {
    headers: { Authorization: `Bearer ${securityConfig.proxySyncToken}` }
  });
  assert.equal(healthAfter.status, 200);
  assert.deepEqual(await healthAfter.json(), {
    ok: true,
    service_id: 'muse-http-1',
    service_name: 'Muse API Server',
    protocol_support: ['http', 'socks5'],
    pools: ['wake', 'job'],
    current_node_id: 'node-us-1',
    current_proxy_count: 1,
    last_synced_at: '2026-12-09T10:15:00.000Z'
  });

  const statusAfter = await fetch(srv.baseUrl, {
    headers: { Authorization: `Bearer ${securityConfig.proxySyncToken}` }
  });
  assert.equal(statusAfter.status, 200);
  assert.deepEqual(await statusAfter.json(), {
    ok: true,
    service_id: 'muse-http-1',
    current_node_id: 'node-us-1',
    last_sync_id: '20261209-101500-http1',
    last_synced_at: '2026-12-09T10:15:00.000Z',
    expires_at: '2026-12-09T10:20:00.000Z',
    pools: {
      wake: { total: 1, alive: 1 },
      job: { total: 1, alive: 1 }
    }
  });

  // 6. Invalid PUT returns 400 with exact error envelope
  const invalidPut = await fetch(srv.baseUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${securityConfig.proxySyncToken}`
    },
    body: JSON.stringify(makeValidPayload({ mode: 'merge' }))
  });
  assert.equal(invalidPut.status, 400);
  const invalidJson = await invalidPut.json();
  assert.equal(invalidJson.ok, false);
  assert.equal(invalidJson.error.code, 'UNSUPPORTED_MODE');

  // 7. Mismatched X-Sync-Id header returns 400
  const mismatchPut = await fetch(srv.baseUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${securityConfig.proxySyncToken}`,
      'X-Sync-Id': 'different-id'
    },
    body: JSON.stringify(payload)
  });
  assert.equal(mismatchPut.status, 400);
  assert.equal((await mismatchPut.json()).error.code, 'SYNC_ID_MISMATCH');
});

test('ADMIN_API_KEY fallback authorizes proxy sync when PROXY_SYNC_TOKEN is unset', async (t) => {
  const wakePool = createFakePool();
  const jobPool = createFakePool();
  const settingModel = createInMemorySettingModel();
  const service = createProxySyncService({ wakePool, jobPool, settingModel, serviceId: 'muse-fallback' });

  const adminKey = 'admin_key_only_fallback_123456789012';
  const routerModule = loadRouteModule({
    securityConfig: { adminApiKey: adminKey, proxySyncToken: '' },
    service
  });
  const srv = await startProxySyncHttpServer({ router: routerModule });
  t.after(() => srv.close());

  const res = await fetch(`${srv.baseUrl}/health`, {
    headers: { Authorization: `Bearer ${adminKey}` }
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);

  const resHeader = await fetch(srv.baseUrl, {
    headers: { 'X-Sync-Token': adminKey }
  });
  assert.equal(resHeader.status, 200);
  assert.equal((await resHeader.json()).ok, true);
});

test('src/app.js configures CORS PUT + sync headers and mounts /api/v1/proxy-sync', () => {
  const mounted = [];
  let corsConfig = null;
  const fakeApp = {
    disable() {},
    set() {},
    use(...args) {
      if (typeof args[0] === 'string') mounted.push({ path: args[0], handler: args[1] });
    },
    get() {}
  };
  const fakeExpress = () => fakeApp;
  fakeExpress.json = () => () => {};
  fakeExpress.static = () => () => {};

  const fakeProxySyncRouter = { marker: 'proxy-sync-router' };
  const noopMiddleware = () => () => {};
  const noopLogger = { child: () => noopLogger, info() {}, warn() {}, error() {} };
  const filename = path.join(ROOT, 'src', 'app.js');

  const mocks = {
    express: fakeExpress,
    helmet: () => () => {},
    cors: (opts) => { corsConfig = opts; return () => {}; },
    'pino-http': () => () => {},
    pino: { stdSerializers: { err: (e) => e } },
    './config': {
      server: { trustProxy: 1, corsOrigins: ['*'], jsonBodyLimit: '40mb', publicBaseUrl: 'http://localhost:8080' },
      security: { metricsToken: '', adminApiKey: 'a'.repeat(32) }
    },
    './logger': { logger: noopLogger },
    './middleware/requestId': { requestId: () => {} },
    './middleware/rateLimit': { ipRateLimit: () => {} },
    './middleware/errorHandler': { notFound: noopMiddleware, errorHandler: noopMiddleware },
    './metrics': { metricsMiddleware: () => {}, render: () => '' },
    './services/dispatcher': { dispatcher: { stopping: false, stats: () => ({}) } },
    './utils/crypto': cryptoUtils,
    './docs/openapi': { buildOpenApiSpec: () => ({ info: { version: '1.0.0' } }) },
    './routes/health': {},
    './routes/dashboard': {},
    './routes/proxySync': fakeProxySyncRouter,
    './routes': {},
    './errors': { ApiError: Error, ErrorCodes: {} }
  };

  const context = {
    module: { exports: {} },
    require(id) {
      if (Object.hasOwn(mocks, id)) return mocks[id];
      return require(id);
    },
    __dirname: path.dirname(filename),
    __filename: filename
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });

  context.module.exports.createApp();

  assert.ok(corsConfig.methods.includes('PUT'));
  assert.ok(corsConfig.allowedHeaders.includes('X-Sync-Id'));
  assert.ok(corsConfig.allowedHeaders.includes('X-Sync-Token'));
  const mount = mounted.find((m) => m.path === '/api/v1/proxy-sync');
  assert.ok(mount, '/api/v1/proxy-sync must be mounted in createApp');
  assert.equal(mount.handler, fakeProxySyncRouter);
});
