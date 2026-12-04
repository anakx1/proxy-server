'use strict';

/**
 * Small typed error hierarchy. `code` is stable for logs and API responses;
 * `statusCode` is only used by the control plane.
 */
class AppError extends Error {
  constructor(message, { code = 'E_APP', statusCode = 500, details, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }

  toJSON() {
    return { name: this.name, code: this.code, message: this.message, details: this.details };
  }
}

class ConfigError extends AppError {
  constructor(message, options = {}) {
    super(message, { code: 'E_CONFIG', statusCode: 500, ...options });
  }
}

class DbError extends AppError {
  constructor(message, options = {}) {
    super(message, { code: 'E_DB', statusCode: 500, ...options });
  }
}

class ProxyError extends AppError {
  constructor(message, options = {}) {
    super(message, { code: 'E_PROXY', statusCode: 502, ...options });
  }
}

class IpcError extends AppError {
  constructor(message, options = {}) {
    super(message, { code: 'E_IPC', statusCode: 503, ...options });
  }
}

class ValidationError extends AppError {
  constructor(message, options = {}) {
    super(message, { code: 'E_VALIDATION', statusCode: 400, ...options });
  }
}

class AuthError extends AppError {
  constructor(message = 'authentication required', options = {}) {
    super(message, { code: 'E_AUTH', statusCode: 401, ...options });
  }
}

class ForbiddenError extends AppError {
  constructor(message = 'forbidden', options = {}) {
    super(message, { code: 'E_FORBIDDEN', statusCode: 403, ...options });
  }
}

class ConflictError extends AppError {
  constructor(message, options = {}) {
    super(message, { code: 'E_CONFLICT', statusCode: 409, ...options });
  }
}

class NotFoundError extends AppError {
  constructor(message = 'not found', options = {}) {
    super(message, { code: 'E_NOT_FOUND', statusCode: 404, ...options });
  }
}

class RateLimitError extends AppError {
  constructor(message = 'too many attempts', { retryAfterMs = 0, ...options } = {}) {
    super(message, { code: 'E_RATE_LIMIT', statusCode: 429, details: { retryAfterMs }, ...options });
  }
}

module.exports = {
  AppError,
  ConfigError,
  DbError,
  ProxyError,
  IpcError,
  ValidationError,
  AuthError,
  ForbiddenError,
  ConflictError,
  NotFoundError,
  RateLimitError,
};
