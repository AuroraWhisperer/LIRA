'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadModuleExports } = require('../helpers/frontend-modules');

const STORAGE_KEY = 'admin.streamerWorkbench.v3';
const PREVIOUS_STORAGE_KEY = 'admin.streamerWorkbench.v2';
const LEGACY_STORAGE_KEY = 'admin.streamerPlanner.v1';
let createStorage;
test.before(async () => {
  ({ createPlannerStorage: createStorage } = await loadModuleExports(
    path.join(__dirname, '../../public/js/admin/streamer-planner-storage.js'),
  ));
});

test('corrupt current records block writes even when older records are valid', () => {
  for (const damaged of ['{broken', '{}', 'null']) {
    const stored = new Map([
      [STORAGE_KEY, damaged],
      [PREVIOUS_STORAGE_KEY, JSON.stringify({ version: 2, tasks: [{ title: '旧待办' }], notes: [] })],
      [LEGACY_STORAGE_KEY, JSON.stringify([{ title: '更旧的待办' }])],
    ]);
    let writes = 0;
    const storage = createStorage(() => ({
      getItem: (key) => stored.get(key) ?? null,
      setItem() { writes++; },
    }));
    const planner = storage.read();
    assert.equal(planner.tasks.length, 0, damaged);
    assert.equal(storage.getStatus().readFailed, true, damaged);
    assert.equal(storage.write(planner), false, damaged);
    assert.equal(writes, 0, damaged);
  }
});

test('storage access failure keeps writes blocked for the current workbench', () => {
  let available = false;
  let writes = 0;
  const storage = createStorage(() => {
    if (!available) throw new Error('Storage access denied');
    return { setItem() { writes++; } };
  });
  const planner = storage.read();
  available = true;
  assert.equal(storage.write(planner), false);
  assert.equal(storage.getStatus().readFailed, true);
  assert.equal(writes, 0);
});

test('write failures report failure without changing the draft and recover on a successful write', () => {
  const stored = new Map();
  let writable = false;
  const storage = createStorage(() => ({
    getItem: (key) => stored.get(key) ?? null,
    setItem(key, value) {
      if (!writable) throw new Error('Quota exceeded');
      stored.set(key, value);
    },
  }));
  const planner = storage.read();
  planner.notes.push({ id: 'note-1', body: '保留草稿' });
  assert.equal(storage.write(planner), false);
  assert.equal(storage.getStatus().saveFailed, true);
  assert.equal(planner.notes[0].body, '保留草稿');
  assert.equal(stored.has(STORAGE_KEY), false);
  writable = true;
  assert.equal(storage.write(planner), true);
  assert.equal(storage.getStatus().saveFailed, false);
  assert.equal(JSON.parse(stored.get(STORAGE_KEY)).notes[0].body, '保留草稿');
});
