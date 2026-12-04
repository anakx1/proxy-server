'use strict';

const crypto = require('node:crypto');

const { AUTH } = require('../shared/constants');
const { getMeta, setMeta } = require('../db/repositories/meta');

function getCsrfSecret(db) {
  let secret = getMeta(db, AUTH.CSRF_SECRET_KEY);
  if (!secret) {
    secret = crypto.randomBytes(32).toString('hex');
    setMeta(db, AUTH.CSRF_SECRET_KEY, secret);
  }
  return secret;
}

/**
 * Deterministic per-session CSRF token. It can be recomputed from the session
 * cookie, so nothing extra needs to be stored in the database.
 */
function csrfTokenFor(secret, sessionToken) {
  return crypto.createHmac('sha256', secret).update(String(sessionToken)).digest('base64url');
}

function verifyCsrf(secret, sessionToken, provided) {
  const expected = Buffer.from(csrfTokenFor(secret, sessionToken));
  const actual = Buffer.from(String(provided || ''));
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

module.exports = { getCsrfSecret, csrfTokenFor, verifyCsrf };
