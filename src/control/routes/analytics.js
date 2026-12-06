'use strict';

const express = require('express');

const { ValidationError } = require('../../shared/errors');
const { getAnalytics } = require('../../db/repositories/traffic');

const RANGES = Object.freeze({
  '1h': { ms: 60 * 60 * 1000, bucketMs: 5 * 60 * 1000 },
  '24h': { ms: 24 * 60 * 60 * 1000, bucketMs: 60 * 60 * 1000 },
  '7d': { ms: 7 * 24 * 60 * 60 * 1000, bucketMs: 6 * 60 * 60 * 1000 },
  '30d': { ms: 30 * 24 * 60 * 60 * 1000, bucketMs: 24 * 60 * 60 * 1000 },
});

function parseRange(value) {
  const name = String(value || '24h');
  if (!RANGES[name]) {
    throw new ValidationError(`range must be one of: ${Object.keys(RANGES).join(', ')}`);
  }
  return { name, ...RANGES[name] };
}

function createAnalyticsRouter({ db, config }) {
  const router = express.Router();

  router.get('/analytics', (req, res) => {
    const range = parseRange(req.query.range);
    const now = Date.now();
    const data = getAnalytics(db, {
      from: now - range.ms,
      to: now,
      bucketMs: range.bucketMs,
    });

    res.json({
      range: range.name,
      generatedAt: now,
      sampleIntervalMs: config.history.sampleIntervalMs,
      retentionDays: config.history.retentionDays,
      ...data,
    });
  });

  return router;
}

module.exports = { createAnalyticsRouter, parseRange, RANGES };
