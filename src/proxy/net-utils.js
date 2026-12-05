'use strict';

const net = require('node:net');

/**
 * DNS pinning helpers. A policy check resolves a hostname once; these helpers
 * make the actual connection use only the validated addresses.
 */

function createPinnedLookup(addresses) {
  const list = (addresses || []).map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));
  let index = 0;

  return (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }

    if (!list.length) {
      process.nextTick(callback, new Error('no validated destination addresses'));
      return;
    }

    if (options && typeof options === 'object' && options.all) {
      process.nextTick(callback, null, list.map((entry) => ({ ...entry })));
      return;
    }

    const pick = list[index % list.length];
    index += 1;
    process.nextTick(callback, null, pick.address, pick.family);
  };
}

/**
 * Try validated addresses in order. This avoids re-resolving a hostname after
 * the policy check while still tolerating one unreachable family/address.
 */
function connectToAddresses({ addresses, port, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!Array.isArray(addresses) || addresses.length === 0) {
      reject(new Error('no validated destination addresses'));
      return;
    }

    let index = 0;
    let current = null;
    let settled = false;
    let lastError = null;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (current) current.destroy();
      reject(new Error('destination connection timed out'));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const finish = (err, socket) => {
      if (settled) {
        if (socket) socket.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(socket);
    };

    const attempt = () => {
      if (settled) return;
      if (index >= addresses.length) {
        finish(lastError || new Error('destination connection failed'));
        return;
      }

      const entry = addresses[index];
      index += 1;

      let socket;
      try {
        socket = net.connect({ host: entry.address, port, family: entry.family });
      } catch (err) {
        lastError = err;
        attempt();
        return;
      }

      current = socket;
      const onError = (err) => {
        lastError = err;
        socket.removeListener('connect', onConnect);
        socket.removeListener('error', onError);
        socket.destroy();
        current = null;
        attempt();
      };
      const onConnect = () => {
        socket.removeListener('error', onError);
        current = null;
        finish(null, socket);
      };

      socket.once('connect', onConnect);
      socket.once('error', onError);
    };

    attempt();
  });
}

module.exports = { createPinnedLookup, connectToAddresses };
