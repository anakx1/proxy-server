'use strict';

const crypto = require('node:crypto');
const { promisify } = require('node:util');

const { ValidationError } = require('../shared/errors');

const scrypt = promisify(crypto.scrypt);

// Tuned for a phone: ~32 MB per hash, still expensive enough for a login-only
// path that is rate limited. The parameters are stored in the hash string so
// they can be raised later and rehashed on successful login.
const DEFAULT_PARAMS = Object.freeze({ N: 32768, r: 8, p: 1, keylen: 64, maxmem: 128 * 1024 * 1024 });

function parseStored(stored) {
  if (typeof stored !== 'string') return null;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;

  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = Buffer.from(parts[4], 'base64');
  const hash = Buffer.from(parts[5], 'base64');

  if (![N, r, p].every(Number.isInteger) || N < 2 || r < 1 || p < 1) return null;
  if (salt.length < 8 || hash.length < 16) return null;

  return { N, r, p, salt, hash };
}

async function hashPassword(password, params = DEFAULT_PARAMS) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(password, salt, params.keylen, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: params.maxmem,
  });
  return ['scrypt', params.N, params.r, params.p, salt.toString('base64'), derived.toString('base64')].join('$');
}

async function verifyPassword(password, stored) {
  const parsed = parseStored(stored);
  if (!parsed) return false;

  const derived = await scrypt(password, parsed.salt, parsed.hash.length, {
    N: parsed.N,
    r: parsed.r,
    p: parsed.p,
    maxmem: DEFAULT_PARAMS.maxmem,
  });

  if (derived.length !== parsed.hash.length) return false;
  return crypto.timingSafeEqual(derived, parsed.hash);
}

function needsRehash(stored, params = DEFAULT_PARAMS) {
  const parsed = parseStored(stored);
  if (!parsed) return true;
  return parsed.N !== params.N || parsed.r !== params.r || parsed.p !== params.p;
}

let dummyHashPromise;
/** Used to keep unknown-user logins roughly as expensive as real ones. */
function getDummyHash() {
  if (!dummyHashPromise) dummyHashPromise = hashPassword('dummy-password-not-used');
  return dummyHashPromise;
}

function assertPassword(password) {
  if (typeof password !== 'string') throw new ValidationError('password must be a string');
  if (password.length < 10) throw new ValidationError('password must be at least 10 characters');
  if (password.length > 200) throw new ValidationError('password must be at most 200 characters');
  return password;
}

module.exports = {
  DEFAULT_PARAMS,
  hashPassword,
  verifyPassword,
  needsRehash,
  getDummyHash,
  assertPassword,
  parseStored,
};
