'use strict';

let csrfToken = null;
let users = [];

async function api(path, { method = 'GET', body } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (csrfToken && method !== 'GET') headers['x-csrf-token'] = csrfToken;

  const response = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (response.status === 401) {
    window.location.href = '/login';
    throw new Error('session expired');
  }

  const data = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.message || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function setText(id, text, tone) {
  const node = document.getElementById(id);
  if (!node) return;
  node.textContent = text;
  if (tone !== undefined) node.className = tone ? `value ${tone}` : 'value';
}

function formatBytes(value) {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1024) return `${Math.round(bytes)} B`;

  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = bytes / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size.toFixed(size >= 100 ? 0 : 1)} ${units[index]}`;
}

function formatRate(value) {
  return `${formatBytes(value)}/s`;
}

function formatAge(ms) {
  const seconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;

  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function renderConnections(entries, monitor = {}) {
  const body = document.getElementById('connections-body');
  body.textContent = '';

  if (!entries.length) {
    const row = document.createElement('tr');
    const td = cell(row, monitor.connected ? 'No active connections.' : 'proxyd is not connected.', 'hint');
    td.colSpan = 7;
    body.appendChild(row);
  } else {
    for (const entry of entries) {
      const row = document.createElement('tr');
      cell(row, entry.protocol, 'mono');
      cell(row, entry.user || '—', 'mono');
      cell(row, entry.clientIp || '—', 'mono');
      cell(
        row,
        entry.destHost ? `${entry.destHost}:${entry.destPort ?? ''}` : '—',
        'mono'
      );
      cell(row, formatAge(entry.durationMs), 'hint');
      cell(row, formatBytes(entry.bytesUp), 'mono');
      cell(row, formatBytes(entry.bytesDown), 'mono');
      body.appendChild(row);
    }
  }

  const totals = monitor.totals || {};
  document.getElementById('monitor-summary').textContent = monitor.connected
    ? `${monitor.connections ?? 0} active · peak ${monitor.peakConnections ?? 0} · ` +
      `${formatBytes(totals.bytesDown)} down / ${formatBytes(totals.bytesUp)} up since start`
    : 'proxyd is not connected';
}

async function refreshMonitor() {
  try {
    const monitor = await api('/api/monitor');
    const bandwidth = monitor.bandwidth || {};
    const totals = monitor.totals || {};

    if (!monitor.connected) {
      setText('bandwidth-rate', 'offline', 'bad');
      document.getElementById('bandwidth-total').textContent = 'proxyd not connected';
    } else if (!monitor.fresh) {
      setText('bandwidth-rate', 'stale', 'warn');
      document.getElementById('bandwidth-total').textContent = 'waiting for a fresh snapshot';
    } else {
      setText(
        'bandwidth-rate',
        `${formatRate(bandwidth.downBps)} ↓ · ${formatRate(bandwidth.upBps)} ↑`,
        'ok'
      );
      document.getElementById('bandwidth-total').textContent =
        `${formatBytes(totals.bytesDown)} down · ${formatBytes(totals.bytesUp)} up`;
    }

    renderConnections(monitor.entries || [], monitor);
  } catch (err) {
    if (err.status !== 401) {
      setText('bandwidth-rate', 'error', 'bad');
      document.getElementById('bandwidth-total').textContent = 'monitor unavailable';
      document.getElementById('monitor-summary').textContent = 'monitor unavailable';
    }
  }
}

async function refreshStatus() {
  try {
    const status = await api('/api/status');
    setText('control-status', 'online', 'ok');
    document.getElementById('control-version').textContent = `v${status.version} · phase ${status.phase}`;

    const proxy = status.proxy || {};
    const services = proxy.services || {};
    const httpService = services.http || {};
    const socksService = services.socks5 || {};
    const httpHint = httpService.enabled ? `http :${httpService.port}` : 'http off';

    if (proxy.connected && proxy.fresh) {
      setText('proxy-status', 'online', 'ok');
      document.getElementById('proxy-pid').textContent =
        `${proxy.pid ? `pid ${proxy.pid} · ` : ''}${httpHint}`;
    } else if (proxy.connected) {
      setText('proxy-status', 'stale', 'warn');
      document.getElementById('proxy-pid').textContent = 'no recent snapshot';
    } else {
      setText('proxy-status', 'offline', 'bad');
      document.getElementById('proxy-pid').textContent = 'not connected to control IPC';
    }

    if (!proxy.connected) {
      setText('socks5-status', 'offline', 'bad');
      document.getElementById('socks5-detail').textContent = 'proxyd not connected';
    } else if (socksService.enabled) {
      setText('socks5-status', 'listening', 'ok');
      document.getElementById('socks5-detail').textContent =
        `${socksService.host}:${socksService.port} · username/password`;
    } else {
      setText('socks5-status', 'disabled', '');
      document.getElementById('socks5-detail').textContent = 'SOCKS5_ENABLED=false';
    }

    setText('proxy-connections', String(proxy.connections ?? 0));
    const protocols = proxy.byProtocol || {};
    const parts = Object.entries(protocols).map(([name, count]) => `${name}: ${count}`);
    document.getElementById('proxy-protocols').textContent = parts.length ? parts.join(' · ') : 'idle';

    const limits = proxy.limits || {};
    const rejections = limits.rejections || {};
    const rejected = Object.values(rejections).reduce((total, value) => total + Number(value || 0), 0);
    setText('policy-rejections', String(rejected));
    document.getElementById('policy-bans').textContent =
      `${limits.banned ?? 0} banned · ${limits.active ?? 0} active`;

    setText('user-count', String(status.auth?.users ?? 0));
    document.getElementById('db-status').textContent = status.db?.ok ? 'database ready' : 'database error';
    document.getElementById('last-updated').textContent = `updated ${new Date(status.time).toLocaleTimeString()}`;
  } catch (err) {
    if (err.status !== 401) setText('proxy-status', 'error', 'bad');
  }
}

function cell(row, text, className) {
  const td = document.createElement('td');
  td.textContent = text;
  if (className) td.className = className;
  row.appendChild(td);
  return td;
}

function actionButton(label, action, id, extraClass = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `btn btn-small ${extraClass}`.trim();
  button.textContent = label;
  button.dataset.action = action;
  button.dataset.id = String(id);
  return button;
}

function renderUsers(list) {
  const body = document.getElementById('users-body');
  body.textContent = '';

  if (!list.length) {
    const row = document.createElement('tr');
    const td = cell(row, 'No proxy users yet. Create one above.', 'hint');
    td.colSpan = 5;
    body.appendChild(row);
    return;
  }

  for (const user of list) {
    const row = document.createElement('tr');

    cell(row, user.username, 'mono');

    const statusCell = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = `badge ${user.enabled ? 'badge-ok' : 'badge-off'}`;
    badge.textContent = user.enabled ? 'enabled' : 'disabled';
    statusCell.appendChild(badge);
    row.appendChild(statusCell);

    cell(row, user.note || '—', 'hint');
    cell(row, new Date(user.createdAt).toLocaleDateString(), 'hint');

    const actions = document.createElement('td');
    actions.className = 'row-actions';
    actions.appendChild(actionButton('Rotate', 'rotate', user.id));
    actions.appendChild(actionButton(user.enabled ? 'Disable' : 'Enable', 'toggle', user.id));
    actions.appendChild(actionButton('Delete', 'delete', user.id, 'btn-danger'));
    row.appendChild(actions);

    body.appendChild(row);
  }
}

async function loadUsers() {
  const data = await api('/api/users');
  users = data.users || [];
  renderUsers(users);
}

async function loadAudit() {
  const data = await api('/api/audit?limit=25');
  const list = document.getElementById('audit-list');
  list.textContent = '';

  if (!data.entries?.length) {
    const item = document.createElement('li');
    item.className = 'hint';
    item.textContent = 'No events yet.';
    list.appendChild(item);
    return;
  }

  for (const entry of data.entries) {
    const item = document.createElement('li');
    const time = document.createElement('time');
    time.textContent = new Date(entry.ts).toLocaleString();
    const action = document.createElement('span');
    action.className = 'mono';
    action.textContent = entry.action;
    const target = document.createElement('span');
    target.className = 'hint';
    target.textContent = entry.target ? `· ${entry.target}` : '';
    item.append(time, action, target);
    list.appendChild(item);
  }
}

function showToken(token) {
  document.getElementById('token-value').textContent = token;
  document.getElementById('token-panel').hidden = false;
}

async function onCreateUser(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const errorBox = document.getElementById('create-error');
  errorBox.hidden = true;

  const data = new FormData(form);
  try {
    const result = await api('/api/users', {
      method: 'POST',
      body: { username: data.get('username'), note: data.get('note') },
    });
    form.reset();
    showToken(result.token);
    await loadUsers();
    await refreshStatus();
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.hidden = false;
  }
}

async function onUserAction(event) {
  const button = event.target.closest('button[data-action]');
  if (!button) return;

  const id = Number(button.dataset.id);
  const user = users.find((entry) => entry.id === id);
  if (!user) return;

  try {
    if (button.dataset.action === 'rotate') {
      if (!window.confirm(`Rotate the token for "${user.username}"? The old token stops working immediately.`)) return;
      const result = await api(`/api/users/${id}/rotate-token`, { method: 'POST' });
      showToken(result.token);
    } else if (button.dataset.action === 'toggle') {
      await api(`/api/users/${id}`, { method: 'PATCH', body: { enabled: !user.enabled } });
    } else if (button.dataset.action === 'delete') {
      if (!window.confirm(`Delete "${user.username}"? This cannot be undone.`)) return;
      await api(`/api/users/${id}`, { method: 'DELETE' });
    }
    await loadUsers();
    await loadAudit();
    await refreshStatus();
  } catch (err) {
    window.alert(err.message);
  }
}

async function logout() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } finally {
    window.location.href = '/login';
  }
}

async function init() {
  try {
    const session = await api('/api/auth/session');
    csrfToken = session.csrfToken;
    document.getElementById('admin-name').textContent = session.user.username;
  } catch {
    return;
  }

  document.getElementById('create-user-form').addEventListener('submit', onCreateUser);
  document.getElementById('users-body').addEventListener('click', onUserAction);
  document.getElementById('logout').addEventListener('click', logout);
  document.getElementById('refresh-users').addEventListener('click', () => loadUsers().catch((e) => window.alert(e.message)));
  document.getElementById('refresh-audit').addEventListener('click', () => loadAudit().catch((e) => window.alert(e.message)));

  document.getElementById('close-token').addEventListener('click', () => {
    document.getElementById('token-panel').hidden = true;
  });
  document.getElementById('copy-token').addEventListener('click', async () => {
    const token = document.getElementById('token-value').textContent;
    try {
      await navigator.clipboard.writeText(token);
      document.getElementById('copy-token').textContent = 'Copied';
    } catch {
      window.prompt('Copy the token:', token);
    }
  });

  await Promise.allSettled([refreshStatus(), refreshMonitor(), loadUsers(), loadAudit()]);
  setInterval(() => {
    refreshStatus();
    refreshMonitor();
  }, 3000);
}

init();
