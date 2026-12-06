'use strict';

const { AUTH, isLoopbackAddress, isLoopbackHost } = require('../shared/constants');
const { findSession, touchSession } = require('../auth/sessions');
const { csrfTokenFor, verifyCsrf } = require('../auth/csrf');
const { AuthError, ForbiddenError } = require('../shared/errors');
const { cidrContains, isIpLiteral, normalizeIp } = require('../shared/ip');

function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;

  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const raw = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(raw);
    } catch {
      cookies[key] = raw;
    }
  }
  return cookies;
}

function sessionTokenFrom(req) {
  return parseCookies(req.headers.cookie)[AUTH.SESSION_COOKIE] || null;
}

function clientIp(req) {
  return req.ip || req.socket?.remoteAddress || null;
}

function isAllowedRemoteControlAddress(address, allowedCidrs = []) {
  const ip = normalizeIp(address);
  if (!ip || !isIpLiteral(ip)) return false;
  if (isLoopbackAddress(ip)) return true;
  if (!allowedCidrs.length) return true;
  return allowedCidrs.some((cidr) => cidrContains(cidr, ip));
}

/**
 * Restrict remote dashboard clients to an optional CIDR allowlist. Loopback is
 * always allowed; the guard is a no-op when the control plane is loopback-bound.
 */
function remoteControlGuard(config) {
  if (isLoopbackHost(config.control.bindHost)) return (req, res, next) => next();

  const allowedCidrs = config.security.remoteControlAllowedCidrs || [];
  return (req, res, next) => {
    if (isAllowedRemoteControlAddress(clientIp(req), allowedCidrs)) {
      next();
      return;
    }
    next(new ForbiddenError('remote dashboard access denied'));
  };
}

function requireAdmin(db, { csrfSecret }) {
  return (req, res, next) => {
    const token = sessionTokenFrom(req);
    const session = findSession(db, token);

    if (!session) {
      next(new AuthError());
      return;
    }

    req.session = session;
    req.sessionToken = token;
    req.admin = { id: session.admin_id, username: session.username };
    req.csrfToken = csrfTokenFor(csrfSecret, token);
    touchSession(db, session);
    next();
  };
}

function requireCsrf(req, res, next) {
  const provided = req.get('x-csrf-token') || '';
  if (!verifyCsrf(req.app.locals.csrfSecret, req.sessionToken, provided)) {
    next(new ForbiddenError('invalid CSRF token'));
    return;
  }
  next();
}

/** Reject cross-site state-changing requests when a browser sends Origin. */
function sameOrigin(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    next();
    return;
  }

  const origin = req.headers.origin;
  if (!origin) {
    next();
    return;
  }

  try {
    const parsed = new URL(origin);
    if (parsed.host !== req.headers.host) {
      next(new ForbiddenError('cross-origin request rejected'));
      return;
    }
  } catch {
    next(new ForbiddenError('invalid Origin header'));
    return;
  }
  next();
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

module.exports = {
  parseCookies,
  sessionTokenFrom,
  clientIp,
  isAllowedRemoteControlAddress,
  remoteControlGuard,
  requireAdmin,
  requireCsrf,
  sameOrigin,
  asyncHandler,
};
