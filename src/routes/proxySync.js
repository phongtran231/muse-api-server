'use strict';

/**
 * Proxy Sync v1 router.
 * Mounted at /api/v1/proxy-sync in src/app.js.
 */

const express = require('express');
const defaultProxySyncService = require('../services/proxySync');
const { safeEqual } = require('../utils/crypto');

function sendSyncError(res, status, code, message) {
  return res.status(status).json({
    ok: false,
    error: {
      code,
      message
    }
  });
}

function extractToken(req) {
  const authHeader = req.get('authorization') || '';
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch) return bearerMatch[1].trim();
  const syncToken = req.get('x-sync-token') || '';
  return syncToken.trim();
}

function defaultVerifyToken(token) {
  const config = require('../config');
  const expected = config.security.proxySyncToken || config.security.adminApiKey;
  return Boolean(token && expected && safeEqual(token, expected));
}

function getDefaultLogger() {
  const { logger } = require('../logger');
  return logger.child({ component: 'proxy-sync-http' });
}

function createProxySyncRouter({ service, verifyToken, logger } = {}) {
  const syncService = service || defaultProxySyncService;
  const checkToken = typeof verifyToken === 'function' ? verifyToken : defaultVerifyToken;
  const getLog = () => logger || getDefaultLogger();

  const router = express.Router();

  router.use((req, res, next) => {
    const token = extractToken(req);
    if (!checkToken(token, req)) {
      return sendSyncError(res, 401, 'UNAUTHORIZED', 'Missing or invalid proxy sync token.');
    }
    return next();
  });

  router.get('/health', async (req, res) => {
    try {
      const payload = await syncService.getHealth();
      return res.status(200).json(payload);
    } catch (err) {
      getLog()?.error?.({ err: err?.message, requestId: req.id }, 'Proxy sync health failed');
      return sendSyncError(res, 500, 'INTERNAL_ERROR', err?.message || 'Failed to read proxy sync health.');
    }
  });

  router.get('/', async (req, res) => {
    try {
      const payload = await syncService.getStatus();
      return res.status(200).json(payload);
    } catch (err) {
      getLog()?.error?.({ err: err?.message, requestId: req.id }, 'Proxy sync status failed');
      return sendSyncError(res, 500, 'INTERNAL_ERROR', err?.message || 'Failed to read proxy sync status.');
    }
  });

  router.put('/', async (req, res) => {
    try {
      const result = await syncService.applySync(req.body, {
        syncIdHeader: req.get('x-sync-id'),
        check: req.query?.check === 'true'
      });
      if (!result.ok) {
        return sendSyncError(
          res,
          result.status || 400,
          result.code || 'INVALID_PAYLOAD',
          result.message || 'Invalid proxy sync payload.'
        );
      }
      return res.status(200).json(result);
    } catch (err) {
      getLog()?.error?.({ err: err?.message, requestId: req.id }, 'Proxy sync apply failed');
      return sendSyncError(res, 500, 'INTERNAL_ERROR', err?.message || 'Failed to apply proxy sync.');
    }
  });

  router.use((err, req, res, _next) => {
    if (err?.type === 'entity.parse.failed') {
      return sendSyncError(res, 400, 'INVALID_JSON', 'Request body is not valid JSON.');
    }
    if (err?.type === 'entity.too.large') {
      return sendSyncError(res, 413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds the allowed size limit.');
    }
    return sendSyncError(res, err?.status || 500, 'INTERNAL_ERROR', err?.message || 'Internal server error.');
  });

  return router;
}

const defaultRouter = createProxySyncRouter();
defaultRouter.createProxySyncRouter = createProxySyncRouter;

module.exports = defaultRouter;
