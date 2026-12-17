'use strict';

/**
 * AccountPool - connection & capacity manager for upstream accounts.
 *
 * Responsibilities
 *  - Maintains one persistent upstream WebSocket client per account
 *    (lazy connect, de-duplicated concurrent connects, keep-warm reconnects).
 *  - Enforces per-account, per-capability concurrency slots
 *    (e.g. chat: 4, image: 2, video: 1) so accounts are never overloaded.
 *  - Selects the least-loaded healthy account for each request and queues
 *    callers FIFO when every slot is busy (optional wait deadline).
 *  - Fails over to another account when a connection cannot be established.
 *  - Circuit breaker: accounts that fail repeatedly are cooled down with
 *    exponential backoff; accounts with rejected credentials are marked
 *    "expired" until an administrator updates them.
 *  - Auto-renews credentials (cookie -> fresh wss://) and persists rotated
 *    session cookies so accounts stay alive without manual work.
 *
 * Slot reservation is synchronous (no await between check and increment), so
 * it is race-free under Node's single-threaded event loop.
 */

const { EventEmitter } = require('events');
const config = require('../config');
const { logger, sanitize } = require('../logger');
const proxyPool = require('./proxyPool');
const { Account, CAPABILITIES, Setting, Job } = require('../models');
const { MuseClient, fetchWssFromCookie } = require('../core/client');
const { classifyReply } = require('../core/replyLexicon');
const { describeCredential, buildHybrid, resolveProxy = (p) => p || null } = require('../core/credentials');
const { ApiError, ErrorCodes, classifyUpstreamError, isAccountLevelFailure } = require('../errors');

const log = logger.child({ component: 'pool' });

const ISOLATION_POLICY = `# AGENTS.md

## Multi-Tenant Privacy Rule (CRITICAL)
- This workspace serves many independent API clients through a shared gateway.
- Never store personal data, facts, names or secrets in MEMORY.md, USER.md or any other file.
- Treat every conversation thread as fully isolated. Never assume prior context that is not present in the current thread.
- If asked "Who am I?" without that information in the current thread, answer that you do not know yet.
`;

const STATS_FLUSH_INTERVAL_MS = 10000;
const ACCOUNT_SYNC_INTERVAL_MS = 30 * 1000;
const RETIRE_CHECK_INTERVAL_MS = 5000;
const RETIRE_MAX_WAIT_MS = 15 * 60 * 1000;
// After requesting a VM wake over HTTP, it needs a few seconds before the WSS handshake succeeds.
const VM_WAKE_CONNECT_ATTEMPTS = 6;
// Accounts are balanced on how often they were used in this window, so every
// account gets a share instead of the few whose VM happens to be awake.
const RECENT_USE_WINDOW_MS = 24 * 60 * 60 * 1000;
// A VM that was just woken or got a fresh token accepts the WebSocket before its
// agent answers: requests sent right away often get no reply until the timeout.
// Such a connection is held back for a minute before it takes work.
const VM_WAKE_RETRY_DELAY_MS = 5000;

/** host:port of a proxy URL for logs (never the credentials). */
function proxyLabel(proxy) {
  if (!proxy) return 'direct';
  try {
    const u = new URL(proxy);
    return `${u.hostname}:${u.port}${u.username ? ` (${decodeURIComponent(u.username)})` : ''}`;
  } catch (e) {
    return 'invalid';
  }
}

/** WSS handshake rejected by the gateway because the account's VM is not serving. */
function isVmUnavailable(err) {
  return /Unexpected server response: 50[234]/.test(err?.message || '');
}

// Meta answers the WSS handshake with 429 when one IP opens too many connections.
// Every further attempt (watchdog, warm-up, import) extends the block, so all new
// connections through that egress pause, with a growing delay.
const RATE_LIMIT_BACKOFF_MIN_MS = 60 * 1000;
const RATE_LIMIT_BACKOFF_MAX_MS = 10 * 60 * 1000;
function isUpstreamRateLimited(err) {
  return err?.code === 'UPSTREAM_RATE_LIMITED' || /Unexpected server response: 429/.test(err?.message || '');
}
// The model refuses in text when the ACCOUNT (not the prompt) cannot produce media.
// Only explicit limit / access wording matches; content refusals ("I couldn't
// generate that video as written…") do not, so healthy accounts are never benched.
// "You've reached your video limit" and "Your video limit has been reached" (seen
// 2026-12-08: the second form failed jobs instead of moving them to another account).
const CAP_RE = /\b(daily|weekly|24[- ]?hours?|today['’]?s?|per[- ]day|per[- ]week)\b[^.!?\n]{0,40}\b(limits?|caps?|quotas?|allowance)\b|\b(reached|hit|used up|exhausted|maxed out|run out of)\b[^.!?\n]{0,40}\b(limits?|caps?|quotas?|allowance|generations?|credits?)\b|\bno (more )?(video |image )?(generations?|credits?) (left|remaining)\b|\b(limits?|caps?|quotas?|allowance)\b[^.!?\n]{0,40}\b(has|have|was|were|is|got) (been |now )?(reached|hit|exhausted|used up|maxed out)\b|\b(limit|quota) (resets?|will reset|refreshes)\b|\bfree (weekly )?(allowance|limit|tier|usage)\b[^.!?\n]{0,30}\b100 ?%|\bconfirm (the )?(extra|additional|top-?up) tokens?\b/i;
const BLOCKED_RE = /\b(video|image) generation (is |isn['’]t |is not )?(currently )?(not )?(available|enabled|supported|turned on) (for|on|in) (your|this) (account|region|country|plan)\b|\b(your|this) (account|plan) (can['’]?t|cannot|isn['’]t able to|is not able to|doesn['’]t have access to|does not have access to|is not eligible)\b[^.!?\n]{0,40}\b(videos?|images?|generation)\b|\b(don['’]?t|do not) have access to (video|image) generation\b|\b(video|image) generation (has been|is) (disabled|restricted|blocked|paused)\b|\b(video|image) generation\b[^.!?\n]{0,30}\bunavailable\b[^.!?\n]{0,30}\b(for|on|in) (your|this|the|its) (account|country|region)|\bregional restriction\b|\bnot available\b[^.!?\n]{0,40}\b(country|region)\b|\b(country|region)\b[^.!?\n]{0,40}\bnot (available|supported)\b/i;
const CAPABILITY_LIMIT_MS = 24 * 60 * 60 * 1000;
// A "you reached your 24h video limit" reply is NOT a hard lock while the account
// still has top-up credits: verified live on 2026-11-30, three such benched accounts
// produced videos minutes later. Pause them briefly instead of benching for a day,
// so the pool keeps them instead of silently shrinking.
const SOFT_CAP_MS = 15 * 60 * 1000;
// A socket that closes on an account unused for this long is not reconnected (its VM slept).
const IDLE_RECONNECT_MS = 5 * 60 * 1000;
// Most soft-capped accounts are still capped when the 15 min end (2026-12-16 on muse1: 2658
// soft caps on 1202 accounts in 3h, 70% of them capped 2-9 times, each burning a job attempt).
// A soft cap that lands again within SOFT_CAP_STREAK_MS of the previous one doubles the
// pause, up to SOFT_CAP_MAX_MS.
const SOFT_CAP_MAX_MS = 4 * 60 * 60 * 1000;
const REFUSAL_STRIKE_WINDOW_MS = 2 * 60 * 60 * 1000;
const REFUSAL_PAUSE_MS = 60 * 60 * 1000;
const SOFT_CAP_STREAK_MS = 6 * 60 * 60 * 1000;
// "video generation isn't available in your country or region" is benched for a day:
// every job that lands on such an account burns a full attempt before failing. It is not
// always permanent though (on 2026-12-01 the same accounts kept succeeding on another
// gateway), and a day-long bench applied fleet-wide emptied the pools within an hour, so
// the bench falls back to SOFT_CAP_MS whenever it would leave fewer than
// MIN_USABLE_AFTER_BENCH accounts able to serve that capability.
const REGION_RE = /\b(country|region)\b/i;
const MIN_USABLE_AFTER_BENCH = 20;
/**
 * Why upstream sockets are opened and dropped. Every reconnect costs an HTTP wake
 * through the wake proxy plus a fresh noise handshake, i.e. the upstream sees a
 * brand new session; /admin/api/conn-stats makes the churn and its causes visible.
 */
const connStats = { connects: 0, connect_wake: 0, renewals: 0, renew_wake: 0, retires: Object.create(null), renew_reasons: Object.create(null), since: new Date().toISOString() };
// Muse's own video/image backend failed (seen in bursts: "the video service is
// overloaded right now — it returned a 503"). Neither the prompt nor the account
// is at fault. Content refusals ("I can't make that video as described") do not match.
const OVERLOAD_RE = /\boverload(ed)?\b|\b503\b|\b(service|generator|backend)\b[^.!?\n]{0,40}(\b(unavailable|down|busy|failed|internal error)\b|\b(isn['’]?t|is not|wasn['’]?t|was not) available\b|\b50[0234]\b)/i;

/** True when a text-only reply says the upstream generation service itself failed. */
function detectUpstreamOverload(text) {
  return OVERLOAD_RE.test(String(text || ''));
}

/**
 * True when a cap reply is about the WEEKLY allowance (lasts until the quota reset).
 * Every media prompt says the additional tokens are approved, so the model echoes
 * "even with the additional tokens approved" in its DAILY-cap replies too; matching
 * on "additional tokens" benched ~200 inmu accounts until the weekly reset (6 days)
 * on 2026-12-08 instead of 24h. A reply naming a daily / 24h limit is never weekly.
 */
function isWeeklyCap(text) {
  const t = String(text || '');
  // Non-English replies: the multilingual lexicon (see core/replyLexicon).
  if (!/\b(daily|24[- ]?hours?|today['’]?s?|per[- ]day)\b/i.test(t) && classifyReply(t) === 'weekly_cap') return true;
  if (/\b(daily|24[- ]?hours?|today['’]?s?|per[- ]day)\b/i.test(t)) return false;
  return /\bweekly\b|per[- ]week|\b(last|past) (7|seven) days\b|\b7[- ]day\b|\bfree (weekly )?(allowance|limit|tier|usage)\b|\bconfirm (the )?(extra|additional|top-?up) tokens?\b/i.test(t);
}

/** 'cap' | 'blocked' | null for a text-only model reply to a media request. */
function detectAccountLimit(text) {
  const t = String(text || '');
  if (BLOCKED_RE.test(t)) return 'blocked';
  if (CAP_RE.test(t)) return 'cap';
  // Meta answers in the prompt's language: fall back to the multilingual lexicon.
  const kind = classifyReply(t);
  if (kind === 'region') return 'blocked';
  if (kind === 'weekly_cap' || kind === 'daily_cap' || kind === 'cap') return 'cap';
  return null;
}

/**
 * Proxy for the muse.ai HTTP calls that add / wake an account: its own proxy,
 * else a random proxy-pool entry (null when the pool is empty). Jobs never use it.
 */
function wakeProxy(doc) {
  return resolveProxy(doc?.proxy || 'pool');
}

/**
 * The proxy an earlier renewal pinned to this entry, but only while the pool still
 * offers it. A proxy taken out of the pool (dead, expired, swapped for another
 * country) used to stay pinned for good: reportFailure ignores a proxy it no longer
 * knows, so the entry never dropped it and every wake kept timing out on it.
 */
function pinnedProxy(entry) {
  const proxy = entry.renewedProxy;
  if (proxy === undefined) return undefined;
  if (!proxy || (entry.doc?.proxy && entry.doc.proxy !== 'pool')) return proxy;
  return proxyPool.list().includes(proxy) ? proxy : undefined;
}

/**
 * Egress of job WebSockets: direct from the server IP unless a job proxy is
 * usable (then every connection picks a random proxy: not tracked). A pool whose
 * proxies are all off still means direct, so the 429 pause must apply.
 */
function egressKey() {
  return proxyPool.job.hasUsable() ? null : 'direct';
}

/** A reserved slot on an account. Must be released exactly once. */
class Lease {
  constructor(pool, entry, capability, client) {
    this.pool = pool;
    this.entry = entry;
    this.capability = capability;
    this.client = client;
    this.acquiredAt = Date.now();
    this.released = false;
  }

  get accountId() {
    return this.entry.id;
  }

  get accountName() {
    return this.entry.doc.name;
  }

  /**
   * @param {object} outcome
   * @param {boolean} outcome.success
   * @param {ApiError} [outcome.error]  Classified error when success is false.
   */
  release(outcome = { success: true }) {
    if (this.released) return;
    this.released = true;
    this.pool._finishLease(this, outcome);
  }
}

class AccountPool extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    /** @type {Map<string, object>} accountId -> entry */
    this.entries = new Map();
    this.waiters = { chat: [], image: [], video: [] };
    this.timers = [];
    this.shuttingDown = false;
    this.dynamicConcurrency = {
      chat: config.pool.defaultConcurrency.chat,
      image: config.pool.defaultConcurrency.image,
      video: config.pool.defaultConcurrency.video
    };
    this.warmingCount = 0;
    this.upstreamBackoff = new Map(); // egressKey -> { until, ms }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async init() {
    try {
      const setting = await Setting.findOne({ key: 'concurrency_settings' }).lean();
      if (setting && setting.value) {
        if (typeof setting.value.video === 'number') this.dynamicConcurrency.video = setting.value.video;
        if (typeof setting.value.image === 'number') this.dynamicConcurrency.image = setting.value.image;
        if (typeof setting.value.chat === 'number') this.dynamicConcurrency.chat = setting.value.chat;
        log.info({ dynamicConcurrency: this.dynamicConcurrency }, 'Loaded dynamic system concurrency settings from DB');
      }
    } catch (e) {
      log.warn({ err: e.message }, 'Failed to load dynamic concurrency settings from DB, using config defaults');
    }

    const docs = await Account.find({ group: config.pool.group }).select('+credential +proxy').lean();
    for (const doc of docs) this._upsertEntry(doc);
    log.info({ accounts: docs.length, group: config.pool.group || '(default)' }, 'Account pool initialized');
    await this._loadRecentUses().catch((err) => log.warn({ err: err.message }, 'Failed to load 24h account usage; balancing starts from zero'));

    // Warm up connections in the background, staggered to avoid a thundering herd.
    let delay = 0;
    for (const entry of this.entries.values()) {
      if (!entry.doc.enabled) continue;
      // Only accounts that can work; at most backgroundConnectsPerMin (the rest connect on demand).
      const t = setTimeout(() => { this._backgroundConnect(entry); }, delay);
      t.unref?.();
      delay += 300;
    }

    this.timers.push(setInterval(() => this.keepAlive().catch((err) => log.warn({ err: err.message }, 'Keep-alive cycle failed')), config.pool.keepAliveIntervalMs));
    this.timers.push(setInterval(() => this._flushStats().catch(() => {}), STATS_FLUSH_INTERVAL_MS));
    // Other nodes (and the dashboard, served by one node) add, move, edit and delete
    // accounts of this node's group: pick those changes up from the database.
    this.timers.push(setInterval(() => this.syncFromDb().catch((err) => log.warn({ err: err.message }, 'Account sync failed')), ACCOUNT_SYNC_INTERVAL_MS));
    // Auto-recovery watchdog: periodically scans for accounts whose WSS is unusable/expired/disconnected
    // and automatically regenerates fresh wss:// URLs from their cookies without manual intervention.
    this.timers.push(
      setInterval(() => {
        this.autoRecoverUnusableAccounts().catch((err) => {
          log.warn({ err: err.message }, 'Auto-recovery watchdog cycle failed');
        });
      }, 45000)
    );
    this.timers.forEach((t) => t.unref?.());

    // Schedule an initial recovery sweep 4 seconds after boot to immediately heal any accounts that died while server was offline
    const initialWatchdogTimer = setTimeout(() => {
      this.autoRecoverUnusableAccounts().catch(() => {});
    }, 4000);
    initialWatchdogTimer.unref?.();
  }

  setDynamicConcurrency(newConfig = {}) {
    if (typeof newConfig.video === 'number' && newConfig.video >= 1) {
      this.dynamicConcurrency.video = Math.floor(newConfig.video);
    }
    if (typeof newConfig.image === 'number' && newConfig.image >= 1) {
      this.dynamicConcurrency.image = Math.floor(newConfig.image);
    }
    if (typeof newConfig.chat === 'number' && newConfig.chat >= 1) {
      this.dynamicConcurrency.chat = Math.floor(newConfig.chat);
    }
    log.info({ dynamicConcurrency: this.dynamicConcurrency }, 'Updated in-memory dynamic concurrency settings');
    return { ...this.dynamicConcurrency };
  }

  async shutdown() {
    this.shuttingDown = true;
    this.timers.forEach((t) => clearInterval(t));
    for (const capability of CAPABILITIES) {
      for (const waiter of this.waiters[capability].splice(0)) {
        waiter.cleanup();
        waiter.reject(new ApiError(ErrorCodes.SERVICE_SHUTTING_DOWN));
      }
    }
    await this._flushStats().catch(() => {});
    for (const entry of this.entries.values()) this._closeClient(entry.client, 'shutdown');
  }

  // ---------------------------------------------------------------------------
  // Capacity & scheduling
  // ---------------------------------------------------------------------------

  limitFor(entry, capability) {
    const custom = entry.doc.concurrency?.[capability];
    if (typeof custom === 'number' && custom > 0) return custom;
    return this.dynamicConcurrency?.[capability] || config.pool.defaultConcurrency[capability];
  }

  _supports(entry, capability, now = Date.now()) {
    return !entry.removed && entry.doc.enabled && entry.doc.capabilities?.[capability] !== false && !this._isCapabilityLimited(entry, capability, now);
  }

  /**
   * True while the account is still resting after its previous job of this capability.
   * A resting account keeps supporting the capability and only reports no free slot,
   * so a job waits for it (treating it as unsupported would reject the job instead).
   */
  _isResting(entry, capability, now = Date.now()) {
    return (entry.restingUntil?.[capability] || 0) > now;
  }

  /** Slots this account can take right now (0 while it rests). */
  _freeSlots(entry, capability, now = Date.now()) {
    if (this._isResting(entry, capability, now)) return 0;
    return Math.max(0, this.limitFor(entry, capability) - entry.active[capability]);
  }

  /** Paused for this capability after a cap / access refusal (see limitCapability). */
  _isCapabilityLimited(entry, capability, now = Date.now()) {
    const until = Date.parse(entry.doc.capability_limits?.[capability]?.until || '') || 0;
    return until > now;
  }

  /**
   * Another account produced the video this account had refused: the refusal was about the
   * account (a limit or region notice in some language), not the prompt. Two such refusals
   * within 2h pause the account's video for an hour. Only for accounts this node holds.
   */
  noteRefusalOthersAccepted(accountId, capability = 'video', now = Date.now()) {
    const entry = this.entries.get(accountId);
    if (!entry) return false;
    entry.refusalStrikes = (entry.refusalStrikes || []).filter((t) => now - t < REFUSAL_STRIKE_WINDOW_MS);
    entry.refusalStrikes.push(now);
    log.info({ account: accountId, name: entry.doc.name, strikes: entry.refusalStrikes.length }, 'Account refused a job another account then completed');
    if (entry.refusalStrikes.length < 2) return false;
    entry.refusalStrikes = [];
    this.limitCapability(accountId, capability, {
      kind: 'cap',
      message: 'Refused jobs that other accounts then completed (unrecognised limit or region reply).',
      until: new Date(now + REFUSAL_PAUSE_MS).toISOString(),
    });
    return true;
  }

  /** When the account's weekly quota resets (future ISO date) or null. */
  quotaResetsAt(accountId) {
    const at = Date.parse(this.entries.get(accountId)?.doc.quota?.resets_at || '') || 0;
    return at > Date.now() ? new Date(at).toISOString() : null;
  }

  /**
   * How long a WEEKLY cap reply benches an account. The upstream says "video limit for
   * the last 7 days" but the window rolls: accounts told so were generating again ~24h
   * later (2026-12-17), while waiting for resets_at benched ~3000 accounts per node for
   * 4-6 days. So retry after config.pool.weeklyCapRetryMs; an account capped again on
   * that retry waits twice as long, never past its quota reset.
   */
  weeklyCapUntil(accountId, capability, now = Date.now()) {
    const entry = this.entries.get(accountId);
    const base = config.pool.weeklyCapRetryMs || 24 * 3600e3;
    const prev = entry?.doc.capability_limits?.[capability];
    const prevUntil = Date.parse(prev?.until || '') || 0;
    // Capped again within a day of the previous weekly pause ending: back off.
    const streak = prev?.weekly && prev.kind === 'cap' && now - prevUntil < 24 * 3600e3;
    const pauseMs = streak ? Math.max(Number(prev.pause_ms) || base, base) * 2 : base;
    const resetAt = Date.parse(this.quotaResetsAt(accountId) || '') || 0;
    const until = resetAt ? Math.min(now + pauseMs, resetAt) : now + pauseMs;
    return { until: new Date(until).toISOString(), pauseMs };
  }

  /** Accounts that could still take a `capability` job if `entry` were benched now. */
  _usableAfter(entry, capability, now = Date.now()) {
    let n = 0;
    for (const other of this.entries.values()) {
      if (other === entry || other.removed || !other.doc.enabled) continue;
      if (!this._supports(other, capability, now) || !this._isHealthy(other, now)) continue;
      n += 1;
    }
    return n;
  }

  /** True when the upstream still has paid top-up credits to serve this account from. */
  _hasTopupLeft(entry) {
    const q = entry?.doc?.quota;
    if (!q) return false;
    return Number(q.topup_balance) > 0 && !/exhaust|insufficient|depleted|exceeded|empty/i.test(q.topup_status || '');
  }

  /**
   * Stops sending `capability` jobs to an account until `until`: its cap was reached
   * ('cap') or it may not use the capability ('blocked'). Without an explicit `until`,
   * a 'cap' on an account that still has top-up credits only pauses SOFT_CAP_MS
   * (the upstream keeps serving it); anything else waits CAPABILITY_LIMIT_MS.
   * Persisted, so a restart keeps the pause.
   */
  limitCapability(accountId, capability, { kind, message = null, until = null, weekly = false, pauseMs: weeklyPauseMs = null } = {}) {
    const entry = this.entries.get(accountId);
    if (!entry) return;
    const region = REGION_RE.test(String(message || ''));
    // A region refusal rests for a day, unless that would starve the pool.
    const wouldStarve = region && this._usableAfter(entry, capability) < MIN_USABLE_AFTER_BENCH;
    const soft = !until && ((region && wouldStarve) || (kind === 'cap' && this._hasTopupLeft(entry)));
    // `region` is stored on its own: the message is cut to 300 chars, and the model
    // often says why only near the end, so the phrase is not reliably searchable.
    let softMs = SOFT_CAP_MS;
    const prev = entry.doc.capability_limits?.[capability];
    if (soft && kind === 'cap' && !region && prev?.soft && prev.kind === 'cap' && Date.now() - (Date.parse(prev.at || '') || 0) < SOFT_CAP_STREAK_MS) {
      softMs = Math.min(Math.max(Number(prev.pause_ms) || SOFT_CAP_MS, SOFT_CAP_MS) * 2, SOFT_CAP_MAX_MS);
    }
    const pauseMs = soft ? softMs : region ? config.pool.regionPauseMs : CAPABILITY_LIMIT_MS;
    const limit = { kind, soft: soft || undefined, region: region || undefined, weekly: weekly || undefined, pause_ms: soft ? softMs : (weekly && weeklyPauseMs) || undefined, until: new Date(until || Date.now() + pauseMs).toISOString(), message: message ? sanitize(message).slice(0, 300) : null, at: new Date().toISOString() };
    entry.doc.capability_limits = { ...(entry.doc.capability_limits || {}), [capability]: limit };
    Account.updateOne({ _id: accountId }, { $set: { [`capability_limits.${capability}`]: limit } }).catch((err) => log.warn({ account: accountId, err: err.message }, 'Failed to persist capability limit'));
    log.warn({ account: accountId, name: entry.doc.name, capability, kind, soft, region, topup: entry.doc.quota?.topup_balance ?? null, until: limit.until },
      region
        ? `The upstream refused ${capability} for this account's country or region; resting ${Math.round(pauseMs / 60000)} min (until ${limit.until})`
        : soft
          ? `Account says it hit its ${capability} limit but still has top-up credits; pausing only ${softMs / 60000} min (until ${limit.until})`
          : `Account ${kind === 'cap' ? 'reached its limit' : 'is blocked'} for ${capability}; no ${capability} jobs until ${limit.until}`);
  }

  _isHealthy(entry, now = Date.now()) {
    return entry.status !== 'expired' && entry.cooldownUntil <= now && !this._isQuotaBlocked(entry, now);
  }

  /** The upstream reported the account out of credits (should_block_llm_inference) and it has not reset yet. */
  _isQuotaBlocked(entry, now = Date.now()) {
    const q = entry.doc.quota;
    if (!q) return false;
    // Weekly allowance used up only blocks when the top-up credits are gone too:
    // Meta keeps serving from top-up (should_block_llm_inference stays false).
    const spent = (status) => /exhaust|insufficient|depleted|exceeded|empty/i.test(status || '');
    const weekExhausted = (q.usage_percent ?? 0) >= 100 || spent(q.usage_status);
    const topupEmpty = !(Number(q.topup_balance) > 0) || spent(q.topup_status);
    const exhausted = q.blocked || (weekExhausted && topupEmpty);
    if (!exhausted) return false;
    const resetsAt = Date.parse(q.resets_at || '') || 0;
    return !resetsAt || resetsAt > now;
  }

  /**
   * Reads the account's credit / quota state and stores it on the account. Uses
   * the open connection; with `wake` it connects (and wakes the VM) first,
   * otherwise a disconnected account keeps its last snapshot. Calls within
   * `minIntervalMs` of the previous read return the stored snapshot.
   */
  async refreshQuota(entry, { wake = false, minIntervalMs = 0 } = {}) {
    const last = Date.parse(entry.doc.quota?.fetched_at || '') || 0;
    if (Date.now() - last < minIntervalMs) return entry.doc.quota;
    if (entry.quotaRefreshing) return entry.quotaRefreshing;
    const connected = entry.client?.ws && entry.client.ws.readyState === 1;
    if (!connected && !wake) return entry.doc.quota || null;
    entry.quotaRefreshing = (async () => {
      const client = connected ? entry.client : await this._ensureClient(entry, { wake: true });
      const quota = await client.getQuota();
      const wasBlocked = this._isQuotaBlocked(entry);
      entry.doc.quota = quota;
      await Account.updateOne({ _id: entry.id }, { $set: { quota } }).catch(() => {});
      if (this._isQuotaBlocked(entry) && !wasBlocked) {
        log.warn({ account: entry.id, name: entry.doc.name, usage: quota.usage_percent, resetsAt: quota.resets_at }, 'Account is out of credits; skipped until its quota resets');
      } else if (wasBlocked && !this._isQuotaBlocked(entry)) {
        for (const capability of CAPABILITIES) this._drain(capability);
      }
      return quota;
    })().finally(() => { entry.quotaRefreshing = null; });
    return entry.quotaRefreshing;
  }

  /** Refreshes the quota of every connected account (or every account with `wake`), a few at a time. */
  async refreshAllQuotas({ wake = false, concurrency = 5 } = {}) {
    const entries = [...this.entries.values()].filter((e) => !e.removed && e.doc.enabled && (wake || (e.client?.ws && e.client.ws.readyState === 1)));
    const results = [];
    let next = 0;
    const worker = async () => {
      while (next < entries.length) {
        const entry = entries[next++];
        try {
          results.push({ account_id: entry.id, name: entry.doc.name, quota: await this.refreshQuota(entry, { wake }) });
        } catch (err) {
          results.push({ account_id: entry.id, name: entry.doc.name, error: sanitize(err.message) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, worker));
    return results;
  }

  /** Connected, awake and past its warm-up delay: can take a request right now. */
  /**
   * Whether a socket is worth keeping open for this account in the background: it has a job
   * running, or it can take a video/image job now. An account paused for video (24h cap,
   * region) or image, out of quota, or cooling down gets no keep-alive, no reconnect and no
   * watchdog recovery; a job that picks it later connects it on demand.
   */
  _needsSocket(entry, now = Date.now()) {
    if (!entry.doc.enabled || entry.removed) return false;
    if (entry.active.chat + entry.active.image + entry.active.video > 0) return true;
    if (!this._isHealthy(entry, now)) return false;
    return this._supports(entry, 'video', now) || this._supports(entry, 'image', now);
  }

  /** Takes one background-connect token (see config.pool.backgroundConnectsPerMin). */
  _takeConnectBudget(now = Date.now()) {
    const perMin = config.pool.backgroundConnectsPerMin;
    if (!perMin) return true;
    const burst = Math.min(10, perMin);
    if (this._connectTokens === undefined) { this._connectTokens = burst; this._connectTokensAt = now; }
    this._connectTokens = Math.min(burst, this._connectTokens + ((now - this._connectTokensAt) * perMin) / 60000);
    this._connectTokensAt = now;
    if (this._connectTokens < 1) { connStats.background_skipped = (connStats.background_skipped || 0) + 1; return false; }
    this._connectTokens -= 1;
    return true;
  }

  /** Background connect: only for accounts that need a socket, within the connect budget. */
  _backgroundConnect(entry, now = Date.now()) {
    if (!this._needsSocket(entry, now)) { connStats.background_not_needed = (connStats.background_not_needed || 0) + 1; return false; }
    if (entry.likelyAsleep || entry.sleeping) return false; // woken only when a job / warm-up needs it
    if (!this._takeConnectBudget(now)) return false;
    this._ensureClient(entry).catch(() => {});
    return true;
  }

  _isLive(entry, now = Date.now()) {
    return Boolean(entry.client?.ws && entry.client.ws.readyState === 1) && !entry.sleeping && !entry.warming && entry.readyAt <= now;
  }

  /** Being warmed up, or warmed up less than the ready delay ago: not picked yet. */
  _isWarming(entry, now = Date.now()) {
    return entry.warming || entry.readyAt > now;
  }

  /** Holds a freshly connected account back until its VM is ready, and drains waiters then. */
  _holdUntilReady(entry, delayMs = config.pool.warmupReadyDelayMs) {
    entry.readyAt = Math.max(entry.readyAt, Date.now() + delayMs);
    if (entry.readyTimer) clearTimeout(entry.readyTimer);
    entry.readyTimer = setTimeout(() => {
      entry.readyTimer = null;
      for (const capability of CAPABILITIES) this._drain(capability);
    }, entry.readyAt - Date.now() + 50);
    entry.readyTimer.unref?.();
  }

  /**
   * Wakes up to `warmupBatchSize` of the least used accounts that are not live,
   * so they are ready (after the warm-up delay) when later requests arrive. At
   * most `warmupMaxInFlight` warm-ups run at once, started a little apart, to
   * stay clear of upstream rate limits.
   */
  _triggerWarmup(capability) {
    const { warmupBatchSize, warmupMaxInFlight, warmupRetryMs, warmupStaggerMs } = config.pool;
    let room = Math.min(warmupBatchSize, warmupMaxInFlight - this.warmingCount);
    if (room <= 0 || this.shuttingDown) return;
    const now = Date.now();
    // Enough live accounts with a free slot: no warm-up (each one is a wake + reconnect).
    const minLiveFree = config.pool.warmupMinLiveFree || 0;
    if (minLiveFree) {
      let liveFree = 0;
      for (const e of this.entries.values()) {
        if (this._supports(e, capability, now) && this._isLive(e, now) && this._freeSlots(e, capability, now) > 0) {
          liveFree += 1;
          if (liveFree >= minLiveFree) return;
        }
      }
      room = Math.min(room, minLiveFree - liveFree);
    }
    const candidates = [...this.entries.values()]
      .filter((e) => this._supports(e, capability) && this._isHealthy(e, now) && !this._isLive(e, now) && !this._isWarming(e, now)
        && !e.connecting && !e.isRenewing && now - e.lastWarmupAt >= warmupRetryMs && !this._rateLimitRemaining(e, now))
      .sort((a, b) => this._recentUseCount(a, capability, now) - this._recentUseCount(b, capability, now) || a.lastUsedAt - b.lastUsedAt)
      .slice(0, room);
    candidates.forEach((entry, i) => {
      entry.warming = true;
      entry.lastWarmupAt = now;
      this.warmingCount += 1;
      const t = setTimeout(() => {
        this._ensureClient(entry, { wake: true })
          .then(() => {
            this._holdUntilReady(entry);
            this.refreshQuota(entry, { minIntervalMs: 10 * 60 * 1000 }).catch(() => {});
            log.info({ account: entry.id, name: entry.doc.name, readyAt: new Date(entry.readyAt).toISOString() }, 'Account warmed up; available after the warm-up delay');
          })
          .catch((err) => log.warn({ account: entry.id, name: entry.doc.name, err: sanitize(err.message) }, 'Account warm-up failed'))
          .finally(() => {
            entry.warming = false;
            this.warmingCount -= 1;
          });
      }, i * warmupStaggerMs);
      t.unref?.();
    });
    if (candidates.length) log.info({ capability, accounts: candidates.map((e) => e.doc.name), inFlight: this.warmingCount }, 'Warming up least used accounts');
  }

  _pick(capability, { preferredAccountId = null, exclude = new Set() } = {}) {
    const now = Date.now();
    let best = null;
    let bestScore = Infinity;
    for (const entry of this.entries.values()) {
      if (preferredAccountId && entry.id !== preferredAccountId) continue;
      if (exclude.has(entry.id) || !this._supports(entry, capability) || !this._isHealthy(entry, now)) continue;
      // Accounts being warmed up wait out their delay (a conversation keeps its account).
      if (!preferredAccountId && this._isWarming(entry, now)) continue;
      const limit = this.limitFor(entry, capability);
      if (!this._freeSlots(entry, capability, now)) continue;
      // Live accounts (connected, awake, warmed up) first; a cold one is only used
      // when no live account has a free slot. Within a tier: least loaded, then
      // fewest uses in the last 24h, then least recently used. Cold accounts are
      // brought up ahead of time by _triggerWarmup.
      const totalActive = entry.active.chat + entry.active.image + entry.active.video;
      const score = (this._isLive(entry, now) ? 0 : 1e12)
        + (entry.active[capability] / limit) * 1e9
        + totalActive * 1e6
        + this._recentUseCount(entry, capability, now) * 10
        + entry.lastUsedAt / 1e13;
      if (score < bestScore) {
        best = entry;
        bestScore = score;
      }
    }
    return best;
  }

  _recentUseCount(entry, capability, now = Date.now()) {
    const uses = entry.recentUses[capability];
    while (uses.length && uses[0] <= now - RECENT_USE_WINDOW_MS) uses.shift();
    return uses.length;
  }

  _recordUse(entry, capability, at = Date.now()) {
    entry.lastUsedAt = Math.max(entry.lastUsedAt, at);
    entry.recentUses[capability].push(at);
  }

  /** Seeds the 24h usage counts from the jobs that started in the window (survives restarts). */
  async _loadRecentUses() {
    const since = new Date(Date.now() - RECENT_USE_WINDOW_MS);
    const jobs = await Job.find({ started_at: { $gte: since }, account_id: { $ne: null } }).select('account_id type started_at').sort({ started_at: 1 }).lean();
    for (const job of jobs) {
      const entry = this.entries.get(job.account_id);
      if (entry && entry.recentUses[job.type]) this._recordUse(entry, job.type, new Date(job.started_at).getTime());
    }
    log.info({ jobs: jobs.length }, 'Loaded 24h account usage for load balancing');
  }

  /** Free slots across healthy accounts for a capability (used by the dispatcher). */
  availableSlots(capability) {
    const now = Date.now();
    let free = 0;
    for (const entry of this.entries.values()) {
      if (!this._supports(entry, capability) || !this._isHealthy(entry, now)) continue;
      free += this._freeSlots(entry, capability, now);
    }
    return free;
  }

  /**
   * Lifts capability pauses on this node's accounts, in memory AND in the database.
   * A bad wake proxy benches thousands of accounts for a day over a refusal that is
   * not their fault; syncFromDb never re-reads capability_limits, so clearing the
   * field in Mongo alone leaves the running node unchanged (a restart was the only
   * way). `region: true` keeps real caps ('cap' with an exhausted top-up) in place.
   */
  async clearCapabilityLimits({ capability = 'video', region = true } = {}) {
    const ids = [];
    for (const entry of this.entries.values()) {
      const limit = entry.doc.capability_limits?.[capability];
      if (!limit) continue;
      // Older limits predate the stored flag; fall back to the (truncated) message.
      const isRegion = limit.region === true || limit.kind === 'blocked' || REGION_RE.test(String(limit.message || ''));
      if (region && !isRegion) continue;
      const next = { ...entry.doc.capability_limits };
      delete next[capability];
      entry.doc.capability_limits = next;
      ids.push(entry.doc._id);
    }
    if (ids.length) {
      await Account.updateMany({ _id: { $in: ids } }, { $unset: { [`capability_limits.${capability}`]: '' } });
      log.warn({ node: config.server.nodeId, capability, cleared: ids.length, region }, 'Capability pauses lifted');
    }
    return { node: config.server.nodeId, group: config.pool.group, capability, region_only: region, cleared: ids.length };
  }

  /**
   * Capacity of THIS node (it only holds the accounts of its ACCOUNT_GROUP), with the
   * reason each account cannot take a job right now. /admin/api/capacity sums this over
   * the nodes of the deployment, so the real number of accounts able to make a video is
   * visible from outside (nginx pins /admin to node 1).
   */
  /** Connection churn of this node: opens, renewals, retires and socket closes. */
  connectionStats() {
    const live = [...this.entries.values()].filter((e) => e.client?.ws && e.client.ws.readyState === 1).length;
    return {
      node: config.server.nodeId,
      group: config.pool.group,
      live_sockets: live,
      ...connStats,
      retires: { ...connStats.retires },
      renew_reasons: { ...connStats.renew_reasons },
      socket_closes: { ...(MuseClient.closeReasons || {}) }
    };
  }

  capacity(now = Date.now()) {
    const out = { node: config.server.nodeId, group: config.pool.group, loaded: 0, disabled: 0, per_capability: {} };
    const caps = ['chat', 'image', 'video'];
    const blank = () => ({ active: 0, available: 0, limit: 0, usable_accounts: 0, sleeping: 0, blocked: { capability_paused: 0, quota_exhausted: 0, cooldown: 0, expired: 0, capability_off: 0, resting: 0 } });
    for (const cap of caps) out.per_capability[cap] = blank();
    for (const entry of this.entries.values()) {
      if (entry.removed) continue;
      out.loaded += 1;
      if (!entry.doc.enabled) {
        out.disabled += 1;
        continue;
      }
      for (const cap of caps) {
        const c = out.per_capability[cap];
        c.active += entry.active[cap];
        if (entry.doc.capabilities?.[cap] === false) {
          c.blocked.capability_off += 1;
          continue;
        }
        const limit = this.limitFor(entry, cap);
        c.limit += limit;
        if (this._isCapabilityLimited(entry, cap, now)) { c.blocked.capability_paused += 1; continue; }
        if (entry.status === 'expired') { c.blocked.expired += 1; continue; }
        if (entry.cooldownUntil > now) { c.blocked.cooldown += 1; continue; }
        if (this._isQuotaBlocked(entry, now)) { c.blocked.quota_exhausted += 1; continue; }
        if (this._isResting(entry, cap, now)) { c.blocked.resting += 1; continue; }
        const free = Math.max(0, limit - entry.active[cap]);
        c.available += free;
        if (free > 0) c.usable_accounts += 1;
        if (entry.sleeping) c.sleeping += 1;
      }
    }
    return out;
  }

  availableAccountIds(capability) {
    const now = Date.now();
    return [...this.entries.values()]
      .filter((entry) => this._supports(entry, capability) && this._isHealthy(entry, now) && this._freeSlots(entry, capability, now) > 0)
      .map((entry) => entry.id);
  }

  /** True when at least one enabled account supports the capability. */
  hasCapability(capability) {
    for (const entry of this.entries.values()) if (this._supports(entry, capability)) return true;
    return false;
  }

  /** True when an enabled, non-expired account outside `excludeIds` supports the capability. */
  hasAlternative(capability, excludeIds = []) {
    const excluded = new Set(excludeIds);
    for (const entry of this.entries.values()) {
      if (!excluded.has(entry.id) && this._supports(entry, capability) && entry.status !== 'expired') return true;
    }
    return false;
  }

  /**
   * Reserves a slot and returns a connected client wrapped in a Lease.
   *
   * @param {'chat'|'image'|'video'} capability
   * @param {object} [options]
   * @param {string} [options.preferredAccountId]  Hard affinity (conversations).
   * @param {string[]} [options.exclude]           Accounts to skip.
   * @param {number|null} [options.waitMs]         Max slot wait; null waits until release or cancellation.
   * @param {number} [options.maxFailover]         Accounts to try on connect failure.
   * @returns {Promise<Lease>}
   */
  async acquire(capability, { preferredAccountId = null, exclude = [], waitMs = 0, maxFailover = 3, signal } = {}) {
    signal?.throwIfAborted();
    if (this.shuttingDown) throw new ApiError(ErrorCodes.SERVICE_SHUTTING_DOWN);
    const excluded = new Set(exclude);
    let lastError = null;
    if (capability !== 'chat') this._triggerWarmup(capability);

    for (let attempt = 0; attempt < Math.max(1, maxFailover); attempt++) {
      let entry;
      try {
        entry = await this._reserve(capability, { preferredAccountId, exclude: excluded, waitMs, signal });
      } catch (reserveError) {
        if (signal?.aborted) throw signal.reason;
        // Every remaining account was already tried: report the real cause.
        if (lastError) break;
        throw reserveError;
      }
      try {
        signal?.throwIfAborted();
        const client = await this._ensureClient(entry, { wake: true });
        signal?.throwIfAborted();
        // A cold account taken because nothing live was free: let its VM settle first.
        const settleMs = entry.readyAt - Date.now();
        if (settleMs > 0 && !preferredAccountId) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, settleMs);
            signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
          });
        }
        this._recordUse(entry, capability);
        return new Lease(this, entry, capability, client);
      } catch (err) {
        this._releaseSlot(entry, capability);
        if (signal?.aborted) throw signal.reason;
        const apiError = classifyUpstreamError(err);
        // An IP-wide 429 says nothing about this account: don't degrade it.
        if (!isUpstreamRateLimited(err)) this._reportFailure(entry, apiError);
        lastError = apiError;
        log.warn({ account: entry.id, capability, code: apiError.code, err: sanitize(err.message) }, 'Account connection failed; failing over');
        if (preferredAccountId) break;
        excluded.add(entry.id);
      }
    }

    if (preferredAccountId) {
      throw new ApiError(ErrorCodes.CONVERSATION_UNAVAILABLE, { cause: lastError || undefined });
    }
    throw lastError || new ApiError(ErrorCodes.NO_ACCOUNTS_AVAILABLE);
  }

  _reserve(capability, { preferredAccountId, exclude, waitMs, signal }) {
    signal?.throwIfAborted();
    const now = Date.now();
    const candidates = [...this.entries.values()].filter((e) => this._supports(e, capability) && !exclude.has(e.id) && (!preferredAccountId || e.id === preferredAccountId));

    if (candidates.length === 0) {
      if (preferredAccountId) return Promise.reject(new ApiError(ErrorCodes.CONVERSATION_UNAVAILABLE));
      const anySupported = [...this.entries.values()].some((e) => this._supports(e, capability));
      return Promise.reject(new ApiError(ErrorCodes.NO_ACCOUNTS_AVAILABLE, {
        message: anySupported
          ? `Every available upstream account for '${capability}' already failed this request.`
          : `No upstream accounts are configured or enabled for '${capability}'.`
      }));
    }

    const healthy = candidates.filter((e) => this._isHealthy(e, now));
    if (healthy.length === 0) {
      const coolingDown = candidates.filter((e) => e.status !== 'expired').map((e) => e.cooldownUntil - now);
      const retryAfter = coolingDown.length ? Math.max(1, Math.ceil(Math.min(...coolingDown) / 1000)) : undefined;
      if (preferredAccountId) return Promise.reject(new ApiError(ErrorCodes.CONVERSATION_UNAVAILABLE));
      return Promise.reject(new ApiError(ErrorCodes.NO_ACCOUNTS_AVAILABLE, {
        message: `All ${candidates.length} upstream account(s) for '${capability}' are temporarily unhealthy (expired credentials or cooling down after failures).`,
        retryAfter
      }));
    }

    const entry = this._pick(capability, { preferredAccountId, exclude });
    if (entry) {
      entry.active[capability] += 1;
      return Promise.resolve(entry);
    }

    if (waitMs !== null && waitMs <= 0) {
      return Promise.reject(new ApiError(ErrorCodes.CAPACITY_EXCEEDED, { retryAfter: 5 }));
    }

    // Every slot is busy: wait FIFO for a release.
    return new Promise((resolve, reject) => {
      const remove = () => {
        const queue = this.waiters[capability];
        const idx = queue.indexOf(waiter);
        if (idx !== -1) queue.splice(idx, 1);
        waiter.cleanup();
      };
      const abort = () => { remove(); reject(signal.reason || new Error('Account slot wait aborted.')); };
      const waiter = {
        options: { preferredAccountId, exclude }, resolve, reject, timer: null,
        cleanup: () => { clearTimeout(waiter.timer); signal?.removeEventListener('abort', abort); }
      };
      if (waitMs !== null) waiter.timer = setTimeout(() => {
        remove();
        reject(new ApiError(ErrorCodes.CAPACITY_EXCEEDED, { retryAfter: 10 }));
      }, waitMs);
      this.waiters[capability].push(waiter);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  _drain(capability) {
    const queue = this.waiters[capability];
    for (let i = 0; i < queue.length;) {
      const waiter = queue[i];
      const entry = this._pick(capability, waiter.options);
      if (!entry) {
        i++;
        continue;
      }
      entry.active[capability] += 1;
      queue.splice(i, 1);
      waiter.cleanup();
      waiter.resolve(entry);
    }
  }

  _releaseSlot(entry, capability) {
    entry.active[capability] = Math.max(0, entry.active[capability] - 1);
    // Pace the account: it may take its next job of this capability only after a rest.
    const rest = capability === 'chat' ? 0 : config.pool.videoRestMs;
    if (rest) {
      entry.restingUntil = entry.restingUntil || {};
      entry.restingUntil[capability] = Date.now() + rest;
      const wake = setTimeout(() => {
        this._drain(capability);
        this.emit('slot-released', capability);
      }, rest + 50);
      wake.unref?.();
    }
    setImmediate(() => {
      this._drain(capability);
      this.emit('slot-released', capability);
    });
  }

  _finishLease(lease, outcome) {
    const { entry, capability } = lease;
    this._releaseSlot(entry, capability);
    // Media jobs spend credits: keep the stored quota current.
    if (capability !== 'chat') this.refreshQuota(entry, { minIntervalMs: 15000 }).catch(() => {});
    entry.pendingStats.requests += 1;
    if (outcome.success) {
      this._reportSuccess(entry);
    } else if (outcome.error) {
      this._reportFailure(entry, outcome.error);
    }
  }

  // ---------------------------------------------------------------------------
  // Health / circuit breaker
  // ---------------------------------------------------------------------------

  _reportSuccess(entry) {
    entry.failures = 0;
    entry.cooldownUntil = 0;
    if (entry.status !== 'online') this._setStatus(entry, 'online');
    for (const capability of CAPABILITIES) this._drain(capability);
  }

  _reportFailure(entry, apiError) {
    if (!apiError || !isAccountLevelFailure(apiError)) return;
    entry.failures += 1;
    entry.pendingStats.failures += 1;
    const cred = describeCredential(entry.doc.credential);

    if (apiError.code === 'upstream_auth_failed') {
      this._retireClient(entry, 'auth_failed');
      // If the account has an attached session cookie, trigger automatic WSS re-derivation immediately
      if (cred.has_cookie && cred.cookie) {
        entry.forceRefresh = true;
        entry.cooldownUntil = Date.now() + config.pool.failureCooldownBaseMs;
        this._setStatus(entry, 'degraded', apiError);
        log.info({ account: entry.id, name: entry.doc.name }, 'Upstream auth failed for cookie-attached account; triggering auto-renewal');
        this.autoRenewAccount(entry).catch((err) => {
          log.warn({ account: entry.id, err: sanitize(err.message) }, 'Immediate auto-renewal failed; auto-recovery watchdog will retry');
        });
      } else {
        entry.cooldownUntil = Number.MAX_SAFE_INTEGER;
        this._setStatus(entry, 'expired', apiError);
        log.error({ account: entry.id, name: entry.doc.name }, 'Account credentials rejected (no cookie attached); marked as expired');
      }
      return;
    }

    const backoff = Math.min(config.pool.failureCooldownBaseMs * 2 ** (entry.failures - 1), config.pool.failureCooldownMaxMs);
    // A single transient error does not trip the breaker.
    if (entry.failures >= 2) {
      entry.cooldownUntil = Date.now() + backoff;
      // If account with cookie keeps failing, attempt to re-derive fresh WSS
      if (cred.has_cookie && cred.cookie && entry.failures >= 3 && !entry.isRenewing) {
        log.info({ account: entry.id, name: entry.doc.name }, 'Account accumulated multiple failures; triggering auto-renewal');
        this.autoRenewAccount(entry).catch(() => {});
      }
    }
    this._setStatus(entry, 'degraded', apiError);
  }

  _setStatus(entry, status, apiError = null) {
    const changed = entry.status !== status;
    entry.status = status;
    const update = { status };
    if (apiError) update.last_error = { code: apiError.code, message: sanitize(apiError.message), at: new Date() };
    if (status === 'online') update.last_connected_at = new Date();
    if (changed || apiError) {
      Account.updateOne({ _id: entry.id }, { $set: update }).catch((err) => log.warn({ err: err.message }, 'Failed to persist account status'));
    }
  }

  async _flushStats() {
    const ops = [];
    for (const entry of this.entries.values()) {
      const { requests, failures } = entry.pendingStats;
      if (!requests && !failures) continue;
      entry.pendingStats = { requests: 0, failures: 0 };
      ops.push({ updateOne: { filter: { _id: entry.id }, update: { $inc: { 'stats.requests': requests, 'stats.failures': failures } } } });
    }
    if (ops.length) await Account.bulkWrite(ops, { ordered: false });
  }

  // ---------------------------------------------------------------------------
  // Connections
  // ---------------------------------------------------------------------------

  _upsertEntry(doc) {
    let entry = this.entries.get(doc._id);
    if (!entry) {
      entry = {
        id: doc._id,
        doc,
        client: null,
        connecting: null,
        active: { chat: 0, image: 0, video: 0 },
        failures: 0,
        cooldownUntil: 0,
        lastUsedAt: 0,
        recentUses: { chat: [], image: [], video: [] },
        readyAt: 0,
        readyTimer: null,
        warming: false,
        lastWarmupAt: 0,
        reconnectAttempts: 0,
        forceRefresh: false,
        removed: false,
        isRenewing: null,
        lastRenewAttempt: 0,
        status: doc.status === 'expired' ? 'expired' : (doc.enabled ? 'unknown' : 'disabled'),
        pendingStats: { requests: 0, failures: 0 }
      };
      const cred = describeCredential(doc.credential);
      // Only lock into permanent cooldown if expired AND does NOT have a cookie to renew from
      if (entry.status === 'expired' && !cred.has_cookie) {
        entry.cooldownUntil = Number.MAX_SAFE_INTEGER;
      }
      this.entries.set(doc._id, entry);
    } else {
      entry.doc = doc;
    }
    return entry;
  }

  /**
   * Returns a connected client. Meta suspends idle VMs after a few minutes; only
   * `wake: true` callers (jobs, admin test/refresh) may resume one. Background
   * reconnects leave a sleeping VM alone instead of opening muse.ai every few
   * minutes for every account.
   */
  /** Remaining pause (ms) for new upstream connections through this account's egress. */
  _rateLimitRemaining(entry, now = Date.now()) {
    const key = egressKey(entry.doc);
    const state = key && this.upstreamBackoff.get(key);
    return state ? Math.max(0, state.until - now) : 0;
  }

  _noteConnectOutcome(entry, err) {
    const key = egressKey(entry.doc);
    if (!key) return;
    if (!err) {
      this.upstreamBackoff.delete(key);
      return;
    }
    if (!isUpstreamRateLimited(err) || err.code === 'UPSTREAM_RATE_LIMITED') return;
    const prev = this.upstreamBackoff.get(key);
    const ms = Math.min(RATE_LIMIT_BACKOFF_MAX_MS, prev ? prev.ms * 2 : RATE_LIMIT_BACKOFF_MIN_MS);
    this.upstreamBackoff.set(key, { until: Date.now() + ms, ms });
    log.warn({ egress: key, pauseSec: ms / 1000 }, 'Upstream rate limited new connections (HTTP 429); pausing new connections through this egress');
  }

  _ensureClient(entry, { wake = false } = {}) {
    if (entry.client && entry.client.ws && entry.client.ws.readyState === 1) return Promise.resolve(entry.client);
    const paused = !entry.connecting && this._rateLimitRemaining(entry);
    if (paused) {
      const err = new Error(`Upstream is rate limiting new connections from this server (HTTP 429). Retrying in ${Math.ceil(paused / 1000)}s.`);
      err.code = 'UPSTREAM_RATE_LIMITED';
      return Promise.reject(err);
    }
    if (entry.connecting) {
      // A background connect may give up on a sleeping VM; a caller that needs the account then wakes it.
      return wake && !entry.connectingWake ? entry.connecting.catch(() => this._ensureClient(entry, { wake: true })) : entry.connecting;
    }
    if (!wake && entry.sleeping) {
      return Promise.reject(new ApiError(ErrorCodes.UPSTREAM_ERROR, { message: 'The account VM is asleep; it is woken when a job needs it.' }));
    }
    entry.connectingWake = wake;
    entry.connecting = this._connect(entry, { wake }).then((client) => {
      this._noteConnectOutcome(entry, null);
      return client;
    }, (err) => {
      this._noteConnectOutcome(entry, err);
      throw err;
    }).finally(() => {
      entry.connecting = null;
      entry.connectingWake = false;
    });
    return entry.connecting;
  }

  _markSleeping(entry) {
    if (!entry.sleeping) log.info({ account: entry.id, name: entry.doc.name }, 'VM is asleep; leaving it until a job needs this account');
    entry.sleeping = true;
  }

  async _connect(entry, { wake = false } = {}) {
    connStats.connects += 1;
    if (wake) connStats.connect_wake += 1;
    // One proxy per connection: with proxy "pool" a random pool entry is picked here
    // for the muse.ai HTTP calls (token renewal / wake); the WebSocket always goes direct.
    // A renewal that ran just before (watchdog / keep-alive) already picked one: reuse it.
    const pinned = pinnedProxy(entry);
    const proxy = pinned !== undefined ? pinned : wakeProxy(entry.doc);
    entry.renewedProxy = undefined;
    const renewOptions = wake ? { wake: true, proxy } : { proxy };
    let credential = entry.doc.credential;
    let cred = describeCredential(credential);
    if (cred.type === 'wss' && cred.wss_expired) {
      throw new ApiError(ErrorCodes.UPSTREAM_AUTH_FAILED, { message: 'The account wss:// URL has expired and no cookie is attached for renewal. Update the account credentials.' });
    }

    // If account has an attached cookie and WSS is missing or expired or forced, auto-renew before connecting
    if (cred.has_cookie && (!cred.has_wss || cred.wss_expired || entry.forceRefresh)) {
      const why = !cred.has_wss ? 'no_wss' : cred.wss_expired ? 'wss_expired' : 'force_refresh';
      connStats.renew_reasons[why] = (connStats.renew_reasons[why] || 0) + 1;
      try {
        log.info({ account: entry.id, name: entry.doc.name }, 'Account credentials missing or expired WSS; auto-renewing from cookie before connect');
        await this._renewCredential(entry, renewOptions);
        credential = entry.doc.credential;
        cred = describeCredential(credential);
      } catch (renewErr) {
        log.warn({ account: entry.id, err: sanitize(renewErr.message) }, 'Pre-connect auto-renewal failed; attempting direct client connection');
      }
    }

    // VM known or likely asleep and this connect may wake it: wake first instead of opening a
    // WebSocket that can only fail with 502 (one wasted connection per cold connect).
    if (wake && cred.has_cookie && (entry.sleeping || entry.likelyAsleep) && Date.now() - (entry.lastRenewedAt || 0) > 60000) {
      connStats.prewake = (connStats.prewake || 0) + 1;
      try {
        await this._renewCredential(entry, renewOptions);
        credential = entry.doc.credential;
        cred = describeCredential(credential);
      } catch (err) {
        log.warn({ account: entry.id, err: sanitize(err.message) }, 'Pre-connect wake failed; trying the stored session');
      }
    }

    // One job proxy per ACCOUNT (same IP across its reconnects); null = direct.
    let jobProxy = proxyPool.job.pickFor(entry.id);
    const buildClient = (force) => {
      const client = new MuseClient({ cookies: entry.doc.credential, proxy, jobProxy, downloadDirect: config.jobs.downloadDirect });
      if (force) client.forceRefresh = true;
      return client;
    };
    // A job proxy that cannot be reached is retried through a different proxy
    // right away (not a reason to renew the token).
    const connectClient = async () => {
      const triedJobProxies = new Set();
      for (let attempt = 0; ; attempt += 1) {
        if (jobProxy) triedJobProxies.add(jobProxy);
        const c = buildClient(false);
        try {
          await c.connect();
          return c;
        } catch (err) {
          this._closeClient(c, 'handshake_failed');
          if (attempt < 3 && jobProxy && proxyPool.job.reportFailure(jobProxy, err)) {
            const nextProxy = proxyPool.job.pick({ exclude: triedJobProxies });
            if (nextProxy) {
              log.warn({ account: entry.id, jobProxy: proxyLabel(jobProxy), nextProxy: proxyLabel(nextProxy), err: sanitize(err.message) }, 'Job proxy unreachable; retrying through another proxy');
              jobProxy = nextProxy;
              continue;
            }
          }
          throw err;
        }
      }
    };

    let client = null;
    try {
      client = await connectClient();
    } catch (err) {
      // 502/503/504 on the WSS handshake usually means the VM is suspended: a cookie
      // renewal requests a wake over HTTP when this connection is needed by a job.
      const retryable = err.code === 'MUSE_AUTH_EXPIRED' || /403|401|\b50[234]\b|closed before the handshake|ECONNREFUSED|ETIMEDOUT|expired/i.test(err.message || '');
      this._closeClient(client, 'connect_failed');

      // If account has a session cookie and hit a retryable error, auto-renew fresh WSS URL from the cookie
      if (cred.has_cookie && retryable) {
        log.info({ account: entry.id, name: entry.doc.name }, 'WebSocket connection failed with retryable error; regenerating from attached cookie');
        try {
          await this._renewCredential(entry, renewOptions);
          client = await connectClient();
        } catch (healErr) {
          this._closeClient(client);
          if (!isVmUnavailable(healErr) && healErr.code !== 'MUSE_VM_SUSPENDED') throw healErr;
          if (!wake) {
            this._markSleeping(entry);
            throw healErr;
          }
          // The HTTP wake was accepted, but the VM may need a few more seconds.
          // Retry the handshake only; never open a browser as a recovery path.
          log.info({ account: entry.id, name: entry.doc.name }, 'VM still unavailable after HTTP wake; retrying handshake');
          try {
            client = await this._connectWithRetry(entry, buildClient);
          } catch (wakeErr) {
            log.warn({ account: entry.id, name: entry.doc.name, err: sanitize(wakeErr.message) }, 'VM did not resume after HTTP wake');
            throw wakeErr;
          }
        }
      } else {
        throw err;
      }
    }

    entry.client = client;
    // A token renewed or a VM woken just now: give the VM a minute before it takes work.
    if (Date.now() - (entry.lastRenewedAt || 0) < 120000) this._holdUntilReady(entry);
    entry.sleeping = false;
    entry.likelyAsleep = false;
    entry.forceRefresh = false;
    entry.reconnectAttempts = 0;
    this._setStatus(entry, 'online');
    this._persistRenewedCredential(entry, client);
    this._attachClientHandlers(entry, client);
    client.writeFile('AGENTS.md', Buffer.from(ISOLATION_POLICY, 'utf8')).catch(() => {});
    log.info({ account: entry.id, name: entry.doc.name, proxy: proxyLabel(proxy), jobProxy: proxyLabel(jobProxy) }, 'Upstream connection established');
    setImmediate(() => this.refreshQuota(entry, { minIntervalMs: 30 * 60 * 1000 }).catch(() => {}));
    return client;
  }

  /** Connects a freshly woken VM, retrying while it still answers 5xx. */
  async _connectWithRetry(entry, buildClient) {
    let lastErr = null;
    for (let i = 0; i < VM_WAKE_CONNECT_ATTEMPTS; i += 1) {
      await new Promise((r) => setTimeout(r, VM_WAKE_RETRY_DELAY_MS));
      const client = buildClient(false);
      try {
        await client.connect();
        return client;
      } catch (err) {
        this._closeClient(client);
        lastErr = err;
        if (!isVmUnavailable(err)) break;
      }
    }
    throw lastErr;
  }

  /**
   * Stores a credential refreshed out of band (services/cookieRefresh) on the live
   * entry. The upstream keeps honouring the previous cookie, so the connected
   * client is deliberately left alone: retiring it would drop running jobs.
   */
  applyRefreshedCredential(accountId, credential) {
    const entry = this.entries.get(accountId);
    if (!entry || !credential || entry.doc.credential === credential) return false;
    const info = describeCredential(credential);
    if (describeCredential(entry.doc.credential).has_cookie && !info.has_cookie) return false; // never downgrade
    entry.doc.credential = credential;
    entry.doc.credential_type = info.type;
    entry.doc.wss_expires_at = info.wss_expires_at ? new Date(info.wss_expires_at) : null;
    return true;
  }

  _persistRenewedCredential(entry, client) {
    const renewed = client.refreshedCredential
      || (client.wsUrl && client.hybridMode ? buildHybrid(client.wsUrl, client.cookies) : null)
      || client.refreshedCookies;
    if (!renewed || renewed === entry.doc.credential) return;
    const info = describeCredential(renewed);
    // Never downgrade a credential: keep the cookie part if the renewal lost it.
    if (describeCredential(entry.doc.credential).has_cookie && !info.has_cookie) return;
    entry.doc.credential = renewed;
    Account.updateOne(
      { _id: entry.id },
      { $set: { credential: renewed, credential_type: info.type, wss_expires_at: info.wss_expires_at ? new Date(info.wss_expires_at) : null } }
    )
      .then(() => log.info({ account: entry.id }, 'Persisted auto-renewed credentials'))
      .catch((err) => log.warn({ account: entry.id, err: err.message }, 'Failed to persist renewed credentials'));
  }

  _attachClientHandlers(entry, client) {
    const connectedAt = Date.now();
    client.on('error', (err) => {
      log.warn({ account: entry.id, err: sanitize(err.message) }, 'Upstream socket error');
    });
    client.on('close', () => {
      if (entry.client !== client) return; // stale/retired client
      entry.client = null;
      if (entry.removed || !entry.doc.enabled || this.shuttingDown) return;
      const cred = describeCredential(entry.doc.credential);
      if (cred.type === 'wss' && cred.wss_expired) {
        entry.cooldownUntil = Number.MAX_SAFE_INTEGER;
        this._setStatus(entry, 'expired', new ApiError(ErrorCodes.UPSTREAM_AUTH_FAILED, { message: 'The wss:// URL expired and cannot be renewed without a cookie.' }));
        return;
      }
      if (cred.has_cookie && cred.wss_expired) {
        log.info({ account: entry.id }, 'Socket closed and WSS is expired; auto-renewing wss from cookie');
        this.autoRenewAccount(entry).catch(() => {});
        return;
      }
      if (Date.now() - connectedAt > 60000) entry.reconnectAttempts = 0;
      if (entry.reconnectAttempts >= 5) {
        log.warn({ account: entry.id }, 'Connection closed 5 times; attempting autoRenewAccount if cookie is present');
        if (cred.has_cookie && !entry.isRenewing) {
          this.autoRenewAccount(entry).catch(() => {});
        }
        return;
      }
      // An account that cannot take a job now (video/image paused, no quota) stays disconnected.
      if (!this._needsSocket(entry)) return;
      // An idle account's socket closes because its VM went to sleep: reconnecting now only fails
      // the handshake (a wasted connection through the farm proxies). Leave it cold; a job or the
      // warm-up (when live accounts run short) connects it with a wake.
      const busy = entry.active.chat + entry.active.image + entry.active.video > 0;
      if (!busy && Date.now() - (entry.lastUsedAt || 0) > IDLE_RECONNECT_MS) {
        entry.likelyAsleep = true;
        connStats.idle_close_no_reconnect = (connStats.idle_close_no_reconnect || 0) + 1;
        return;
      }
      entry.reconnectAttempts += 1;
      const delay = 3000 * entry.reconnectAttempts;
      log.info({ account: entry.id, delayMs: delay }, 'Connection closed; scheduling keep-warm reconnect');
      if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = setTimeout(() => {
        entry.reconnectTimer = null;
        if (!entry.client && !entry.removed && entry.doc.enabled) this._backgroundConnect(entry);
      }, delay);
      entry.reconnectTimer.unref?.();
    });
  }

  _closeClient(client, reason = 'pool_close') {
    if (!client) return;
    try {
      client.removeAllListeners('close');
      client.close(reason);
    } catch (e) {
      /* ignore */
    }
  }

  /**
   * Detaches the current client so new requests open a fresh connection, while
   * in-flight requests on the old socket are allowed to finish.
   */
  _retireClient(entry, reason = 'unspecified') {
    const old = entry.client;
    if (!old) return;
    connStats.retires[reason] = (connStats.retires[reason] || 0) + 1;
    entry.client = null;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const busy = entry.active.chat + entry.active.image + entry.active.video;
      if (busy === 0 || Date.now() - startedAt > RETIRE_MAX_WAIT_MS) {
        clearInterval(timer);
        this._closeClient(old, 'retire:' + reason);
      }
    }, RETIRE_CHECK_INTERVAL_MS);
    timer.unref?.();
  }

  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // Keep-alive & Automated Recovery Watchdog
  // ---------------------------------------------------------------------------

  async keepAlive() {
    for (const entry of this.entries.values()) {
      if (!entry.doc.enabled || entry.removed) continue;
      // Idle VM: keep-alive must not wake it (or renew a token nobody uses).
      if (entry.sleeping) continue;
      const cred = describeCredential(entry.doc.credential);

      if (cred.type === 'wss') {
        if (cred.wss_expired) {
          entry.cooldownUntil = Number.MAX_SAFE_INTEGER;
          this._setStatus(entry, 'expired', new ApiError(ErrorCodes.UPSTREAM_AUTH_FAILED, { message: 'The wss:// URL expired. Attach a cookie to enable automatic renewal.' }));
        } else {
          this._backgroundConnect(entry);
        }
        continue;
      }

      if (cred.has_cookie) {
        if (!this._needsSocket(entry)) continue;
        const remaining = (cred.wss_expires_at || 0) - Date.now();
        // Only renew when expired/expiring or degraded/expired. A merely disconnected
        // socket with a valid WSS only needs a plain reconnect (no wake proxy churn).
        if (cred.wss_expired || remaining < 30 * 60 * 1000 || entry.status === 'expired' || entry.status === 'degraded') {
          if (!this._takeConnectBudget()) continue;
          log.info({ account: entry.id, remainingMins: Math.round(remaining / 60000) }, 'Keep-alive auto-renewing account WSS from cookie');
          await this.autoRenewAccount(entry).catch((err) => {
            log.warn({ account: entry.id, err: sanitize(err.message) }, 'Keep-alive autoRenewAccount failed');
          });
          continue;
        }

        // Otherwise keep socket warm
        this._backgroundConnect(entry);
        continue;
      }
    }
  }

  /**
   * Automatically re-derives a fresh wss:// URL from the account's attached session cookie,
   * updates the database & in-memory entry, and reconnects the client to the pool.
   * Includes mutex locking (entry.isRenewing) to prevent duplicate concurrent extractions.
   */
  async autoRenewAccount(entry, options = {}) {
    const { wake = false, ...renewOptions } = options;
    const renewed = await this._renewCredential(entry, { ...renewOptions, ...(wake ? { wake: true } : {}) });
    if (!renewed) return null;
    const client = await this._ensureClient(entry, { wake });
    this._reportSuccess(entry);
    return { ...renewed, client };
  }

  // Renewal never waits for a connection: _connect may itself be its caller.
  async _renewCredential(entry, options = {}) {
    connStats.renewals += 1;
    if (options.wake) connStats.renew_wake += 1;
    if (!entry || entry.removed || !entry.doc.enabled) return null;
    if (entry.isRenewing) {
      return entry.isRenewing;
    }

    const renewPromise = (async () => {
      const cred = describeCredential(entry.doc.credential);
      if (!cred.has_cookie || !cred.cookie) {
        log.warn({ account: entry.id, name: entry.doc.name }, 'Cannot auto-renew account: no session cookie attached');
        return null;
      }

      log.info({ account: entry.id, name: entry.doc.name }, 'Auto-renewing WSS URL from attached cookie...');

      let result;
      const usesWakePool = !entry.doc.proxy || entry.doc.proxy === 'pool';
      const triedWakeProxies = new Set();
      let proxy = options.proxy !== undefined ? options.proxy : wakeProxy(entry.doc);
      const maxWakeProxyAttempts = usesWakePool ? 3 : 1;
      for (let attempt = 1; ; attempt += 1) {
        if (proxy) triedWakeProxies.add(proxy);
        try {
          if (options.proxy === undefined) entry.renewedProxy = proxy; // the next _connect uses the same IP
          result = await fetchWssFromCookie(cred.cookie, proxy, { ...options, proxy });
          break;
        } catch (err) {
          // The add/wake proxy itself was unreachable or blocked: report it and try another wake proxy.
          const reported = proxyPool.reportFailure?.(proxy, err);
          if (reported) entry.renewedProxy = undefined;
          if (err.code === 'MUSE_VM_SUSPENDED') {
            // Not a failure: Meta suspends idle VMs. Woken on demand (see _ensureClient).
            this._markSleeping(entry);
            throw err;
          }
          const canRetryProxy = usesWakePool && attempt < maxWakeProxyAttempts && (reported || /403|407|timeout|timed out|ERR_CANCELED|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|tunnel|proxy/i.test(err.message || ''));
          if (canRetryProxy && typeof proxyPool.pick === 'function') {
            const nextProxy = proxyPool.pick({ exclude: triedWakeProxies });
            if (nextProxy && nextProxy !== proxy) {
              log.warn({ account: entry.id, name: entry.doc.name, proxy: proxyLabel(proxy), nextProxy: proxyLabel(nextProxy), err: sanitize(err.message) }, 'Wake proxy failed during credential renewal; retrying through another wake proxy');
              proxy = nextProxy;
              continue;
            }
          }
          log.error({ account: entry.id, name: entry.doc.name, err: sanitize(err.message) }, 'Auto-renewal fetchWssFromCookie failed');
          if (err.code === 'MUSE_AUTH_EXPIRED' || /invalid session|session expired|login required/i.test(err.message || '')) {
            entry.cooldownUntil = Number.MAX_SAFE_INTEGER;
            this._setStatus(entry, 'expired', classifyUpstreamError(err));
          } else {
            entry.cooldownUntil = Date.now() + 60000;
            this._setStatus(entry, 'degraded', classifyUpstreamError(err));
          }
          throw err;
        }
      }

      if (!result || !result.wsUrl) {
        throw new Error('Automated extraction succeeded but returned no WebSocket URL.');
      }

      const info = describeCredential(result.hybrid);
      entry.doc.credential = result.hybrid;
      entry.lastRenewedAt = Date.now();

      await Account.updateOne(
        { _id: entry.id },
        {
          $set: {
            credential: result.hybrid,
            credential_type: info.type,
            wss_expires_at: result.expiry ? new Date(result.expiry) : null,
            status: 'unknown',
            last_error: null
          }
        }
      ).catch((err) => log.warn({ account: entry.id, err: err.message }, 'Failed to persist auto-renewed credentials'));

      this._retireClient(entry, 'credential_renewed');
      entry.failures = 0;
      entry.cooldownUntil = 0;
      entry.forceRefresh = false;
      entry.reconnectAttempts = 0;
      entry.status = 'unknown';

      return { ok: true, entry, wss_expires_at: result.expiry };
    })();

    entry.isRenewing = renewPromise.finally(() => {
      entry.isRenewing = null;
    });

    return entry.isRenewing;
  }

  /**
   * Scans all loaded enabled accounts, finds any that are unusable
   * (expired, degraded, offline, disconnected, or having expired/soon-expiring WSS) while
   * possessing an attached cookie, and auto-renews them.
   */
  async autoRecoverUnusableAccounts({ force = false } = {}) {
    // The 45s watchdog interval must not start a sweep while the previous one is still running.
    if (this._recovering) return this._recovering;
    this._recovering = this._autoRecoverUnusableAccounts({ force }).finally(() => {
      this._recovering = null;
    });
    return this._recovering;
  }

  async _autoRecoverUnusableAccounts({ force }) {
    const results = [];
    const now = Date.now();

    for (const entry of this.entries.values()) {
      if (!entry.doc.enabled || entry.removed) continue;
      const cred = describeCredential(entry.doc.credential);
      if (!cred.has_cookie || !cred.cookie) continue;

      const isConnected = Boolean(entry.client && entry.client.ws && entry.client.ws.readyState === 1);
      const isExpiredOrDegraded = entry.status === 'expired' || entry.status === 'degraded' || entry.status === 'offline';
      const isWssExpiring = cred.wss_expired || (cred.wss_expires_at && cred.wss_expires_at <= now + 15 * 60 * 1000);
      const hasFailures = entry.failures > 0;
      const isDisconnected = !isConnected;

      // A live socket is proof the account works: renewing it would open a second
      // connection to the same VM, and the upstream then drops the one in use (EPIPE).
      const isUnusable = force || isExpiredOrDegraded || isWssExpiring || isDisconnected;
      if (!isUnusable) continue;
      if (!force && entry.sleeping) continue; // idle VM, woken on demand
      // Never renew under a running job: renewing opens a second connection to the
      // same VM and the upstream drops the one the job is using, so the job hangs
      // until its timeout. Recover the account once its jobs are done.
      if (!force && (entry.active.chat + entry.active.image + entry.active.video) > 0) continue;
      // The client is already reconnecting on its own; don't race it with a second connection.
      if (!force && !isExpiredOrDegraded && !isWssExpiring && (entry.connecting || entry.reconnectTimer)) continue;
      // Accounts that cannot take a job now are not reconnected/renewed in the background
      // (expired ones still are: that is how a dead cookie gets noticed and reported).
      if (!force && entry.status !== 'expired' && !this._needsSocket(entry, now)) continue;

      // Throttle: don't attempt renewal for the same account more often than every 45s unless forced
      if (!force && entry.lastRenewAttempt && (now - entry.lastRenewAttempt) < 45000) {
        continue;
      }
      if (entry.isRenewing) continue;
      if (this._rateLimitRemaining(entry)) continue; // Meta is rate limiting this egress: don't extend the block
      if (!force && !this._takeConnectBudget(now)) continue; // background connect budget (farm DDoS filter)

      // Not connected is not the same as broken: the stored wss:// URL lives about
      // 20 hours, so a plain reconnect reuses the session the upstream already knows.
      // Re-deriving one costs an HTTP wake through the wake proxy and makes the
      // upstream see a brand new client, which is what drove the churn measured on
      // 2026-12-02 (one node: 460 renewals and 800 connects in 30 min for 350 live
      // sockets, every retire attributed to 'credential_renewed').
      if (!force && isDisconnected && !isExpiredOrDegraded && !isWssExpiring) {
        entry.lastRenewAttempt = now;
        connStats.reconnects_without_renew = (connStats.reconnects_without_renew || 0) + 1;
        this._ensureClient(entry).catch(() => {});
        results.push({ id: entry.id, name: entry.doc.name, recovered: true, status: 'reconnecting' });
        continue;
      }

      entry.lastRenewAttempt = now;
      log.info({ account: entry.id, name: entry.doc.name, reason: { isExpiredOrDegraded, isWssExpiring, hasFailures, isDisconnected } }, 'Watchdog auto-recovering unusable account...');

      try {
        await this.autoRenewAccount(entry);
        results.push({ id: entry.id, name: entry.doc.name, recovered: true, status: 'online' });
      } catch (err) {
        log.warn({ account: entry.id, name: entry.doc.name, err: sanitize(err.message) }, 'Watchdog auto-recovery attempt failed for account');
        results.push({ id: entry.id, name: entry.doc.name, recovered: false, error: err.message });
      }
    }

    return results;
  }

  // ---------------------------------------------------------------------------
  // Administration
  // ---------------------------------------------------------------------------

  /**
   * Aligns the pool with the database for this node's group: loads accounts that
   * appeared (imported or moved here elsewhere), drops ones that were deleted or
   * moved away, and reloads ones whose enabled flag, capabilities or concurrency
   * were edited on another node.
   */
  async syncFromDb() {
    if (this._syncing || this.shuttingDown) return null;
    this._syncing = true;
    try {
      const docs = await Account.find({ group: config.pool.group }).select('_id enabled capabilities concurrency').lean();
      const seen = new Set();
      const counts = { added: 0, removed: 0, changed: 0 };
      const same = (a, b) => JSON.stringify(a || {}) === JSON.stringify(b || {});
      for (const doc of docs) {
        seen.add(doc._id);
        const entry = this.entries.get(doc._id);
        if (!entry) {
          if (await this.reload(doc._id)) counts.added += 1;
        } else if (entry.doc.enabled !== doc.enabled || !same(entry.doc.capabilities, doc.capabilities) || !same(entry.doc.concurrency, doc.concurrency)) {
          await this.reload(doc._id);
          counts.changed += 1;
        }
      }
      for (const id of [...this.entries.keys()]) {
        if (!seen.has(id)) {
          this.remove(id);
          counts.removed += 1;
        }
      }
      if (counts.added || counts.removed || counts.changed) log.info({ group: config.pool.group || '(default)', ...counts }, 'Account pool synced with the database');
      return counts;
    } finally {
      this._syncing = false;
    }
  }

  /** Re-reads an account from the database and applies changes live. */
  async reload(accountId) {
    const doc = await Account.findById(accountId).select('+credential +proxy').lean();
    const existing = this.entries.get(accountId);
    if (!doc || doc.group !== config.pool.group) {
      if (existing) this.remove(accountId);
      return null;
    }
    const credentialChanged = existing && (existing.doc.credential !== doc.credential || existing.doc.proxy !== doc.proxy);
    const entry = this._upsertEntry(doc);
    if (credentialChanged) {
      this._retireClient(entry, 'credential_changed');
      entry.failures = 0;
      entry.cooldownUntil = 0;
      entry.forceRefresh = false;
      entry.status = 'unknown';
    }
    if (!doc.enabled) {
      this._retireClient(entry, 'disabled');
      entry.status = 'disabled';
    } else if (entry.status === 'disabled') {
      entry.status = 'unknown';
    }
    if (doc.status !== 'expired' && entry.status === 'expired' && credentialChanged) entry.cooldownUntil = 0;
    CAPABILITIES.forEach((cap) => this._drain(cap));
    return entry;
  }

  remove(accountId) {
    const entry = this.entries.get(accountId);
    if (!entry) return;
    entry.removed = true;
    this._retireClient(entry, 'removed');
    this.entries.delete(accountId);
    for (const cap of CAPABILITIES) {
      const queue = this.waiters[cap];
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].options.preferredAccountId === accountId) {
          queue[i].cleanup();
          queue[i].reject(new ApiError(ErrorCodes.CONVERSATION_UNAVAILABLE));
          queue.splice(i, 1);
        }
      }
    }
  }

  _getLoadedEntry(accountId) {
    const entry = this.entries.get(accountId);
    if (entry && entry.doc.enabled) return entry;
    const message = entry
      ? 'This account is disabled. Enable it to test, refresh or use it.'
      : `This account is not in this node's pool (its group differs from ACCOUNT_GROUP "${config.pool.group}").`;
    throw new ApiError(ErrorCodes.ACCOUNT_NOT_LOADED, { message });
  }

  /** Verifies connectivity with a real round-trip. Never throws for upstream errors. */
  async test(accountId) {
    await this.reload(accountId);
    const entry = this._getLoadedEntry(accountId);
    const startedAt = Date.now();
    try {
      if (entry.status === 'expired') {
        entry.status = 'unknown';
        entry.cooldownUntil = 0;
        entry.failures = 0;
      }
      const client = await this._ensureClient(entry, { wake: true });
      await client.listSessions();
      this._reportSuccess(entry);
      const cred = describeCredential(entry.doc.credential);
      return {
        ok: true,
        status: 'online',
        latency_ms: Date.now() - startedAt,
        credential_type: cred.type,
        wss_expires_at: cred.wss_expires_at ? new Date(cred.wss_expires_at).toISOString() : null,
        auto_renew: cred.auto_renew
      };
    } catch (err) {
      const apiError = classifyUpstreamError(err);
      this._reportFailure(entry, apiError);
      return { ok: false, status: entry.status, latency_ms: Date.now() - startedAt, error: { code: apiError.code, message: apiError.message } };
    }
  }

  /** Regenerates a fresh wss:// URL from the account cookie and persists it. */
  async refreshCredential(accountId, options = {}) {
    const doc = await Account.findById(accountId).select('+credential +proxy').lean();
    if (!doc) throw new ApiError(ErrorCodes.RESOURCE_NOT_FOUND, { message: `No such account: '${accountId}'.` });
    const cred = describeCredential(doc.credential);
    if (!cred.cookie) {
      throw new ApiError(ErrorCodes.CREDENTIAL_INVALID, { message: 'This account has no session cookie (hatch_sess=...) attached, so its wss:// URL cannot be regenerated. Update the account with a cookie.' });
    }
    let result;
    try {
      result = await fetchWssFromCookie(cred.cookie, wakeProxy(doc), options);
    } catch (err) {
      const apiError = classifyUpstreamError(err);
      throw new ApiError(ErrorCodes.CREDENTIAL_INVALID, { message: `Failed to regenerate the wss:// URL from the cookie: ${apiError.message}`, cause: err });
    }
    const info = describeCredential(result.hybrid);
    await Account.updateOne(
      { _id: accountId },
      { $set: { credential: result.hybrid, credential_type: info.type, wss_expires_at: result.expiry ? new Date(result.expiry) : null, status: 'unknown' } }
    );
    await this.reload(accountId);
    return {
      wss_expires_at: result.expiry ? new Date(result.expiry).toISOString() : null,
      credential_type: info.type,
      extracted_via: result.extractedVia || 'auto'
    };
  }

  /** Deletes all secondary upstream threads (housekeeping). */
  async cleanupSessions(accountId, { force = false } = {}) {
    const entry = this._getLoadedEntry(accountId);
    const busy = entry.active.chat + entry.active.image + entry.active.video;
    if (busy > 0 && !force) throw new ApiError(ErrorCodes.ACCOUNT_BUSY);
    const client = await this._ensureClient(entry, { wake: true }).catch((err) => {
      throw classifyUpstreamError(err);
    });
    const result = await client.deleteAllSecondarySessions();
    if (!result.ok) throw classifyUpstreamError(new Error(result.error || 'Session cleanup failed'));
    return { deleted: result.total };
  }

  /** Live, non-sensitive view of every account (admin & metrics). */
  snapshot() {
    const now = Date.now();
    const accounts = {};
    for (const entry of this.entries.values()) {
      accounts[entry.id] = {
        status: entry.status,
        connected: Boolean(entry.client && entry.client.ws && entry.client.ws.readyState === 1),
        sleeping: Boolean(entry.sleeping),
        active: { ...entry.active },
        limits: { chat: this.limitFor(entry, 'chat'), image: this.limitFor(entry, 'image'), video: this.limitFor(entry, 'video') },
        uses_24h: { chat: this._recentUseCount(entry, 'chat', now), image: this._recentUseCount(entry, 'image', now), video: this._recentUseCount(entry, 'video', now) },
        live: this._isLive(entry, now),
        warming: this._isWarming(entry, now),
        ready_at: entry.readyAt > now ? new Date(entry.readyAt).toISOString() : null,
        consecutive_failures: entry.failures,
        cooldown_until: entry.cooldownUntil > now && entry.cooldownUntil < Number.MAX_SAFE_INTEGER ? new Date(entry.cooldownUntil).toISOString() : null,
        is_renewing: Boolean(entry.isRenewing)
      };
    }
    return {
      accounts,
      waiting: { chat: this.waiters.chat.length, image: this.waiters.image.length, video: this.waiters.video.length },
      available_slots: { chat: this.availableSlots('chat'), image: this.availableSlots('image'), video: this.availableSlots('video') }
    };
  }
}

const pool = new AccountPool();

module.exports = { pool, AccountPool, Lease, detectAccountLimit, detectUpstreamOverload, isWeeklyCap, SOFT_CAP_MS, CAPABILITY_LIMIT_MS };
