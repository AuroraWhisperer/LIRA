'use strict';

const { randomUUID } = require('node:crypto');
const { getClockConfig } = require('../../src/server/clock-contract');
const { DEFAULT_SETTINGS } = require('../../src/storage/settings-store');

const defaultClock = () => getClockConfig(DEFAULT_SETTINGS);

function item(type = 'clock', mode = 'independent', config = defaultClock()) {
  return { id: randomUUID(), type, name: type, x: 0, y: 0, width: 320, height: 180, visible: true, locked: false,
    appearance: mode === 'shared' ? { mode } : { mode, config } };
}

function documentOf(items = [item()]) {
  return { schemaVersion: 1, id: randomUUID(), title: 'Audit', canvas: { width: 1920, height: 1080 }, items };
}

module.exports = { defaultClock, item, documentOf };
