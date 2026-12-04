'use strict';

const crypto = require('node:crypto');

const PROXY_TOKEN_PREFIX = 'ppp_';

/** Human-readable, high-entropy access token. Shown exactly once. */
function generateProxyToken() {
  return `${PROXY_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

/** Session tokens are never shown to the user; they live in an HttpOnly cookie. */
function generateSessionToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function timingSafeEqualHex(a, b) {
  const left = Buffer.from(String(a), 'hex');
  const right = Buffer.from(String(b), 'hex');
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

function isProxyToken(value) {
  return typeof value === 'string' && value.startsWith(PROXY_TOKEN_PREFIX) && value.length >= 40;
}

module.exports = {
  PROXY_TOKEN_PREFIX,
  generateProxyToken,
  generateSessionToken,
  hashToken,
  timingSafeEqualHex,
  isProxyToken,
};
