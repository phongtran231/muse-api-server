'use strict';

/**
 * Rolls every account's session cookie forward before it can age out.
 *
 * POST muse.ai/api/auth/check (core/client refreshSessionCookie) answers
 * 200 {ok, access_token, outcome:"validated"} and re-issues hatch_sess with a
 * fresh 30-day Max-Age (hatch_gw 1 year) — no OTP, no login. The previous cookie
 * keeps working, so this never disturbs a connected socket or a running job.
 *
 * Each node refreshes the accounts of its own ACCOUNT_GROUP (no cross-node claim
 * needed), COOKIE_REFRESH_BATCH accounts per tick, every account at most once per
 * COOKIE_REFRESH_INTERVAL_HOURS. The new cookie is stored on the account and in
 * the live pool entry without retiring its client; a 401/403 (dead cookie) marks
 * the account expired so the existing recovery / cleanup paths see it.
 */

const config = require('../config');
const { logger, sanitize } = require('../logger');
const { Account } = require('../models');
const { describeCredential, buildHybrid, resolveProxy } = require('../core/credentials');
const { refreshSessionCookie } = require('../core/client');
const { pool } = require('./pool');

const log = logger.child({ component: 'cookie-refresh' });
const TICK_MS = 5 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 90 * 1000;

let timer = null;
let first = null;
let running = null;
const stats = { last_run_at: null, last_error: null, refreshed: 0, rotated: 0, dead: 0, failed: 0 };

/** Accounts of this node whose cookie was not rolled forward within intervalHours. */
function dueFilter(now = Date.now()) {
  const cutoff = new Date(now - config.cookieRefresh.intervalHours * 3600e3);
  return {
    group: config.pool.group,
    enabled: true,
    $or: [{ cookie_refreshed_at: null }, { cookie_refreshed_at: { $exists: false } }, { cookie_refreshed_at: { $lt: cutoff } }]
  };
}

/** Keeps the wss:// part of a hybrid credential and swaps in the new cookie. */
function withCookie(credential, cookie) {
  const info = describeCredential(credential);
  return info.wss ? buildHybrid(info.wss, cookie) : cookie;
}

/**
 * Refreshes one account. Returns 'rotated' (new cookie stored), 'validated'
 * (upstream sent no new cookie), 'dead' (cookie rejected) or 'failed'.
 */
async function refreshOne(doc, { refresh = refreshSessionCookie } = {}) {
  const info = describeCredential(doc.credential);
  if (!info.has_cookie || !info.cookie) return 'skipped';
  const proxy = resolveProxy(doc.proxy || 'pool');
  const now = new Date();
  try {
    const res = await refresh(info.cookie, proxy, { timeoutMs: config.cookieRefresh.timeoutMs });
    const set = { cookie_refreshed_at: now };
    if (res.rotated) {
      const credential = withCookie(doc.credential, res.cookie);
      const fresh = describeCredential(credential);
      set.credential = credential;
      set.credential_type = fresh.type;
      set.wss_expires_at = fresh.wss_expires_at ? new Date(fresh.wss_expires_at) : null;
    }
    await Account.updateOne({ _id: doc._id }, { $set: set });
    // Apply in memory too, so the live client keeps running on the stored cookie.
    if (set.credential) pool.applyRefreshedCredential(doc._id, set.credential);
    return res.rotated ? 'rotated' : 'validated';
  } catch (err) {
    if (err.code === 'MUSE_AUTH_EXPIRED') {
      await Account.updateOne(
        { _id: doc._id },
        { $set: { cookie_refreshed_at: now, status: 'expired', last_error: { code: 'upstream_auth_failed', message: 'The session cookie was rejected by the upstream (auth/check).', at: now } } }
      );
      log.warn({ account: doc._id, name: doc.name }, 'Session cookie rejected on refresh; account marked expired');
      return 'dead';
    }
    // Network / proxy trouble: leave cookie_refreshed_at alone so the next tick retries.
    const reason = err.code === 'ERR_CANCELED' ? `no answer within ${config.cookieRefresh.timeoutMs / 1000}s` : sanitize(err.message).slice(0, 160);
    log.warn({ account: doc._id, name: doc.name, err: reason }, 'Cookie refresh attempt failed');
    return 'failed';
  }
}

/** One pass: refreshes up to `batch` due accounts. Returns the counts. */
async function runRefresh({ limit = config.cookieRefresh.batch, refresh = refreshSessionCookie } = {}) {
  const docs = await Account.find(dueFilter())
    .select('+credential +proxy')
    .sort({ cookie_refreshed_at: 1 })
    .limit(limit)
    .lean();
  const result = { due: docs.length, rotated: 0, validated: 0, dead: 0, failed: 0, skipped: 0 };
  let idx = 0;
  const worker = async () => {
    while (idx < docs.length) {
      const doc = docs[idx++];
      result[await refreshOne(doc, { refresh })] += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(config.cookieRefresh.concurrency, docs.length) }, worker));
  if (docs.length) {
    log.info({ group: config.pool.group || '(default)', ...result }, 'Session cookies rolled forward');
  }
  return result;
}

async function tick() {
  if (!config.cookieRefresh.enabled || running) return null;
  running = runRefresh()
    .then((r) => {
      stats.last_run_at = new Date().toISOString();
      stats.last_error = null;
      stats.refreshed += r.rotated + r.validated;
      stats.rotated += r.rotated;
      stats.dead += r.dead;
      stats.failed += r.failed;
      return r;
    })
    .catch((err) => {
      stats.last_error = sanitize(err.message).slice(0, 200);
      log.warn({ err: stats.last_error }, 'Cookie refresh cycle failed');
      return null;
    })
    .finally(() => { running = null; });
  return running;
}

async function status() {
  return {
    enabled: config.cookieRefresh.enabled,
    interval_hours: config.cookieRefresh.intervalHours,
    batch: config.cookieRefresh.batch,
    group: config.pool.group,
    due_now: await Account.countDocuments(dueFilter()),
    accounts_in_group: await Account.countDocuments({ group: config.pool.group, enabled: true }),
    ...stats
  };
}

function startCookieRefresh() {
  if (timer) return;
  first = setTimeout(() => tick().catch(() => {}), FIRST_RUN_DELAY_MS);
  first.unref?.();
  timer = setInterval(() => tick().catch(() => {}), TICK_MS);
  timer.unref?.();
}

function stopCookieRefresh() {
  if (first) clearTimeout(first);
  if (timer) clearInterval(timer);
  first = null;
  timer = null;
}

module.exports = { startCookieRefresh, stopCookieRefresh, runRefresh, refreshOne, dueFilter, withCookie, status, tick };
