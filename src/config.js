'use strict';
require('./polyfill');

/**
 * Centralized, validated runtime configuration.
 *
 * Every tunable is read from environment variables (optionally loaded from a
 * local `.env` file using Node's native loader). Invalid configuration fails
 * fast at boot with a descriptive message instead of surfacing later as an
 * obscure runtime error.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..');

// Universal robust .env loader for all Node versions (14, 16, 18, 20, 22+)
function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return false;
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    // Remove UTF-8 BOM if present
    const content = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
    const lines = content.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (!val.startsWith('"') && !val.startsWith("'")) {
        const hashIdx = val.indexOf('#');
        if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
      } else if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
        val = val.slice(1, -1).replace(/\\n/g, '\n').replace(/\\r/g, '\r');
      } else if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined || process.env[key] === '') {
        process.env[key] = val;
      }
    }
    return true;
  } catch (_) {
    return false;
  }
}

// 1. Try loading from ROOT_DIR/.env and process.cwd()/.env
loadEnvFile(path.join(ROOT_DIR, '.env'));
if (process.cwd() !== ROOT_DIR) {
  loadEnvFile(path.join(process.cwd(), '.env'));
}

// 2. Also try native process.loadEnvFile if available
if (typeof process.loadEnvFile === 'function') {
  try {
    const envFile = path.join(ROOT_DIR, '.env');
    if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  } catch (_) {}
}

// 3. Smart fallbacks for core requirements so server never crashes on empty defaults
if (!process.env.MONGODB_URI) {
  process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/muse_api';
}
if (!process.env.ADMIN_API_KEY) {
  const generatedAdminKey = 'muse_admin_' + crypto.randomBytes(24).toString('base64url');
  process.env.ADMIN_API_KEY = generatedAdminKey;
  try {
    const envPath = path.join(ROOT_DIR, '.env');
    if (fs.existsSync(envPath)) {
      let cur = fs.readFileSync(envPath, 'utf8');
      if (/^ADMIN_API_KEY=.*$/m.test(cur)) {
        cur = cur.replace(/^ADMIN_API_KEY=.*$/m, `ADMIN_API_KEY=${generatedAdminKey}`);
      } else {
        cur += `\nADMIN_API_KEY=${generatedAdminKey}\n`;
      }
      fs.writeFileSync(envPath, cur, 'utf8');
    }
  } catch (_) {}
}
if (!process.env.SIGNING_SECRET) {
  const generatedSecret = 'muse_sig_' + crypto.randomBytes(24).toString('base64url');
  process.env.SIGNING_SECRET = generatedSecret;
  try {
    const envPath = path.join(ROOT_DIR, '.env');
    if (fs.existsSync(envPath)) {
      let cur = fs.readFileSync(envPath, 'utf8');
      if (/^SIGNING_SECRET=.*$/m.test(cur)) {
        cur = cur.replace(/^SIGNING_SECRET=.*$/m, `SIGNING_SECRET=${generatedSecret}`);
      } else {
        cur += `\nSIGNING_SECRET=${generatedSecret}\n`;
      }
      fs.writeFileSync(envPath, cur, 'utf8');
    }
  } catch (_) {}
}

const problems = [];

function str(name, fallback = undefined, { required = false, minLength = 0 } = {}) {
  const raw = process.env[name];
  const value = raw === undefined || raw === '' ? fallback : String(raw).trim();
  if (required && (value === undefined || value === '')) {
    problems.push(`${name} is required.`);
    return value;
  }
  if (value !== undefined && minLength && value.length < minLength) {
    problems.push(`${name} must be at least ${minLength} characters long.`);
  }
  return value;
}

function int(name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push(`${name} must be an integer between ${min} and ${max} (received "${raw}").`);
    return fallback;
  }
  return value;
}

function bool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const normalized = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  problems.push(`${name} must be a boolean (true/false), received "${raw}".`);
  return fallback;
}

function list(name, fallback = []) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return String(raw).split(',').map((s) => s.trim()).filter(Boolean);
}

const nodeEnv = str('NODE_ENV', 'production');
const port = int('PORT', 8080, { min: 1, max: 65535 });

const config = Object.freeze({
  rootDir: ROOT_DIR,
  env: nodeEnv,
  isProduction: nodeEnv === 'production',

  server: Object.freeze({
    host: str('HOST', '0.0.0.0'),
    port,
    // Number of reverse-proxy hops to trust for client IP / protocol detection.
    trustProxy: int('TRUST_PROXY', 1, { min: 0, max: 10 }),
    publicBaseUrl: (str('PUBLIC_BASE_URL', `http://localhost:${port}`) || '').replace(/\/+$/, ''),
    corsOrigins: list('CORS_ORIGINS', ['*']),
    jsonBodyLimit: str('JSON_BODY_LIMIT', '40mb'),
    shutdownGraceMs: int('SHUTDOWN_GRACE_MS', 30000, { min: 0, max: 600000 }),
    nodeId: str('NODE_ID', `${os.hostname()}-${process.pid}`)
  }),

  database: Object.freeze({
    uri: str('MONGODB_URI', undefined, { required: true }),
    maxPoolSize: int('MONGODB_MAX_POOL_SIZE', 50, { min: 1, max: 1000 })
  }),

  security: Object.freeze({
    // Master key for administrative endpoints (account & API key management).
    adminApiKey: str('ADMIN_API_KEY', undefined, { required: true, minLength: 32 }),
    // Secret used to sign media URLs (HMAC-SHA256).
    signingSecret: str('SIGNING_SECRET', undefined, { required: true, minLength: 32 }),
    signedUrlTtlSec: int('SIGNED_URL_TTL_SEC', 7200, { min: 60, max: 30 * 86400 }),
    metricsToken: str('METRICS_TOKEN', '')
  }),

  rateLimit: Object.freeze({
    defaultPerMinute: int('RATE_LIMIT_PER_MINUTE', 120, { min: 1, max: 100000 }),
    ipPerMinute: int('IP_RATE_LIMIT_PER_MINUTE', 600, { min: 1, max: 1000000 }),
    defaultMaxConcurrentJobs: int('DEFAULT_MAX_CONCURRENT_JOBS', 20, { min: 1, max: 100000 })
  }),

  storage: Object.freeze({
    dir: path.resolve(ROOT_DIR, str('STORAGE_DIR', './storage')),
    retentionHours: int('FILE_RETENTION_HOURS', 2, { min: 1, max: 24 * 365 }),
    // Disk guard: when the storage disk has less free space than this, the oldest
    // media files are removed early (before FILE_RETENTION_HOURS) until it is back
    // above minFreeGb + headroomGb. Keeps MongoDB from dying on a full disk.
    minFreeGb: int('STORAGE_MIN_FREE_GB', 10, { min: 0, max: 10000 }),
    freeHeadroomGb: int('STORAGE_FREE_HEADROOM_GB', 5, { min: 0, max: 10000 }),
    maxImageBytes: int('MAX_IMAGE_MB', 20, { min: 1, max: 200 }) * 1024 * 1024,
    maxVideoBytes: int('MAX_VIDEO_MB', 100, { min: 1, max: 2000 }) * 1024 * 1024,
    // Reference videos of a video generation are written into the account's sandbox in 256 KB
    // /fs/write chunks (client.uploadReferenceMedia), so they are not bound by the socket message
    // size. Upload runs through the job proxy: 13 MB took 23-48s (2026-12-19); the job timeout grows
    // by VIDEO_TIMEOUT_PER_REF_MB_MS per MB.
    maxReferenceVideoBytes: int('MAX_REFERENCE_VIDEO_MB', 20, { min: 1, max: 2000 }) * 1024 * 1024,
    // Muse Video 2 takes up to 5 reference videos (each >= 4s, 30s in total) and 5 audio clips.
    maxReferenceVideos: int('MAX_REFERENCE_VIDEOS', 5, { min: 1, max: 10 }),
    // Reference audio (voice or music) goes into the sandbox like reference videos.
    maxReferenceAudioBytes: int('MAX_REFERENCE_AUDIO_MB', 30, { min: 1, max: 500 }) * 1024 * 1024,
    maxReferenceAudios: int('MAX_REFERENCE_AUDIOS', 5, { min: 1, max: 10 }),
    // A video attached to a chat message still goes upstream inline (base64 in one socket message).
    // Upstream drops the socket (write EPIPE) between 5 MB and 7 MB; 5 MB is the largest seen to work.
    maxInlineVideoBytes: int('MAX_INLINE_VIDEO_MB', 5, { min: 1, max: 2000 }) * 1024 * 1024,
    allowRemoteUrls: bool('ALLOW_REMOTE_MEDIA_URLS', true),
    remoteFetchTimeoutMs: int('REMOTE_FETCH_TIMEOUT_MS', 20000, { min: 1000, max: 120000 })
  }),

  pool: Object.freeze({
    // Only accounts whose `group` matches are loaded by this node (horizontal sharding).
    group: str('ACCOUNT_GROUP', ''),
    // Every ACCOUNT_GROUP served by the nodes of this deployment, comma separated
    // ("" = the default group, e.g. ",n2,n3"). New accounts go to the group with
    // the fewest enabled accounts. Unset: new accounts join this node's group.
    groups: (() => {
      const raw = process.env.ACCOUNT_GROUPS;
      if (raw === undefined || raw.trim() === '') return null;
      return Object.freeze([...new Set(raw.split(',').map((g) => g.trim()))]);
    })(),
    // Internal URL of the node serving each group, for admin actions on accounts
    // another node holds ("group=url,..." e.g. "=http://api:8080,n2=http://api2:8080").
    // Unset: ACCOUNT_GROUPS order maps to compose services api, api2, api3, ...
    groupUrls: (() => {
      const raw = process.env.ACCOUNT_GROUP_URLS;
      const urls = {};
      if (raw && raw.trim()) {
        for (const part of raw.split(',')) {
          const i = part.indexOf('=');
          if (i >= 0 && part.slice(i + 1).trim()) urls[part.slice(0, i).trim()] = part.slice(i + 1).trim().replace(/\/+$/, '');
        }
      } else if (process.env.ACCOUNT_GROUPS && process.env.ACCOUNT_GROUPS.trim()) {
        [...new Set(process.env.ACCOUNT_GROUPS.split(',').map((g) => g.trim()))].forEach((g, idx) => {
          urls[g] = `http://api${idx === 0 ? '' : idx + 1}:${port}`;
        });
      }
      return Object.freeze(urls);
    })(),
    defaultConcurrency: Object.freeze({
      chat: int('ACCOUNT_CHAT_CONCURRENCY', 4, { min: 1, max: 2000 }),
      image: int('ACCOUNT_IMAGE_CONCURRENCY', 2, { min: 1, max: 2000 }),
      video: int('ACCOUNT_VIDEO_CONCURRENCY', 1, { min: 1, max: 2000 })
    }),
    // Rest between two media jobs on the SAME account. The upstream answers an
    // account that generates back to back with "video generation isn't available
    // in your country or region"; measured on 2026-12-02, an account's chance of
    // that refusal grew with its videos per hour (10% at none, 38% at 1-2, 63% at
    // 3-5), so pacing each account is what keeps it usable.
    videoRestMs: int('ACCOUNT_VIDEO_REST_SEC', 90, { min: 0, max: 3600 }) * 1000,
    // How long a country/region refusal sets an account aside.
    regionPauseMs: int('REGION_PAUSE_MIN', 30, { min: 1, max: 1440 }) * 60 * 1000,
    // First retry after a weekly-cap reply (the 7-day window rolls); doubles while still capped.
    weeklyCapRetryMs: int('WEEKLY_CAP_RETRY_HOURS', 24, { min: 1, max: 168 }) * 3600 * 1000,
    // Zero keeps chat queued until a slot is free or its caller disconnects.
    chatSlotWaitMs: int('CHAT_SLOT_WAIT_MS', 0, { min: 0, max: 300000 }),
    keepAliveIntervalMs: int('KEEPALIVE_INTERVAL_MIN', 15, { min: 1, max: 1440 }) * 60 * 1000,
    failureCooldownBaseMs: int('ACCOUNT_COOLDOWN_BASE_MS', 30000, { min: 1000, max: 3600000 }),
    failureCooldownMaxMs: int('ACCOUNT_COOLDOWN_MAX_MS', 15 * 60 * 1000, { min: 1000, max: 24 * 3600000 }),
    // Warm-up of idle accounts on each image/video request (see pool._triggerWarmup).
    warmupBatchSize: int('WARMUP_BATCH_SIZE', 10, { min: 0, max: 100 }),
    warmupMaxInFlight: int('WARMUP_MAX_IN_FLIGHT', 10, { min: 0, max: 100 }),
    warmupReadyDelayMs: int('WARMUP_READY_DELAY_MS', 60000, { min: 0, max: 600000 }),
    warmupRetryMs: int('WARMUP_RETRY_MS', 5 * 60 * 1000, { min: 0, max: 3600000 }),
    warmupStaggerMs: int('WARMUP_STAGGER_MS', 1500, { min: 0, max: 60000 }),
    // Warm up cold accounts only while fewer than this many live accounts have a free slot for the
    // capability (per node). Warming on every request woke ~60 accounts/min per node (each a wake + reconnect
    // through the farm proxies) while hundreds of live accounts sat idle. 0 = warm on every request.
    // 70 per node = ~210 per 3-node gateway, enough for a burst of the ~200 concurrent requests a
    // gateway takes without falling back to cold accounts.
    warmupMinLiveFree: int('WARMUP_MIN_LIVE_FREE', 70, { min: 0, max: 10000 }),
    // Background connects (keep-alive, reconnect after a close, watchdog recovery) per node per
    // minute, refilled continuously with a burst of at most 10. Every connection goes out through
    // the farm proxy nodes, whose datacentre DDoS filter blocked a gateway IP for 5-15 min when it
    // opened thousands of connections (muse3 2026-12-16: ~30k connects/node in 5h, 95% failed
    // handshakes). Job connects and warm-ups are not limited. 0 = no limit.
    backgroundConnectsPerMin: int('BACKGROUND_CONNECTS_PER_MIN', 60, { min: 0, max: 10000 })
  }),

  jobs: Object.freeze({
    maxPendingGlobal: int('QUEUE_MAX_PENDING', 2000, { min: 1, max: 10000000 }),
    maxAttempts: int('JOB_MAX_ATTEMPTS', 3, { min: 1, max: 10 }),
    // A reply like "video generation isn't available for this account in your
    // country or region" is retried on another account and does not consume an
    // attempt, so without a cap one prompt the model simply will not make walks
    // the whole pool and benches every account it touches (m2 2026-12-02: 308
    // jobs burned 3590 accounts, 59% of all account switches that hour).
    maxAccountSwitches: int('JOB_MAX_ACCOUNT_SWITCHES', 4, { min: 1, max: 50 }),
    // Accounts that must refuse THE SAME job before the refusal is read as the
    // prompt's fault instead of the accounts': from then on the job is failed
    // and no further account is benched for it.
    promptRefusalEvidence: int('JOB_PROMPT_REFUSAL_EVIDENCE', 2, { min: 1, max: 20 }),
    // Job WebSockets a single job proxy may carry. Accounts alone decide how many jobs
    // could run, so without this a gateway oversubscribes a shrunken proxy pool and the
    // jobs time out instead of failing fast (muse3 2026-12-01: 159 jobs over 3 proxies,
    // 132 timeouts in 15 min). No cap when the pool is empty (egress is direct).
    perProxy: int('JOBS_PER_PROXY', 30, { min: 1, max: 1000 }),
    // Pull the finished media over a socket reopened WITHOUT the job proxy. Generation
    // still goes through the proxy; only the file transfer does not, because /fs/read
    // moves megabytes and a job proxy at 0.01 MB/s turns a 55s video into a 260s job.
    downloadDirect: bool('JOB_DOWNLOAD_DIRECT', false),
    pollIntervalMs: int('DISPATCHER_POLL_MS', 1000, { min: 100, max: 60000 }),
    heartbeatStaleMs: int('JOB_HEARTBEAT_STALE_MS', 90000, { min: 10000, max: 3600000 }),
    syncWaitMaxMs: int('SYNC_WAIT_MAX_MS', 150000, { min: 1000, max: 900000 }),
    image: Object.freeze({
      timeoutMs: int('IMAGE_TIMEOUT_MS', 180000, { min: 10000, max: 900000 }),
      queueTimeoutMs: int('IMAGE_QUEUE_TIMEOUT_MS', 0, { min: 0, max: 86400000 })
    }),
    video: Object.freeze({
      // Timeout of a clip up to 10s; longer clips get timeoutPerExtraSecondMs more per second.
      timeoutMs: int('VIDEO_TIMEOUT_MS', 300000, { min: 10000, max: 1800000 }),
      queueTimeoutMs: int('VIDEO_QUEUE_TIMEOUT_MS', 0, { min: 0, max: 86400000 }),
      // Muse Video 2 (2026-12-16) makes one clip of up to 30s: a 20s clip took 256s end to
      // end on m2 (2026-12-17), against 300s for a 10s clip budget. 20s -> 450s, 30s -> 600s.
      maxDurationSec: int('VIDEO_MAX_DURATION_SEC', 30, { min: 10, max: 30 }),
      timeoutPerExtraSecondMs: int('VIDEO_TIMEOUT_PER_EXTRA_SEC_MS', 15000, { min: 0, max: 120000 }),
      // Extra job time per MB of reference video, for the upload into the sandbox.
      timeoutPerReferenceMbMs: int('VIDEO_TIMEOUT_PER_REF_MB_MS', 4000, { min: 0, max: 60000 })
    }),
    chatTimeoutMs: int('CHAT_TIMEOUT_MS', 120000, { min: 5000, max: 900000 })
  }),

  webhooks: Object.freeze({
    // Off by default: no outbox polling and webhook_url is ignored on job creation.
    enabled: bool('WEBHOOKS_ENABLED', false),
    timeoutMs: int('WEBHOOK_TIMEOUT_MS', 10000, { min: 1000, max: 60000 }),
    maxAttempts: int('WEBHOOK_MAX_ATTEMPTS', 5, { min: 1, max: 20 }),
    allowPrivateTargets: bool('WEBHOOK_ALLOW_PRIVATE_TARGETS', false)
  }),

  // Chat Media Guard: blocks image/video generation through /v1/chat/completions.
  // Enforcement is based on upstream tool signals (never on prompt keywords).
  chatGuard: Object.freeze({
    enabled: bool('CHAT_MEDIA_GUARD', true),
    block_image: bool('CHAT_GUARD_BLOCK_IMAGE', true),
    block_video: bool('CHAT_GUARD_BLOCK_VIDEO', true),
    inject_policy: bool('CHAT_GUARD_INJECT_POLICY', true),
    deny_egress: bool('CHAT_GUARD_DENY_EGRESS', true),
    abort_on_status: bool('CHAT_GUARD_ABORT_ON_STATUS', true),
    cooldown_after_strikes: int('CHAT_GUARD_COOLDOWN_AFTER', 6, { min: 0, max: 100 }),
    cooldown_minutes: int('CHAT_GUARD_COOLDOWN_MINUTES', 15, { min: 1, max: 1440 }),
    strike_window_minutes: int('CHAT_GUARD_STRIKE_WINDOW_MINUTES', 60, { min: 1, max: 1440 }),
    block_message: str('CHAT_GUARD_MESSAGE', 'This chat endpoint is text-only. Use POST /v1/images/generations or POST /v1/videos/generations to create media.')
  }),

  // Redis backs the bulk account import queue (optional; import is disabled without it).
  redis: Object.freeze({
    url: str('REDIS_URL', '')
  }),

  // Rolling the session cookie forward without a login (services/cookieRefresh):
  // POST muse.ai/api/auth/check re-issues hatch_sess with a fresh 30-day Max-Age.
  // Each node refreshes the accounts of its own ACCOUNT_GROUP.
  cookieRefresh: Object.freeze({
    enabled: bool('COOKIE_REFRESH_ENABLED', true),
    // How old an account's cookie may get before it is rolled forward.
    intervalHours: int('COOKIE_REFRESH_INTERVAL_HOURS', 24, { min: 1, max: 720 }),
    // Accounts per tick (one HTTP call each), so a big pool spreads over time.
    batch: int('COOKIE_REFRESH_BATCH', 20, { min: 1, max: 500 }),
    concurrency: int('COOKIE_REFRESH_CONCURRENCY', 3, { min: 1, max: 20 }),
    // A rotating wake proxy can need tens of seconds for one muse.ai call.
    timeoutMs: int('COOKIE_REFRESH_TIMEOUT_SEC', 60, { min: 5, max: 300 }) * 1000
  }),

  // Daily removal of accounts whose cookie Meta rejects (services/accountCleanup).
  accountCleanup: Object.freeze({
    enabled: bool('ACCOUNT_CLEANUP_ENABLED', false),
    intervalHours: int('ACCOUNT_CLEANUP_INTERVAL_HOURS', 24, { min: 1, max: 168 }),
    // Report mode: dead-cookie accounts are sent as "email|password" lines to the
    // relogin tool (POST {url}?gateway={source}, Bearer {key}) and deleted only once
    // it accepted them. Set the URL to turn it on; runs every intervalMinutes.
    report: Object.freeze({
      url: str('DEAD_ACCOUNT_REPORT_URL', ''),
      key: str('DEAD_ACCOUNT_REPORT_KEY', ''),
      source: str('DEAD_ACCOUNT_REPORT_SOURCE', ''),
      intervalMinutes: int('DEAD_ACCOUNT_REPORT_INTERVAL_MIN', 30, { min: 5, max: 1440 })
    })
  }),

  accountImport: Object.freeze({
    // Pause between two imported accounts, so a batch does not burst requests to Meta.
    intervalMs: int('ACCOUNT_IMPORT_INTERVAL_SEC', 20, { min: 0, max: 3600 }) * 1000,
    // Batch status (no cookies) is kept this long in Redis.
    retentionSec: int('ACCOUNT_IMPORT_RETENTION_HOURS', 168, { min: 1, max: 24 * 90 }) * 3600,
    maxPerBatch: int('ACCOUNT_IMPORT_MAX_PER_BATCH', 500, { min: 1, max: 10000 }),
    // One account may not hold the queue longer than this (dead proxies retry for minutes).
    itemTimeoutMs: int('ACCOUNT_IMPORT_ITEM_TIMEOUT_SEC', 240, { min: 30, max: 3600 }) * 1000
  }),

  logging: Object.freeze({
    level: str('LOG_LEVEL', nodeEnv === 'production' ? 'info' : 'debug'),
    // Upstream library logs (console.*) are noisy; mirror them at this level.
    upstreamLogLevel: str('UPSTREAM_LOG_LEVEL', 'debug')
  })
});

if (problems.length > 0) {
  const message = [
    'Invalid configuration. Please fix the following environment variables:',
    ...problems.map((p) => `  - ${p}`),
    'See .env.example for documentation of every variable.'
  ].join('\n');
  // Logger is not available yet: write directly to stderr and abort.
  process.stderr.write(`${message}\n`);
  process.exit(78); // EX_CONFIG
}

module.exports = config;
