'use strict';

const { pruneTrafficSamples } = require('../db/repositories/traffic');
const { pruneAudit } = require('../db/repositories/audit');

const DAY_MS = 24 * 60 * 60 * 1000;

function pruneHistoricalData(
  db,
  { trafficRetentionDays = 30, auditRetentionDays = 90, now = Date.now() } = {}
) {
  const trafficCutoff = now - Math.max(1, Number(trafficRetentionDays) || 30) * DAY_MS;
  const auditCutoff = now - Math.max(1, Number(auditRetentionDays) || 90) * DAY_MS;

  return {
    trafficSamplesDeleted: pruneTrafficSamples(db, trafficCutoff),
    auditEntriesDeleted: pruneAudit(db, auditCutoff),
    trafficCutoff,
    auditCutoff,
  };
}

module.exports = { pruneHistoricalData, DAY_MS };
