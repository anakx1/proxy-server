'use strict';

const REFRESH_MS = 2000;

function setValue(id, text, tone) {
  const node = document.getElementById(id);
  if (!node) return;
  node.textContent = text;
  node.className = tone ? `value ${tone}` : 'value';
}

async function refresh() {
  try {
    const response = await fetch('/api/status', { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const status = await response.json();

    setValue('control-status', 'online', 'ok');
    document.getElementById('control-version').textContent = `v${status.version} · phase ${status.phase}`;

    const proxy = status.proxy || {};
    if (proxy.connected && proxy.fresh) {
      setValue('proxy-status', 'online', 'ok');
      document.getElementById('proxy-pid').textContent = proxy.pid ? `pid ${proxy.pid}` : '';
    } else if (proxy.connected) {
      setValue('proxy-status', 'stale', 'warn');
      document.getElementById('proxy-pid').textContent = 'no recent snapshot';
    } else {
      setValue('proxy-status', 'offline', 'bad');
      document.getElementById('proxy-pid').textContent = 'not connected to control IPC';
    }

    setValue('proxy-connections', String(proxy.connections ?? 0));
    const protocols = proxy.byProtocol || {};
    const parts = Object.entries(protocols).map(([name, count]) => `${name}: ${count}`);
    document.getElementById('proxy-protocols').textContent = parts.length ? parts.join(' · ') : 'idle';

    setValue('db-status', status.db?.ok ? 'ready' : 'error', status.db?.ok ? 'ok' : 'bad');

    document.getElementById('last-updated').textContent = `updated ${new Date(status.time).toLocaleTimeString()}`;
  } catch (err) {
    setValue('control-status', 'unreachable', 'bad');
    document.getElementById('control-version').textContent = err.message;
  }
}

refresh();
setInterval(refresh, REFRESH_MS);
