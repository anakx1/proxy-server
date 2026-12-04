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

module.exports = { AppError, ConfigError, DbError, ProxyError, IpcError };
