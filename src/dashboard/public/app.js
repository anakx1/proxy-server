'use strict';

const REFRESH_MS = 3000;

const VIEWS = {
  overview: {
    eyebrow: 'Phase 9 · Operations console',
    title: 'Overview',
    subtitle: 'A live view of the control plane, proxy engines and traffic.',
  },
  traffic: {
    eyebrow: 'Phase 9 · Live traffic',
    title: 'Traffic',
    subtitle: 'Bandwidth history and the connections currently moving through the proxy.',
  },
  analytics: {
    eyebrow: 'Phase 9 · Durable analytics',
    title: 'Analytics',
    subtitle: 'Persisted traffic totals, time-bucketed history and per-user breakdowns.',
  },
  users: {
    eyebrow: 'Phase 9 · Access control',
    title: 'Proxy users',
    subtitle: 'Issue, rotate and revoke per-device proxy tokens.',
  },
  activity: {
    eyebrow: 'Phase 9 · Audit trail',
    title: 'Activity',
    subtitle: 'Administrative and security-relevant events recorded by the control plane.',
  },
  backups: {
    eyebrow: 'Phase 9 · Recovery',
    title: 'Backups',
    subtitle: 'Create and download consistent SQLite backups without stopping the proxy.',
  },
};

const state = {
  csrfToken: null,
  status: null,
  monitor: null,
  users: [],
  audit: [],
  analytics: null,
  analyticsRange: '24h',
  backups: null,
  backupError: null,
  noteUser: null,
  view: 'overview',
  trafficFilter: '',
  userFilter: '',
  auditFilter: '',
};

async function api(path, { method = 'GET', body } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (state.csrfToken && method !== 'GET') headers['x-csrf-token'] = state.csrfToken;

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

function qs(id) {
  return document.getElementById(id);
}

function setText(id, text) {
  const node = qs(id);
  if (node) node.textContent = text;
}

function setValue(id, text, tone = '') {
  const node = qs(id);
  if (!node) return;
  node.textContent = text;
  node.className = tone ? `value ${tone}` : 'value';
}

function setMetric(id, text, tone = '') {
  const node = qs(id);
  if (!node) return;
  node.textContent = text;
  node.className = tone ? `metric-value ${tone}` : 'metric-value';
}

function setBadge(id, text, tone = '') {
  const node = qs(id);
  if (!node) return;
  node.textContent = text;
  node.className = tone ? `badge badge-${tone}` : 'badge';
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

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return `${total}s`;

  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${total % 60}s`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;

  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

function formatAge(ms) {
  return formatDuration((Number(ms) || 0) / 1000);
}

function formatDateTime(ms) {
  return new Date(Number(ms) || 0).toLocaleString();
}

function formatDate(ms) {
  return new Date(Number(ms) || 0).toLocaleDateString();
}

function formatDetail(detail) {
  if (detail === null || detail === undefined) return '—';
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
  return text.length > 90 ? `${text.slice(0, 87)}…` : text;
}

function viewFromHash() {
  const name = window.location.hash.replace(/^#/, '');
  return Object.prototype.hasOwnProperty.call(VIEWS, name) ? name : 'overview';
}

function setView(name) {
  const next = Object.prototype.hasOwnProperty.call(VIEWS, name) ? name : 'overview';
  const meta = VIEWS[next];
  state.view = next;

  for (const view of document.querySelectorAll('[data-view]')) {
    view.hidden = view.dataset.view !== next;
  }

  for (const link of document.querySelectorAll('[data-view-link]')) {
    const active = link.dataset.viewLink === next;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }

  setText('page-eyebrow', meta.eyebrow);
  setText('page-title', meta.title);
  setText('page-subtitle', meta.subtitle);

  if (next === 'analytics') loadAnalytics().catch((err) => toast(err.message, 'bad'));
  if (next === 'backups') loadBackups().catch((err) => toast(err.message, 'bad'));
}

function updateLiveState() {
  const { status, monitor } = state;
  let tone = 'bad';
  let label = 'control offline';

  if (status && !monitor) {
    tone = 'warn';
    label = 'waiting for proxyd';
  } else if (status && monitor && !monitor.connected) {
    tone = 'bad';
    label = 'proxy offline';
  } else if (status && monitor && !monitor.fresh) {
    tone = 'warn';
    label = 'stale snapshot';
  } else if (status && monitor) {
    tone = 'ok';
    label = 'live';
  }

  const pill = qs('live-pill');
  if (pill) pill.className = `live-pill ${tone}`;
  setText('live-label', label);

  const side = qs('side-live');
  if (side) side.className = `live-line ${tone}`;
  setText('side-live-text', label);
}

async function refreshStatus() {
  try {
    const status = await api('/api/status');
    state.status = status;
    renderStatus();
    renderEndpoints();
    renderMetrics();
    updateLiveState();
  } catch (err) {
    if (err.status === 401) return;
    state.status = null;
    setValue('control-status', 'error', 'bad');
    setText('control-version', 'control plane unreachable');
    setValue('proxy-status', 'unknown', 'bad');
    setText('proxy-pid', 'status unavailable');
    setValue('socks5-status', 'unknown', 'bad');
    setText('socks5-detail', 'status unavailable');
    setValue('db-status', 'unknown', 'bad');
    setText('db-detail', 'status unavailable');
    setText('side-security', 'transport unknown');
    updateLiveState();
  }
}

function renderStatus() {
  const status = state.status;
  if (!status) return;

  setValue('control-status', 'online', 'ok');
  setText(
    'control-version',
    `v${status.version} · phase ${status.phase} · up ${formatDuration(status.uptimeSec)}`
  );
  setText('side-version', `v${status.version} · phase ${status.phase}`);

  const proxy = status.proxy || {};
  const services = proxy.services || {};
  const httpService = services.http || {};
  const socksService = services.socks5 || {};
  const httpHint = httpService.enabled
    ? `HTTP ${httpService.host}:${httpService.port}`
    : 'HTTP engine disabled';

  if (proxy.connected && proxy.fresh) {
    setValue('proxy-status', 'online', 'ok');
    setText('proxy-pid', `${proxy.pid ? `pid ${proxy.pid} · ` : ''}${httpHint}`);
  } else if (proxy.connected) {
    setValue('proxy-status', 'stale', 'warn');
    setText('proxy-pid', 'waiting for a fresh snapshot');
  } else {
    setValue('proxy-status', 'offline', 'bad');
    setText('proxy-pid', 'not connected to control IPC');
  }

  if (!proxy.connected) {
    setValue('socks5-status', 'offline', 'bad');
    setText('socks5-detail', 'proxyd not connected');
  } else if (socksService.enabled) {
    setValue('socks5-status', 'listening', 'ok');
    setText('socks5-detail', `${socksService.host}:${socksService.port} · username/password`);
  } else {
    setValue('socks5-status', 'disabled', '');
    setText('socks5-detail', 'SOCKS5_ENABLED=false');
  }

  if (status.db?.ok) {
    setValue('db-status', 'ready', 'ok');
    setText('db-detail', `SQLite · ${status.auth?.users ?? 0} enabled users`);
  } else {
    setValue('db-status', 'error', 'bad');
    setText('db-detail', 'database check failed');
  }

  setText('last-updated', `updated ${new Date(status.time).toLocaleTimeString()}`);
}

function renderEndpoints() {
  const services = state.status?.proxy?.services || {};
  renderEndpoint('http', services.http, 'http://');
  renderEndpoint('socks5', services.socks5, 'socks5h://');

  const control = qs('endpoint-control');
  if (control) control.textContent = window.location.origin;

  const security = state.status?.security || {};
  const tls = Boolean(security.tls?.enabled);
  const remote = Boolean(security.tls?.remote);
  const secureRequest = Boolean(security.client?.secure);
  setBadge('endpoint-control-state', tls ? 'TLS' : 'HTTP', tls ? 'ok' : 'warn');
  setText(
    'endpoint-summary',
    `${remote ? 'remote' : 'loopback'} · ${secureRequest ? 'encrypted' : 'unencrypted'} · per-user tokens`
  );
  setText(
    'side-security',
    `${remote ? 'remote' : 'loopback'} · ${tls ? 'TLS' : 'HTTP'} · sessions expire after 12h`
  );
}

function renderEndpoint(key, service, scheme) {
  const code = qs(`endpoint-${key}`);
  const badge = qs(`endpoint-${key}-state`);
  const copy = document.querySelector(`button[data-copy-target="endpoint-${key}"]`);
  if (!code || !badge) return;

  if (!service || !service.enabled) {
    code.textContent = 'disabled';
    setBadge(`endpoint-${key}-state`, 'off', 'off');
    if (copy) copy.disabled = true;
    return;
  }

  const host = service.host || '127.0.0.1';
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  code.textContent = `${scheme}${formattedHost}:${service.port}`;
  setBadge(`endpoint-${key}-state`, 'listening', 'ok');
  if (copy) copy.disabled = false;
}

function renderMetrics() {
  const monitor = state.monitor;
  const status = state.status;
  const proxy = status?.proxy || {};
  const totals = monitor?.totals || proxy.totals || {};
  const bandwidth = monitor?.bandwidth || proxy.bandwidth || {};
  const connected = monitor?.connected ?? proxy.connected ?? false;
  const fresh = monitor?.fresh ?? proxy.fresh ?? false;
  const connections = monitor?.connections ?? proxy.connections ?? 0;
  const peak = monitor?.peakConnections ?? proxy.peakConnections ?? 0;
  const totalSeen = monitor?.totalSeen ?? proxy.totalSeen ?? 0;
  const bytesDown = Number(totals.bytesDown) || 0;
  const bytesUp = Number(totals.bytesUp) || 0;

  setText('metric-connections', String(connections));
  setText(
    'metric-connections-hint',
    connected ? `peak ${peak} · ${totalSeen} seen` : 'waiting for proxyd'
  );

  if (!connected) {
    setMetric('bandwidth-rate', 'offline', 'bad');
    setText('bandwidth-total', 'proxyd not connected');
    setMetric('traffic-down', '–', '');
    setMetric('traffic-up', '–', '');
  } else if (!fresh) {
    setMetric('bandwidth-rate', 'stale', 'warn');
    setText('bandwidth-total', 'waiting for a fresh snapshot');
    setMetric('traffic-down', '–', 'warn');
    setMetric('traffic-up', '–', 'warn');
  } else {
    setMetric(
      'bandwidth-rate',
      `${formatRate(bandwidth.downBps)} ↓ · ${formatRate(bandwidth.upBps)} ↑`,
      'ok'
    );
    setText('bandwidth-total', `${formatBytes(bytesDown)} down · ${formatBytes(bytesUp)} up`);
    setMetric('traffic-down', formatRate(bandwidth.downBps), 'ok');
    setMetric('traffic-up', formatRate(bandwidth.upBps), 'accent-text');
  }

  setText('metric-total', formatBytes(bytesDown + bytesUp));
  setText('metric-total-hint', `${formatBytes(bytesDown)} down · ${formatBytes(bytesUp)} up`);
  setText('traffic-total', formatBytes(bytesDown + bytesUp));
  setText('traffic-total-hint', `${formatBytes(bytesDown)} down · ${formatBytes(bytesUp)} up`);
  setText('traffic-peak', String(peak));
  setText('traffic-seen', `${totalSeen} connections seen`);
  setText('chart-down-current', connected && fresh ? formatRate(bandwidth.downBps) : '–');
  setText('chart-up-current', connected && fresh ? formatRate(bandwidth.upBps) : '–');

  const limits = proxy.limits || {};
  const rejections = limits.rejections || {};
  const rejected = Object.values(rejections).reduce((total, value) => total + Number(value || 0), 0);
  setText('policy-rejections', String(rejected));
  setText(
    'policy-bans',
    `${limits.banned ?? 0} banned · ${limits.active ?? 0} active connections`
  );

  const enabled = status?.auth?.users ?? 0;
  setText('metric-users', String(enabled));
  const disabled = state.users.filter((user) => !user.enabled).length;
  setText(
    'metric-users-hint',
    state.users.length ? `${state.users.length} total · ${disabled} disabled` : 'enabled accounts'
  );
}

async function refreshMonitor() {
  try {
    const monitor = await api('/api/monitor');
    state.monitor = monitor;
    renderMonitor();
    updateLiveState();
  } catch (err) {
    if (err.status === 401) return;
    state.monitor = null;
    renderMonitor();
    updateLiveState();
  }
}

function renderMonitor() {
  const monitor = state.monitor;
  renderMetrics();
  renderChart(monitor?.history || []);
  renderConnections(monitor?.entries || [], monitor || {});
  renderProtocolBreakdown(monitor);
  renderProtocolTables(monitor);
}

function renderConnections(entries, monitor = {}) {
  const body = qs('connections-body');
  if (!body) return;

  const all = Array.isArray(entries) ? entries : [];
  const query = state.trafficFilter.trim().toLowerCase();
  const visible = query
    ? all.filter((entry) =>
        [entry.protocol, entry.user, entry.clientIp, entry.destHost, entry.destPort]
          .filter((value) => value !== null && value !== undefined)
          .some((value) => String(value).toLowerCase().includes(query))
      )
    : all;

  body.textContent = '';

  if (!all.length) {
    const row = document.createElement('tr');
    const td = cell(
      row,
      monitor.connected ? 'No active connections.' : 'proxyd is not connected.',
      'hint'
    );
    td.colSpan = 7;
    body.appendChild(row);
  } else if (!visible.length) {
    const row = document.createElement('tr');
    const td = cell(row, 'No connections match this filter.', 'hint');
    td.colSpan = 7;
    body.appendChild(row);
  } else {
    for (const entry of visible) {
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
  let summary = monitor.connected
    ? `${all.length} active · ${formatBytes(totals.bytesDown)} down / ${formatBytes(totals.bytesUp)} up`
    : 'proxyd is not connected';
  if (query) summary += ` · ${visible.length} shown`;
  setText('monitor-summary', summary);
}

function renderProtocolBreakdown(monitor) {
  const container = qs('protocol-breakdown');
  if (!container) return;

  container.textContent = '';
  const protocols = monitor?.protocols || {};
  const list = Object.entries(protocols).sort(
    ([, a], [, b]) => Number(b.bytesUp) + Number(b.bytesDown) - Number(a.bytesUp) - Number(a.bytesDown)
  );

  if (!monitor?.connected) {
    container.appendChild(emptyHint('proxyd is not connected.'));
  } else if (!list.length) {
    container.appendChild(emptyHint('No active traffic.'));
  } else {
    for (const [name, stats] of list) {
      const item = document.createElement('div');
      item.className = 'breakdown-item';
      const label = document.createElement('span');
      label.className = 'breakdown-name';
      label.textContent = name;
      const value = document.createElement('span');
      value.className = 'breakdown-stats';
      value.textContent = `${stats.connections} active · ${formatBytes(stats.bytesDown)} down · ${formatBytes(stats.bytesUp)} up`;
      item.append(label, value);
      container.appendChild(item);
    }
  }

  setText(
    'traffic-mix-summary',
    monitor?.connected ? `${monitor.connections ?? 0} active` : 'offline'
  );
}

function renderProtocolTables(monitor) {
  const protocols = monitor?.protocols || {};
  const users = monitor?.byUser || {};
  renderTrafficTable('protocol-body', protocols, 'No active protocols.');
  renderTrafficTable('user-traffic-body', users, 'No active users.');
}

function renderTrafficTable(id, values, emptyText) {
  const body = qs(id);
  if (!body) return;

  body.textContent = '';
  const list = Object.entries(values || {}).sort(
    ([, a], [, b]) => Number(b.bytesUp) + Number(b.bytesDown) - Number(a.bytesUp) - Number(a.bytesDown)
  );

  if (!state.monitor?.connected) {
    const row = document.createElement('tr');
    const td = cell(row, 'proxyd is not connected.', 'hint');
    td.colSpan = 4;
    body.appendChild(row);
    return;
  }

  if (!list.length) {
    const row = document.createElement('tr');
    const td = cell(row, emptyText, 'hint');
    td.colSpan = 4;
    body.appendChild(row);
    return;
  }

  for (const [name, stats] of list) {
    const row = document.createElement('tr');
    cell(row, name, 'mono');
    cell(row, String(stats.connections), 'hint');
    cell(row, formatBytes(stats.bytesUp), 'mono');
    cell(row, formatBytes(stats.bytesDown), 'mono');
    body.appendChild(row);
  }
}

function emptyHint(text) {
  const node = document.createElement('p');
  node.className = 'hint';
  node.textContent = text;
  return node;
}

function renderChart(history) {
  const chart = qs('bandwidth-chart');
  const grid = qs('chart-grid');
  const empty = qs('chart-empty');
  if (!chart || !grid || !empty) return;

  grid.textContent = '';
  qs('chart-down-line').setAttribute('points', '');
  qs('chart-up-line').setAttribute('points', '');
  qs('chart-down-area').setAttribute('d', '');

  if (!history.length) {
    empty.hidden = false;
    setText('chart-window', 'waiting for samples');
    return;
  }

  empty.hidden = true;
  const width = 760;
  const height = 240;
  const padding = { left: 58, right: 18, top: 18, bottom: 32 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const baseline = height - padding.bottom;
  const maxValue = niceCeiling(
    Math.max(1, ...history.map((sample) => Math.max(Number(sample.downBps) || 0, Number(sample.upBps) || 0)))
  );

  for (let index = 0; index <= 4; index += 1) {
    const ratio = index / 4;
    const y = padding.top + plotHeight * ratio;
    const line = svgNode('line', {
      x1: padding.left,
      x2: width - padding.right,
      y1: y,
      y2: y,
      class: 'chart-grid-line',
    });
    const label = svgNode('text', {
      x: padding.left - 8,
      y: y + 4,
      class: 'chart-label',
      'text-anchor': 'end',
    });
    label.textContent = formatRate(maxValue * (1 - ratio));
    grid.append(line, label);
  }

  const point = (value, index) => {
    const x =
      history.length === 1
        ? padding.left + plotWidth / 2
        : padding.left + (index / (history.length - 1)) * plotWidth;
    const y = baseline - Math.min((Number(value) || 0) / maxValue, 1) * plotHeight;
    return [x, y];
  };

  const downPoints = history.map((sample, index) => point(sample.downBps, index));
  const upPoints = history.map((sample, index) => point(sample.upBps, index));
  const first = downPoints[0];
  const last = downPoints[downPoints.length - 1];
  const area = [
    `M ${first[0]} ${baseline}`,
    ...downPoints.map(([x, y]) => `L ${x} ${y}`),
    `L ${last[0]} ${baseline}`,
    'Z',
  ].join(' ');

  qs('chart-down-area').setAttribute('d', area);
  qs('chart-down-line').setAttribute(
    'points',
    downPoints.map(([x, y]) => `${x},${y}`).join(' ')
  );
  qs('chart-up-line').setAttribute(
    'points',
    upPoints.map(([x, y]) => `${x},${y}`).join(' ')
  );

  const span = history.length > 1 ? (history[history.length - 1].ts - history[0].ts) / 1000 : 0;
  setText(
    'chart-window',
    `${history.length} samples${span > 0 ? ` · ${Math.round(span)}s window` : ''}`
  );
}

function rangeLabel(range) {
  return (
    {
      '1h': 'last hour',
      '24h': 'last 24 hours',
      '7d': 'last 7 days',
      '30d': 'last 30 days',
    }[range] || range
  );
}

function renderDurableChart(data) {
  const chart = qs('history-chart');
  const grid = qs('history-chart-grid');
  const empty = qs('history-chart-empty');
  const downLine = qs('history-chart-down-line');
  const upLine = qs('history-chart-up-line');
  const downArea = qs('history-chart-down-area');
  if (!chart || !grid || !empty || !downLine || !upLine || !downArea) return;

  grid.textContent = '';
  downLine.setAttribute('points', '');
  upLine.setAttribute('points', '');
  downArea.setAttribute('d', '');

  const series = Array.isArray(data?.series) ? data.series : [];
  setText(
    'history-chart-window',
    `${series.length} buckets · ${rangeLabel(data?.range || state.analyticsRange)}`
  );

  if (!data?.sampleCount) {
    empty.hidden = false;
    empty.textContent = 'No durable traffic samples yet.';
    return;
  }

  empty.hidden = true;
  const width = 760;
  const height = 240;
  const padding = { left: 62, right: 18, top: 18, bottom: 32 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const baseline = height - padding.bottom;
  const maxValue = niceCeiling(
    Math.max(
      1,
      ...series.map((sample) =>
        Math.max(Number(sample.bytesUp) || 0, Number(sample.bytesDown) || 0)
      )
    )
  );

  for (let index = 0; index <= 4; index += 1) {
    const ratio = index / 4;
    const y = padding.top + plotHeight * ratio;
    const line = svgNode('line', {
      x1: padding.left,
      x2: width - padding.right,
      y1: y,
      y2: y,
      class: 'chart-grid-line',
    });
    const label = svgNode('text', {
      x: padding.left - 8,
      y: y + 4,
      class: 'chart-label',
      'text-anchor': 'end',
    });
    label.textContent = formatBytes(maxValue * (1 - ratio));
    grid.append(line, label);
  }

  const point = (value, index) => {
    const x =
      series.length === 1
        ? padding.left + plotWidth / 2
        : padding.left + (index / (series.length - 1)) * plotWidth;
    const y = baseline - Math.min((Number(value) || 0) / maxValue, 1) * plotHeight;
    return [x, y];
  };

  const downPoints = series.map((sample, index) => point(sample.bytesDown, index));
  const upPoints = series.map((sample, index) => point(sample.bytesUp, index));
  const first = downPoints[0];
  const last = downPoints[downPoints.length - 1];
  const area = [
    `M ${first[0]} ${baseline}`,
    ...downPoints.map(([x, y]) => `L ${x} ${y}`),
    `L ${last[0]} ${baseline}`,
    'Z',
  ].join(' ');

  downArea.setAttribute('d', area);
  downLine.setAttribute('points', downPoints.map(([x, y]) => `${x},${y}`).join(' '));
  upLine.setAttribute('points', upPoints.map(([x, y]) => `${x},${y}`).join(' '));
}

function renderUsageRows(id, rows, emptyText) {
  const body = qs(id);
  if (!body) return;

  body.textContent = '';
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) {
    const row = document.createElement('tr');
    const td = cell(row, emptyText, 'hint');
    td.colSpan = 4;
    body.appendChild(row);
    return;
  }

  for (const item of list) {
    const row = document.createElement('tr');
    cell(row, item.name || '—', 'mono');
    cell(row, String(item.connections ?? 0), 'hint');
    cell(row, formatBytes(item.bytesUp), 'mono');
    cell(row, formatBytes(item.bytesDown), 'mono');
    body.appendChild(row);
  }
}

function renderAnalytics() {
  const data = state.analytics;
  if (!data) {
    setMetric('history-total', '–', '');
    setMetric('history-down', '–', '');
    setMetric('history-up', '–', '');
    setMetric('history-connections', '–', '');
    setText('history-policy', 'Durable analytics unavailable.');
    renderDurableChart(null);
    renderUsageRows('history-user-body', [], 'No durable user traffic yet.');
    renderUsageRows('history-protocol-body', [], 'No durable protocol traffic yet.');
    setText('history-user-summary', 'unavailable');
    setText('history-protocol-summary', 'unavailable');
    return;
  }

  const totals = data.totals || {};
  const bytesUp = Number(totals.bytesUp) || 0;
  const bytesDown = Number(totals.bytesDown) || 0;
  const connections = Number(totals.connections) || 0;

  setMetric('history-total', formatBytes(bytesUp + bytesDown));
  setMetric('history-down', formatBytes(bytesDown), 'ok');
  setMetric('history-up', formatBytes(bytesUp), 'accent-text');
  setMetric('history-connections', String(connections));
  setText(
    'history-total-hint',
    `${data.sampleCount ?? 0} samples · ${rangeLabel(data.range)}`
  );
  setText('history-down-hint', `${formatBytes(bytesDown)} in range`);
  setText('history-up-hint', `${formatBytes(bytesUp)} in range`);
  setText(
    'history-connections-hint',
    `peak ${Number(totals.peakActive) || 0} active · ${Number(totals.peakConnections) || 0} concurrent peak`
  );
  setText(
    'history-policy',
    `Sampled every ${formatDuration((data.sampleIntervalMs || 0) / 1000)} · retained for ${data.retentionDays ?? '?'} days`
  );
  setText('history-down-current', formatBytes(bytesDown));
  setText('history-up-current', formatBytes(bytesUp));
  setText('history-user-summary', `${(data.byUser || []).length} users in range`);
  setText(
    'history-protocol-summary',
    `${(data.byProtocol || []).length} protocols in range`
  );

  renderDurableChart(data);
  renderUsageRows(
    'history-user-body',
    data.byUser,
    'No durable user traffic in this range.'
  );
  renderUsageRows(
    'history-protocol-body',
    data.byProtocol,
    'No durable protocol traffic in this range.'
  );
}

async function loadAnalytics() {
  const range = state.analyticsRange;
  const data = await api(`/api/analytics?range=${encodeURIComponent(range)}`);
  if (range !== state.analyticsRange) return;
  state.analytics = data;
  const select = qs('analytics-range');
  if (select) select.value = range;
  renderAnalytics();
}

function backupButton(label, action, id, extraClass = '') {
  const button = actionButton(label, action, id, extraClass);
  button.dataset.backupAction = action;
  delete button.dataset.action;
  return button;
}

function renderBackups() {
  const info = state.backups;
  const body = qs('backups-body');
  if (!body) return;

  if (!info) {
    setText('backup-count', '–');
    setText('backup-schedule', '–');
    setText('backup-schedule-hint', 'unavailable');
    setText('backup-retention', '–');
    setText('backup-latest', '–');
    setText('backup-latest-hint', 'no backup metadata');
    setText('backups-summary', state.backupError || 'Backup service unavailable.');
    body.textContent = '';
    const row = document.createElement('tr');
    const td = cell(row, state.backupError || 'Backup service unavailable.', 'hint');
    td.colSpan = 5;
    body.appendChild(row);
    return;
  }

  const list = Array.isArray(info.backups) ? info.backups : [];
  setText('backup-count', String(info.count ?? list.length));
  setText('backup-schedule', info.enabled ? formatDuration((info.intervalMs || 0) / 1000) : 'manual');
  setText(
    'backup-schedule-hint',
    info.enabled ? 'automatic backups enabled' : 'automatic backups disabled'
  );
  setText(
    'backup-retention',
    info.retentionDays ? `${info.retentionDays} days` : '–'
  );
  setText('backup-latest', info.latest ? formatDate(info.latest.createdAt) : 'none');
  setText(
    'backup-latest-hint',
    info.latest
      ? `${info.latest.filename} · ${formatBytes(info.latest.sizeBytes)}`
      : 'no backups yet'
  );
  setText(
    'backups-summary',
    `${list.length} stored · retention ${info.retentionDays ?? '?'} days · ` +
      (info.enabled ? 'scheduled' : 'manual')
  );

  body.textContent = '';
  if (!list.length) {
    const row = document.createElement('tr');
    const td = cell(row, 'No backups yet. Create one above.', 'hint');
    td.colSpan = 5;
    body.appendChild(row);
    return;
  }

  for (const backup of list) {
    const row = document.createElement('tr');
    cell(row, backup.filename, 'mono');
    cell(row, formatDateTime(backup.createdAt), 'hint');
    cell(row, formatBytes(backup.sizeBytes), 'mono');
    cell(row, backup.reason || 'manual', 'hint');

    const actions = document.createElement('td');
    actions.className = 'row-actions';
    const download = document.createElement('a');
    download.className = 'btn btn-small btn-ghost';
    download.href = `/api/backups/${backup.id}/download`;
    download.textContent = 'Download';
    actions.appendChild(download);
    actions.appendChild(backupButton('Delete', 'delete', backup.id, 'btn-danger'));
    row.appendChild(actions);
    body.appendChild(row);
  }
}

async function loadBackups() {
  try {
    const data = await api('/api/backups');
    state.backups = data;
    state.backupError = null;
  } catch (err) {
    if (err.status === 503) {
      state.backups = null;
      state.backupError = err.message;
    } else {
      throw err;
    }
  }
  renderBackups();
}

async function onCreateBackup() {
  const button = qs('create-backup');
  if (button) button.disabled = true;

  try {
    const data = await api('/api/backups', { method: 'POST' });
    toast(`Created backup ${data.backup.filename}`);
    await Promise.allSettled([loadBackups(), loadAudit()]);
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    if (button) button.disabled = false;
  }
}

async function onBackupAction(event) {
  const button = event.target.closest('button[data-backup-action]');
  if (!button || button.dataset.backupAction !== 'delete') return;

  const id = Number(button.dataset.id);
  const backup = state.backups?.backups?.find((entry) => entry.id === id);
  if (!backup) return;

  if (!window.confirm(`Delete backup "${backup.filename}"? This cannot be undone.`)) return;

  button.disabled = true;
  try {
    await api(`/api/backups/${id}`, { method: 'DELETE' });
    toast(`Deleted backup ${backup.filename}`);
    await Promise.allSettled([loadBackups(), loadAudit()]);
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}

function niceCeiling(value) {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exponent = Math.floor(Math.log10(value));
  const magnitude = 10 ** exponent;
  const fraction = value / magnitude;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return nice * magnitude;
}

function svgNode(tag, attributes) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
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

function renderUsers() {
  const body = qs('users-body');
  if (!body) return;

  const total = state.users.length;
  const enabled = state.users.filter((user) => user.enabled).length;
  const query = state.userFilter.trim().toLowerCase();
  const visible = query
    ? state.users.filter((user) =>
        [user.username, user.note].some((value) =>
          String(value || '').toLowerCase().includes(query)
        )
      )
    : state.users;

  setText('users-total', String(total));
  setText('users-enabled', String(enabled));
  setText('users-disabled', String(total - enabled));
  setText('users-summary', query ? `${visible.length} of ${total} shown` : `${total} accounts`);

  body.textContent = '';
  if (!total) {
    const row = document.createElement('tr');
    const td = cell(row, 'No proxy users yet. Create one above.', 'hint');
    td.colSpan = 6;
    body.appendChild(row);
    return;
  }

  if (!visible.length) {
    const row = document.createElement('tr');
    const td = cell(row, 'No users match this filter.', 'hint');
    td.colSpan = 6;
    body.appendChild(row);
    return;
  }

  for (const user of visible) {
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
    cell(row, new Date(user.updatedAt).toLocaleDateString(), 'hint');

    const actions = document.createElement('td');
    actions.className = 'row-actions';
    actions.appendChild(actionButton('Edit', 'note', user.id, 'btn-ghost'));
    actions.appendChild(actionButton('Rotate', 'rotate', user.id));
    actions.appendChild(actionButton(user.enabled ? 'Disable' : 'Enable', 'toggle', user.id));
    actions.appendChild(actionButton('Delete', 'delete', user.id, 'btn-danger'));
    row.appendChild(actions);

    body.appendChild(row);
  }

  renderMetrics();
}

async function loadUsers() {
  const data = await api('/api/users');
  state.users = data.users || [];
  renderUsers();
}

function renderAudit() {
  const body = qs('audit-body');
  const overview = qs('overview-audit');
  if (!body || !overview) return;

  const query = state.auditFilter.trim().toLowerCase();
  const filtered = query
    ? state.audit.filter((entry) =>
        [entry.action, entry.target, entry.actorType, entry.actorId, entry.ip, formatDetail(entry.detail)]
          .filter((value) => value !== null && value !== undefined)
          .some((value) => String(value).toLowerCase().includes(query))
      )
    : state.audit;

  setText('audit-summary', `${filtered.length} of ${state.audit.length} events`);

  overview.textContent = '';
  if (!state.audit.length) {
    const item = document.createElement('li');
    item.className = 'hint';
    item.textContent = 'No events yet.';
    overview.appendChild(item);
  } else {
    for (const entry of state.audit.slice(0, 5)) {
      overview.appendChild(auditItem(entry));
    }
  }

  body.textContent = '';
  if (!state.audit.length) {
    const row = document.createElement('tr');
    const td = cell(row, 'No activity has been recorded yet.', 'hint');
    td.colSpan = 6;
    body.appendChild(row);
    return;
  }

  if (!filtered.length) {
    const row = document.createElement('tr');
    const td = cell(row, 'No events match this filter.', 'hint');
    td.colSpan = 6;
    body.appendChild(row);
    return;
  }

  for (const entry of filtered) {
    const row = document.createElement('tr');
    cell(row, formatDateTime(entry.ts), 'hint');
    const action = document.createElement('td');
    const code = document.createElement('span');
    code.className = 'activity-action';
    code.textContent = entry.action;
    action.appendChild(code);
    row.appendChild(action);
    cell(row, entry.actorType ? `${entry.actorType}${entry.actorId ? ` #${entry.actorId}` : ''}` : '—', 'hint');
    cell(row, entry.target || '—', 'mono');
    cell(row, entry.ip || '—', 'mono');
    const detail = cell(row, formatDetail(entry.detail), 'hint');
    detail.title = entry.detail ? JSON.stringify(entry.detail) : '';
    body.appendChild(row);
  }
}

function auditItem(entry) {
  const item = document.createElement('li');
  item.className = 'activity-item';

  const main = document.createElement('div');
  main.className = 'activity-main';
  const action = document.createElement('span');
  action.className = 'activity-action';
  action.textContent = entry.action;
  const target = document.createElement('span');
  target.className = 'activity-target';
  target.textContent = entry.target ? `· ${entry.target}` : '';
  main.append(action, target);

  const time = document.createElement('time');
  time.className = 'activity-time';
  time.dateTime = new Date(entry.ts).toISOString();
  time.textContent = new Date(entry.ts).toLocaleString();

  item.append(main, time);
  return item;
}

async function loadAudit() {
  const data = await api('/api/audit?limit=100');
  state.audit = data.entries || [];
  renderAudit();
}

function showToken(token) {
  setText('token-value', token);
  setText('copy-token', 'Copy');
  openModal('token-panel');
}

function openModal(id) {
  const modal = qs(id);
  if (!modal) return;
  modal.hidden = false;
  const focusable = modal.querySelector('input, button:not([disabled])');
  if (focusable) focusable.focus();
}

function closeModal(id) {
  const modal = qs(id);
  if (modal) modal.hidden = true;
  if (id === 'token-panel') setText('token-value', '');
}

function openNoteModal(user) {
  state.noteUser = user;
  setText('note-user', `Editing note for ${user.username}`);
  const input = qs('note-input');
  if (input) input.value = user.note || '';
  const error = qs('note-error');
  if (error) error.hidden = true;
  openModal('note-panel');
}

async function onNoteSubmit(event) {
  event.preventDefault();
  if (!state.noteUser) return;

  const errorBox = qs('note-error');
  const button = qs('save-note');
  if (errorBox) errorBox.hidden = true;
  if (button) button.disabled = true;

  try {
    const user = state.noteUser;
    await api(`/api/users/${user.id}`, {
      method: 'PATCH',
      body: { note: qs('note-input')?.value || '' },
    });
    closeModal('note-panel');
    toast(`Updated note for ${user.username}`);
    await Promise.allSettled([loadUsers(), loadAudit(), refreshStatus()]);
  } catch (err) {
    if (errorBox) {
      errorBox.textContent = err.message;
      errorBox.hidden = false;
    }
  } finally {
    if (button) button.disabled = false;
  }
}

async function onCreateUser(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const errorBox = qs('create-error');
  const button = form.querySelector('button[type="submit"]');
  if (errorBox) errorBox.hidden = true;
  if (button) button.disabled = true;

  const data = new FormData(form);
  try {
    const result = await api('/api/users', {
      method: 'POST',
      body: { username: data.get('username'), note: data.get('note') },
    });
    form.reset();
    showToken(result.token);
    toast(`Created proxy user ${result.user.username}`);
    await Promise.allSettled([loadUsers(), loadAudit(), refreshStatus()]);
  } catch (err) {
    if (errorBox) {
      errorBox.textContent = err.message;
      errorBox.hidden = false;
    }
  } finally {
    if (button) button.disabled = false;
  }
}

async function onUserAction(event) {
  const button = event.target.closest('button[data-action]');
  if (!button) return;

  const id = Number(button.dataset.id);
  const user = state.users.find((entry) => entry.id === id);
  if (!user) return;

  try {
    if (button.dataset.action === 'note') {
      openNoteModal(user);
      return;
    }

    button.disabled = true;
    if (button.dataset.action === 'rotate') {
      if (!window.confirm(`Rotate the token for "${user.username}"? The old token stops working immediately.`)) {
        button.disabled = false;
        return;
      }
      const result = await api(`/api/users/${id}/rotate-token`, { method: 'POST' });
      showToken(result.token);
      toast(`Rotated token for ${user.username}`);
    } else if (button.dataset.action === 'toggle') {
      const next = !user.enabled;
      await api(`/api/users/${id}`, { method: 'PATCH', body: { enabled: next } });
      toast(`${next ? 'Enabled' : 'Disabled'} ${user.username}`);
    } else if (button.dataset.action === 'delete') {
      if (!window.confirm(`Delete "${user.username}"? This cannot be undone.`)) {
        button.disabled = false;
        return;
      }
      await api(`/api/users/${id}`, { method: 'DELETE' });
      toast(`Deleted ${user.username}`);
    }

    await Promise.allSettled([loadUsers(), loadAudit(), refreshStatus()]);
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    window.prompt('Copy:', text);
    return false;
  }
}

function toast(message, tone = 'ok') {
  const stack = qs('toast-stack');
  if (!stack) return;
  const node = document.createElement('div');
  node.className = `toast ${tone}`;
  node.textContent = message;
  stack.appendChild(node);
  setTimeout(() => node.remove(), 4200);
}

async function refreshAll() {
  const button = qs('refresh-now');
  if (button) button.disabled = true;
  await Promise.allSettled([
    refreshStatus(),
    refreshMonitor(),
    loadUsers(),
    loadAudit(),
    loadAnalytics(),
    loadBackups(),
  ]);
  if (button) button.disabled = false;
}

async function logout() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } finally {
    window.location.href = '/login';
  }
}

function bindEvents() {
  for (const view of ['traffic-filter', 'user-filter', 'audit-filter']) {
    qs(view)?.addEventListener('input', (event) => {
      if (view === 'traffic-filter') {
        state.trafficFilter = event.target.value;
        renderConnections(state.monitor?.entries || [], state.monitor || {});
      } else if (view === 'user-filter') {
        state.userFilter = event.target.value;
        renderUsers();
      } else {
        state.auditFilter = event.target.value;
        renderAudit();
      }
    });
  }

  qs('create-user-form')?.addEventListener('submit', onCreateUser);
  qs('users-body')?.addEventListener('click', onUserAction);
  qs('note-form')?.addEventListener('submit', onNoteSubmit);
  qs('logout')?.addEventListener('click', logout);
  qs('refresh-now')?.addEventListener('click', refreshAll);
  qs('refresh-users')?.addEventListener('click', () => loadUsers().catch((err) => toast(err.message, 'bad')));
  qs('refresh-audit')?.addEventListener('click', () => loadAudit().catch((err) => toast(err.message, 'bad')));
  qs('refresh-analytics')?.addEventListener('click', () =>
    loadAnalytics().catch((err) => toast(err.message, 'bad'))
  );
  qs('refresh-backups')?.addEventListener('click', () =>
    loadBackups().catch((err) => toast(err.message, 'bad'))
  );
  qs('analytics-range')?.addEventListener('change', (event) => {
    state.analyticsRange = event.target.value;
    loadAnalytics().catch((err) => toast(err.message, 'bad'));
  });
  qs('create-backup')?.addEventListener('click', onCreateBackup);
  qs('backups-body')?.addEventListener('click', onBackupAction);

  for (const id of ['close-token', 'done-token']) qs(id)?.addEventListener('click', () => closeModal('token-panel'));
  for (const id of ['close-note', 'cancel-note']) qs(id)?.addEventListener('click', () => closeModal('note-panel'));

  qs('copy-token')?.addEventListener('click', async () => {
    const token = qs('token-value')?.textContent || '';
    if (await copyText(token)) toast('Token copied to clipboard');
  });

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-copy-target]');
    if (!button || button.disabled) return;
    const target = qs(button.dataset.copyTarget);
    if (!target) return;
    if (await copyText(target.textContent)) toast('Endpoint copied to clipboard');
  });

  for (const modal of document.querySelectorAll('.modal')) {
    modal.addEventListener('click', (event) => {
      if (event.target === modal) closeModal(modal.id);
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    for (const modal of document.querySelectorAll('.modal:not([hidden])')) closeModal(modal.id);
  });

  window.addEventListener('hashchange', () => setView(viewFromHash()));
}

async function init() {
  let session;
  try {
    session = await api('/api/auth/session');
  } catch {
    return;
  }

  state.csrfToken = session.csrfToken;
  setText('admin-name', session.user.username);
  setText('admin-initial', session.user.username.slice(0, 1).toUpperCase());
  bindEvents();
  setView(viewFromHash());

  await refreshAll();
  setInterval(() => {
    if (document.hidden) return;
    refreshStatus();
    refreshMonitor();
  }, REFRESH_MS);
}

init();
