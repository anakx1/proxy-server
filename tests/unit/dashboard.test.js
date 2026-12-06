'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DASHBOARD_DIR = path.join(__dirname, '../../src/dashboard/public');
const html = fs.readFileSync(path.join(DASHBOARD_DIR, 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(DASHBOARD_DIR, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(DASHBOARD_DIR, 'style.css'), 'utf8');

test('dashboard exposes routed views and core panels', () => {
  for (const view of ['overview', 'traffic', 'analytics', 'users', 'activity', 'backups']) {
    assert.match(html, new RegExp(`id="view-${view}"`));
    assert.match(html, new RegExp(`data-view-link="${view}"`));
  }

  for (const id of [
    'bandwidth-chart',
    'connections-body',
    'protocol-body',
    'user-traffic-body',
    'history-chart',
    'history-user-body',
    'history-protocol-body',
    'analytics-range',
    'backups-body',
    'create-backup',
    'users-body',
    'audit-body',
    'token-panel',
    'note-panel',
    'toast-stack',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }

  assert.match(html, /<script src="\/app\.js" defer><\/script>/);
  assert.doesNotMatch(html, /<(?:script|link)[^>]+https?:\/\//, 'dashboard must not load external assets');
  assert.doesNotMatch(js, /\.innerHTML\s*=/, 'dashboard should build DOM nodes instead of assigning innerHTML');
});

test('dashboard script compiles and references existing element IDs', () => {
  assert.doesNotThrow(() => new vm.Script(js));

  const ids = new Set();
  for (const pattern of [
    /qs\('([^']+)'\)/g,
    /setText\('([^']+)'/g,
    /setValue\('([^']+)'/g,
    /setMetric\('([^']+)'/g,
    /setBadge\('([^']+)'/g,
  ]) {
    for (const match of js.matchAll(pattern)) ids.add(match[1]);
  }

  // endpoint rendering builds these IDs dynamically
  for (const key of ['http', 'socks5', 'control']) {
    ids.add(`endpoint-${key}`);
    ids.add(`endpoint-${key}-state`);
  }

  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id} in dashboard markup`);
  }

  for (const match of html.matchAll(/data-copy-target="([^"]+)"/g)) {
    assert.ok(html.includes(`id="${match[1]}"`), `missing copy target #${match[1]}`);
  }
});

test('dashboard CSS defines the responsive application shell', () => {
  for (const className of ['.app', '.sidebar', '.metric-grid', '.chart-wrap', '.modal', '.toast-stack']) {
    assert.ok(css.includes(className), `missing ${className} styles`);
  }
  assert.match(css, /@media \(max-width: 980px\)/);
  assert.match(css, /@media \(max-width: 480px\)/);
});
