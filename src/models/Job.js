'use strict';

const mongoose = require('mongoose');
const { generateId } = require('../utils/crypto');

const JOB_TYPES = ['image', 'video'];
const JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'canceled'];
const TERMINAL_STATUSES = ['succeeded', 'failed', 'canceled'];

/**
 * Durable generation job. MongoDB is the single source of truth for the queue,
 * which makes jobs survive restarts and allows multiple nodes to claim work
 * atomically (findOneAndUpdate on status = "queued").
 */
const JobSchema = new mongoose.Schema(
  {
    _id: { type: String, default: () => generateId('job') },
    type: { type: String, enum: JOB_TYPES, required: true },
    api_key_id: { type: String, required: true },
    status: { type: String, enum: JOB_STATUSES, default: 'queued' },
    prompt: { type: String, required: true, maxlength: 4000 },
    params: {
      model: { type: String, default: null },
      mode: { type: String, default: null },
      aspect_ratio: { type: String, default: null },
      duration: { type: Number, default: null },
      response_format: { type: String, default: 'url' },
      style: { type: String, default: null },
      negative_prompt: { type: String, default: null },
      reference_image_hints: { type: [mongoose.Schema.Types.Mixed], default: [] }
    },
    reference: {
      // Public image URLs are forwarded to Muse unchanged (no server download).
      image_urls: { type: [String], default: [] },
      image_file_id: { type: String, default: null },
      // All reference images in order. image_file_id mirrors the first one for older readers.
      image_file_ids: { type: [String], default: [] },
      video_file_id: { type: String, default: null },
      // All reference videos in order ([Reference Video n]); video_file_id mirrors the first one.
      video_file_ids: { type: [String], default: [] },
      // Reference audio clips in order ([Reference Audio n]).
      audio_file_ids: { type: [String], default: [] }
    },
    // Upstream accounts that already failed this job (skipped on retry).
    excluded_accounts: { type: [String], default: [] },
    account_id: { type: String, default: null },
    node_id: { type: String, default: null },
    execution_id: { type: String, default: null },
    attempts: { type: Number, default: 0 },
    max_attempts: { type: Number, default: 2 },
    // Re-queues caused by dropped upstream connections (do not consume attempts).
    transport_retries: { type: Number, default: 0 },
    progress: { type: Number, default: 0, min: 0, max: 100 },
    progress_text: { type: String, default: null },
    output: {
      file_id: { type: String, default: null },
      mime_type: { type: String, default: null },
      bytes: { type: Number, default: null },
      text: { type: String, default: null }
    },
    error: {
      code: { type: String, default: null },
      message: { type: String, default: null }
    },
    // Failure of the previous attempt when the job was retried (internal diagnostics).
    last_attempt_error: {
      code: { type: String, default: null },
      message: { type: String, default: null }
    },
    webhook: {
      url: { type: String, default: null },
      delivered: { type: Boolean, default: false },
      attempts: { type: Number, default: 0 },
      last_status: { type: Number, default: null },
      last_error: { type: String, default: null },
      event_id: { type: String, default: null },
      body: { type: String, default: null },
      next_attempt_at: { type: Date, default: null },
      lease_token: { type: String, default: null },
      lease_until: { type: Date, default: null },
      abandoned: { type: Boolean, default: false }
    },
    idempotency_key: { type: String, default: null },
    request_fingerprint: { type: String, default: null },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    // null means wait for capacity without a queue deadline.
    queue_deadline: { type: Date, default: null },
    heartbeat_at: { type: Date, default: null },
    started_at: { type: Date, default: null },
    completed_at: { type: Date, default: null }
  },
  { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }, versionKey: false }
);

// Dispatcher claim path: oldest queued job per type; also per-status/type counts.
JobSchema.index({ status: 1, type: 1, created_at: 1 });
// Last-hour finished counts in GET /admin/api/capacity (type + status + updated_at).
// Without it each count scanned every succeeded video job (~800k, 3-5 s), the
// endpoint took 8-14 s and the proxy worker's monitor (10 s timeout) fell back to
// one node's numbers and reported a false "account drop".
JobSchema.index({ type: 1, status: 1, updated_at: -1 });
// Admin listings (newest first, optionally by status or type) and 24h counts.
JobSchema.index({ created_at: -1 });
JobSchema.index({ status: 1, created_at: -1 });
JobSchema.index({ type: 1, created_at: -1 });
// Startup seed of 24h per-account usage (pool._loadRecentUses).
JobSchema.index({ started_at: 1 });
// Client listings (GET /v1/jobs, sorted created_at desc, _id desc as cursor
// tiebreak) & per-key concurrency counting (prefix api_key_id + status).
// Without the trailing sort keys Mongo sorted a whole key's history in memory:
// ~1.7s per page for a key with 77k succeeded jobs (inmu, 2026-11-24).
JobSchema.index({ api_key_id: 1, created_at: -1, _id: -1 });
JobSchema.index({ api_key_id: 1, status: 1, created_at: -1, _id: -1 });
JobSchema.index({ api_key_id: 1, type: 1, created_at: -1, _id: -1 });
// Orphan detection (stale heartbeats).
JobSchema.index({ status: 1, heartbeat_at: 1 });
// Webhook outbox: only jobs with an undelivered webhook are indexed, so the 2s
// drain loop reads a handful of entries instead of every terminal job.
JobSchema.index(
  { completed_at: 1 },
  {
    name: 'webhook_outbox',
    partialFilterExpression: { 'webhook.url': { $type: 'string' }, 'webhook.delivered': false, 'webhook.abandoned': false }
  }
);
// Idempotency: one job per (api key, idempotency key).
JobSchema.index(
  { api_key_id: 1, idempotency_key: 1 },
  { unique: true, partialFilterExpression: { idempotency_key: { $type: 'string' } } }
);

module.exports = {
  Job: mongoose.models.Job || mongoose.model('Job', JobSchema),
  JOB_TYPES,
  JOB_STATUSES,
  TERMINAL_STATUSES
};
