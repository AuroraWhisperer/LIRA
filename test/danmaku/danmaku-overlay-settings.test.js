'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { DEFAULT_SETTINGS } = require('../../src/storage/settings-store');
const settingsRoutes = require('../../src/server/routes/settings-routes');
const { invokeBodyRoute } = require('../helpers/route-invoke');

test('danmaku overlay style accepts only named themes', async () => {
  for (const style of ['signal', 'outline']) {
    const result = await postSettings({ danmakuOverlayStyle: ` ${style} ` });
    assert.equal(result.status, 200);
    assert.deepEqual(result.writes, [['danmakuOverlayStyle', style]]);
    assert.equal(result.broadcastReason, 'settings');
  }

  const invalid = await postSettings({ danmakuOverlayStyle: 'rainbow' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.payload.ok, false);
  assert.deepEqual(invalid.writes, []);
  assert.equal(invalid.configureCalls, 0);
});

test('fullscreen danmaku duration accepts safe integer seconds from 2 through 30', async () => {
  for (const value of [2, '30']) {
    const result = await postSettings({
      danmakuFullscreenDurationSeconds: value,
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.writes, [['danmakuFullscreenDurationSeconds', String(value)]]);
    assert.equal(result.broadcastReason, 'settings');
  }

  for (const value of ['', [2], '2.0', 1, 31, 2.5]) {
    const result = await postSettings({
      danmakuFullscreenDurationSeconds: value,
    });
    assert.equal(result.status, 400, `expected ${String(value)} to fail`);
    assert.deepEqual(result.writes, []);
    assert.equal(result.configureCalls, 0);
  }
});

async function postSettings(body) {
  const writes = [];
  let configureCalls = 0;
  let broadcastReason = '';
  const context = {
    settings: {
      defaults: { ...DEFAULT_SETTINGS, danmakuOverlayStyle: 'signal' },
      setMany(values) {
        writes.push(...Object.entries(values));
        return Object.keys(values);
      },
    },
    bilibili: {
      configure() {
        configureCalls += 1;
      },
    },
    broadcastSnapshot(reason) {
      broadcastReason = reason;
    },
    system: {
      getState() {
        return { settings: {} };
      },
    },
  };

  const response = await invokeBodyRoute(settingsRoutes.routes['POST /api/settings'], context, body);
  return { status: response.status, payload: response.body, writes, configureCalls, broadcastReason };
}
