'use strict';

/**
 * Background housekeeping:
 *  - Deletes expired files (metadata + bytes on disk) in small batches.
 *  - Removes stale temporary upload fragments.
 */

const fsp = require('fs/promises');
const path = require('path');
const config = require('../config');
const { logger } = require('../logger');
const { File } = require('../models');
const storage = require('./storage');

const log = logger.child({ component: 'maintenance' });

// Short cycle: at thousands of videos per hour the disk fills fast, so expired
// files and the disk guard run every 2 minutes.
const INTERVAL_MS = 2 * 60 * 1000;
const GB = 1024 ** 3;
const BATCH_SIZE = 500;
const TMP_MAX_AGE_MS = 60 * 60 * 1000;

let timer = null;
let running = false;

async function purgeExpiredFiles() {
  let total = 0;
  for (;;) {
    const batch = await File.find({ expires_at: { $lte: new Date() } }).select('+path').limit(BATCH_SIZE).lean();
    if (batch.length === 0) break;
    for (const doc of batch) {
      await storage.deleteFile(doc).catch((err) => log.warn({ file: doc._id, err: err.message }, 'Failed to delete expired file'));
    }
    total += batch.length;
    if (batch.length < BATCH_SIZE) break;
  }
  if (total) log.info({ files: total }, 'Purged expired files');
}

/** Free bytes on the storage disk, or null when unknown. */
async function freeBytes(dir = config.storage.dir) {
  try {
    const s = await fsp.statfs(dir);
    return s.bavail * s.bsize;
  } catch (err) {
    return null;
  }
}

/**
 * Disk guard: below STORAGE_MIN_FREE_GB free, delete the oldest media files
 * (even if not expired yet) until free space is back above min + headroom.
 */
async function enforceDiskGuard({ getFree = freeBytes } = {}) {
  const minFree = config.storage.minFreeGb * GB;
  if (!minFree) return 0;
  let free = await getFree();
  if (free === null || free >= minFree) return 0;
  const target = minFree + config.storage.freeHeadroomGb * GB;
  let removed = 0;
  let freedEstimate = 0;
  log.warn({ freeGb: +(free / GB).toFixed(1), minFreeGb: config.storage.minFreeGb }, 'Storage disk almost full; removing the oldest media files early');
  while (free !== null && free + freedEstimate < target) {
    const batch = await File.find({}).sort({ created_at: 1 }).select('+path').limit(BATCH_SIZE).lean();
    if (!batch.length) break;
    for (const doc of batch) {
      await storage.deleteFile(doc).catch((err) => log.warn({ file: doc._id, err: err.message }, 'Failed to delete file'));
      freedEstimate += doc.bytes || 0;
      removed += 1;
      if (free + freedEstimate >= target) break;
    }
    free = await getFree();
    freedEstimate = 0;
  }
  log.warn({ removed, freeGb: free === null ? null : +(free / GB).toFixed(1) }, 'Disk guard removed old media files');
  return removed;
}

async function purgeTempFiles() {
  const dir = path.join(config.storage.dir, 'tmp');
  const entries = await fsp.readdir(dir).catch(() => []);
  const cutoff = Date.now() - TMP_MAX_AGE_MS;
  for (const name of entries) {
    const full = path.join(dir, name);
    const stat = await fsp.stat(full).catch(() => null);
    if (stat && stat.mtimeMs < cutoff) await fsp.unlink(full).catch(() => {});
  }
}

async function runMaintenance() {
  if (running) return;
  running = true;
  try {
    await purgeExpiredFiles();
    await purgeTempFiles();
    await enforceDiskGuard();
  } catch (err) {
    log.warn({ err: err.message }, 'Maintenance cycle failed');
  } finally {
    running = false;
  }
}

function startMaintenance() {
  if (timer) return;
  const first = setTimeout(runMaintenance, 15000);
  first.unref?.();
  timer = setInterval(runMaintenance, INTERVAL_MS);
  timer.unref?.();
}

function stopMaintenance() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { startMaintenance, stopMaintenance, runMaintenance, enforceDiskGuard, freeBytes };
