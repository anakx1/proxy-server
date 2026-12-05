'use strict';

/**
 * Backward-compatible entrypoint: `node server.js` behaves like the original
 * single-file proxy (PORT / HOST / PROXY_AUTH still work). The implementation
 * now lives in src/proxy/http-legacy.js and shares config/logging with the
 * platform.
 */

const { loadConfig } = require('./src/config/loader');
const { createLogger } = require('./src/logging/logger');
const { ConnectionRegistry } = require('./src/proxy/registry');
const { createHttpProxyServer } = require('./src/proxy/http-legacy');

async function main() {
  const config = loadConfig();
  const logger = createLogger(config);
  const registry = new ConnectionRegistry();
  const proxy = createHttpProxyServer({ config, logger, registry });

  const address = await proxy.start();
  logger.info(
    { host: address.address, port: address.port, auth: Boolean(config.proxy.http.legacyAuth) },
    'proxy listening (legacy entrypoint)'
  );
  if (config.proxy.socks5.enabled) {
    logger.warn(
      'SOCKS5 is only started by the platform proxyd; the legacy server.js entrypoint serves HTTP only'
    );
  }

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'stopping proxy');
    await proxy.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(`fatal: ${err.message}`);
  process.exit(1);
});
