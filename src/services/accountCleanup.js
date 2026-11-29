'use strict';

/**
 * Daily removal of accounts whose Meta session cookie is dead.
 *
 * Candidates are accounts the pool marked `expired` because the upstream
 * rejected their credentials (last_error.code upstream_auth_failed). Each one is
 * re-checked against muse.ai (GET /api/session through the wake proxy pool) and
 * deleted only when Meta still answers 401; network errors or any other answer
 * keep the account for the next run.
 *
 * Report mode (DEAD_ACCOUNT_REPORT_URL set, every DEAD_ACCOUNT_REPORT_INTERVAL_MIN):
 * the dead accounts are sent as "email|password" lines to the relogin tool and
 * deleted only after it accepted them; accounts without an email cannot be
 * relogged and are kept. Without a URL, ACCOUNT_CLEANUP_ENABLED deletes them daily.
 *
 * One run per interval per deployment: nodes claim the run atomically in the
 * settings collection ("account_cleanup"), so on a multi-node host only one node
 * does it. Other nodes drop deleted accounts from their pool on their next sync.
 * A dry run (list only) can be started from the admin API at any time.
 */

const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');
const config = require('../config');
const { logger, sanitize } = require('../logger');
const { Account, Setting } = require('../models');
const { extractCookie, MUSE_BROWSER_HEADERS } = require('../core/credentials');
const proxyPool = require('./proxyPool');
const { pool } = require('./pool');

const log = logger.child({ component: 'account-cleanup' });
const SETTING_KEY = 'account_cleanup';
const TICK_MS = 5 * 60 * 1000; // how often a node looks whether a run is due
const REPORT_TIMEOUT_MS = 60000;
const EMAIL_RE = /^[^@\s|]+@[^@\s|]+\.[^@\s|]+$/;
const CHECK_CONCURRENCY = 3;
const CHECK_TIMEOUT_MS = 20000;

let timer = null;
let first = null;
let running = null;

const reportCfg = () => config.accountCleanup.report || {};
const reportEnabled = () => Boolean(reportCfg().url);
const intervalMs = () => (reportEnabled() ? (reportCfg().intervalMinutes || 30) * 60e3 : config.accountCleanup.intervalHours * 3600e3);

function reportSource() {
  if (reportCfg().source) return reportCfg().source;
  try { return new URL(config.server.publicBaseUrl).hostname; } catch (e) { return config.server.nodeId; }
}

/** Login email of an account: metadata.email, or the name when it is an email. */
function emailOf(doc) {
  const e = String(doc.metadata?.email || '').trim();
  if (EMAIL_RE.test(e)) return e;
  return EMAIL_RE.test(String(doc.name || '').trim()) ? String(doc.name).trim() : null;
}

/** Sends "email|password" lines to the relogin tool; throws unless it accepted them. */
async function sendReport(lines, { httpPost = axios.post } = {}) {
  const { url, key } = reportCfg();
  const target = new URL(url);
  target.searchParams.set('gateway', reportSource());
  const res = await httpPost(target.toString(), `${lines.join('\n')}\n`, {
    headers: { 'content-type': 'text/plain; charset=utf-8', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    validateStatus: () => true,
    signal: AbortSignal.timeout(REPORT_TIMEOUT_MS)
  });
  if (res.status < 200 || res.status >= 300 || res.data?.ok === false) {
    throw new Error(`relogin tool answered HTTP ${res.status}${res.data?.error ? `: ${String(res.data.error).slice(0, 200)}` : ''}`);
  }
  return res.data || {};
}

function candidatesFilter() {
  return { status: 'expired', 'last_error.code': 'upstream_auth_failed' };
}

/** 'dead' (Meta answered 401), 'alive' (200), or 'unknown' (anything else). */
async function checkCookie(credential, { httpGet = axios.get, pickProxy = () => proxyPool.pick() } = {}) {
  const cookie = extractCookie(credential || '');
  if (!cookie) return { verdict: 'unknown', detail: 'no cookie' };
  const proxy = pickProxy();
  try {
    const res = await httpGet('https://muse.ai/api/session?vm_state=live', {
      headers: { cookie, ...MUSE_BROWSER_HEADERS },
      validateStatus: () => true,
      maxRedirects: 0,
      ...(proxy ? { httpsAgent: new HttpsProxyAgent(proxy), proxy: false } : {}),
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
    });
    if (res.status === 401) return { verdict: 'dead', detail: 'HTTP 401' };
    if (res.status === 200) return { verdict: 'alive', detail: 'HTTP 200' };
    return { verdict: 'unknown', detail: `HTTP ${res.status}` };
  } catch (err) {
    return { verdict: 'unknown', detail: sanitize(err.code || err.message).slice(0, 120) };
  }
}

/**
 * Checks every candidate. Delete mode: deletes the dead ones. Report mode: sends
 * the dead ones with an email to the relogin tool, then deletes those.
 * Returns { candidates, dead, alive, unknown, deleted: [{id,name}], dry_run, ... }.
 */
async function runCleanup({ dryRun = false, check = checkCookie, report = reportEnabled(), send = sendReport } = {}) {
  const docs = await Account.find(candidatesFilter()).select('+credential +login_password').lean();
  const result = { started_at: new Date().toISOString(), dry_run: dryRun, mode: report ? 'report' : 'delete', candidates: docs.length, dead: 0, alive: 0, unknown: 0, deleted: [], kept: [] };
  const dead = [];
  let idx = 0;
  const worker = async () => {
    while (idx < docs.length) {
      const doc = docs[idx++];
      const { verdict, detail } = await check(doc.credential);
      result[verdict] += 1;
      if (verdict === 'dead') dead.push(doc);
      else if (result.kept.length < 50) result.kept.push({ id: doc._id, name: doc.name, verdict, detail });
    }
  };
  await Promise.all(Array.from({ length: CHECK_CONCURRENCY }, worker));

  let toDelete = dead;
  if (report) {
    const withEmail = dead.filter((d) => emailOf(d));
    result.no_email = dead.length - withEmail.length;
    for (const d of dead) if (!emailOf(d) && result.kept.length < 50) result.kept.push({ id: d._id, name: d.name, verdict: 'dead', detail: 'no email: cannot be relogged, kept' });
    result.reported = 0;
    toDelete = [];
    if (withEmail.length && !dryRun) {
      try {
        result.report_response = await send(withEmail.map((d) => `${emailOf(d)}|${d.login_password || ''}`));
        result.reported = withEmail.length;
        toDelete = withEmail;
      } catch (err) {
        result.report_error = sanitize(err.message).slice(0, 300);
        log.warn({ err: result.report_error, accounts: withEmail.length }, 'Dead accounts not accepted by the relogin tool; kept for the next run');
      }
    } else if (dryRun) {
      toDelete = withEmail;
    }
  }
  for (const doc of toDelete) {
    if (dryRun) {
      result.deleted.push({ id: doc._id, name: doc.name, would_delete: true });
      continue;
    }
    // Only delete if it is still expired (an admin may have fixed it meanwhile).
    const del = await Account.deleteOne({ _id: doc._id, ...candidatesFilter() });
    if (del.deletedCount) {
      pool.remove(doc._id);
      result.deleted.push({ id: doc._id, name: doc.name });
    }
  }
  result.finished_at = new Date().toISOString();
  log.info({ dryRun, mode: result.mode, candidates: result.candidates, dead: result.dead, alive: result.alive, unknown: result.unknown, reported: result.reported, noEmail: result.no_email, deleted: dryRun ? 0 : result.deleted.length },
    dryRun ? 'Account cleanup dry run finished' : report ? 'Dead-cookie accounts sent to the relogin tool and removed' : 'Account cleanup finished: accounts with a dead cookie removed');
  return result;
}

/** Atomically claims today's run for this deployment; false when another node already did. */
async function claimRun(now = Date.now()) {
  const due = new Date(now - intervalMs() + Math.min(5 * 60e3, intervalMs() / 6));
  try {
    const doc = await Setting.findOneAndUpdate(
      { key: SETTING_KEY, $or: [{ 'value.last_run_at': { $lt: due } }, { 'value.last_run_at': { $exists: false } }] },
      { $set: { 'value.last_run_at': new Date(now), 'value.node': config.server.nodeId, description: 'Accounts with a dead cookie: reported to the relogin tool and removed' } },
      { upsert: true, new: true }
    ).lean();
    return Boolean(doc);
  } catch (err) {
    if (err.code === 11000) return false; // another node created the document first
    throw err;
  }
}

async function saveResult(result) {
  const { kept, ...summary } = result;
  await Setting.updateOne({ key: SETTING_KEY }, { $set: { 'value.last_result': { ...summary, deleted: summary.deleted.slice(0, 500) } } }, { upsert: true });
}

async function tick() {
  if ((!config.accountCleanup.enabled && !reportEnabled()) || running) return;
  if (!(await claimRun())) return;
  running = runCleanup()
    .then(saveResult)
    .catch((err) => log.warn({ err: err.message }, 'Account cleanup failed'))
    .finally(() => { running = null; });
  await running;
}

async function status() {
  const doc = await Setting.findOne({ key: SETTING_KEY }).lean();
  return {
    enabled: config.accountCleanup.enabled || reportEnabled(),
    mode: reportEnabled() ? 'report' : 'delete',
    report_url: reportEnabled() ? reportCfg().url : null,
    interval_minutes: intervalMs() / 60e3,
    candidates_now: await Account.countDocuments(candidatesFilter()),
    last_run_at: doc?.value?.last_run_at || null,
    last_run_node: doc?.value?.node || null,
    last_result: doc?.value?.last_result || null
  };
}

function startAccountCleanup() {
  if (timer) return;
  first = setTimeout(() => tick().catch(() => {}), 2 * 60 * 1000);
  first.unref?.();
  timer = setInterval(() => tick().catch(() => {}), TICK_MS);
  timer.unref?.();
}

function stopAccountCleanup() {
  if (first) clearTimeout(first);
  if (timer) clearInterval(timer);
  first = null;
  timer = null;
}

module.exports = { startAccountCleanup, stopAccountCleanup, runCleanup, checkCookie, claimRun, status, tick, sendReport, emailOf };
