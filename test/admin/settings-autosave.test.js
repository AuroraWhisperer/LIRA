'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { createClock } = require('../helpers/toast-dom');
const entry = path.resolve(__dirname, '../../public/js/admin/settings-autosave.js');

async function fixture(save, canSave) {
  const { createAutosave } = await loadModuleExports(entry);
  const callbacks = new Map();
  let sequence = 0;
  const root = new EventTarget();
  const scheduler = createAutosave({ save, canSave, root, windowRef: {
    setTimeout(fn) { callbacks.set(++sequence, fn); return sequence; },
    clearTimeout(id) { callbacks.delete(id); },
  } });
  const run = async () => {
    const tasks = [...callbacks.values()];
    callbacks.clear();
    tasks.forEach(fn => fn());
    for (let index = 0; index < 8; index++) await Promise.resolve();
  };
  return { scheduler, root, run, callbacks };
}

test('autosave coalesces typing, waits for composition and serializes newer edits', async () => {
  let value = '', finish;
  const writes = [];
  const { scheduler, root, run } = await fixture(() => {
    writes.push(value);
    return new Promise(resolve => { finish = resolve; });
  });
  root.dispatchEvent(new Event('compositionstart'));
  value = '拼'; scheduler.schedule();
  value = '拼音输入'; scheduler.schedule();
  await run();
  assert.equal(writes.length, 0);
  root.dispatchEvent(new Event('compositionend'));
  await run();
  assert.deepEqual(writes, ['拼音输入']);
  value = '后续输入'; scheduler.schedule();
  await run();
  assert.equal(writes.length, 1);
  finish(true);
  for (let index = 0; index < 8; index++) await Promise.resolve();
  await run();
  assert.deepEqual(writes, ['拼音输入', '后续输入']);
  finish(true);
  scheduler.dispose();
});

test('invalid drafts wait for readiness, failures stop and account cancellation drops queued work', async () => {
  let valid = false, calls = 0;
  const { scheduler, root, run, callbacks } = await fixture(async () => {
    calls++;
    throw new Error('offline');
  }, () => valid);
  scheduler.schedule();
  await run();
  assert.equal(calls, 0);
  valid = true; scheduler.resume();
  await run();
  assert.equal(calls, 1);
  assert.equal(callbacks.size, 0);
  scheduler.schedule(); scheduler.cancel();
  await run();
  assert.equal(calls, 1);
  scheduler.schedule(); scheduler.dispose();
  root.dispatchEvent(new Event('compositionend'));
  await run();
  assert.equal(calls, 1);
});

test('component autosave persists a reverted edit after an in-flight acknowledgment and cancels an old account draft', async () => {
  const { bindComponentAutosave } = await loadModuleExports(entry);
  const { createComponentConfigController } = await loadModuleExports(path.resolve(__dirname, '../../public/js/admin/component-config-controller.js'));
  const clock = createClock(), writes = [];
  const controller = createComponentConfigController({ initial: { size: 24 },
    persist: value => new Promise(resolve => writes.push({ value, resolve })) });
  const root = new EventTarget();
  root.querySelectorAll = () => [{ type: 'number', value: '', checkValidity: () => true,
    dataset: { autosaveOptional: 'true' } }];
  const binding = bindComponentAutosave(controller, { root, windowRef: clock });
  controller.edit({ size: 40 });
  clock.tick(600);
  controller.edit({ size: 24 });
  writes[0].resolve({ size: 40 });
  for (let index = 0; index < 12; index++) await Promise.resolve();
  clock.tick(600);
  assert.equal(writes[1].value.size, 24);
  writes[1].resolve({ size: 24 });
  for (let index = 0; index < 12; index++) await Promise.resolve();
  controller.edit({ size: 60 });
  controller.reset({ size: 18 });
  clock.tick(600);
  assert.equal(writes.length, 2);
  binding.dispose();
});

test('canvas edits remain drafts until publication while desktop edits still autosave', async () => {
  const { bindComponentAutosave } = await loadModuleExports(entry);
  const { createComponentConfigController } = await loadModuleExports(path.resolve(__dirname, '../../public/js/admin/component-config-controller.js'));
  const clock = createClock(), writes = [];
  const controller = createComponentConfigController({ initial: { size: 24 }, read: async () => ({ size: 24 }),
    persist: async value => { writes.push(value); return value; } });
  const root = new EventTarget();
  root.querySelectorAll = () => [];
  const binding = bindComponentAutosave(controller, { root, windowRef: clock });
  await controller.reload();
  controller.edit({ size: 40 }, { source: 'preview' });
  await controller.reload();
  clock.tick(1000);
  assert.equal(writes.length, 0);
  assert.equal(controller.getState().draft.size, 40);
  await controller.save();
  assert.equal(writes[0].size, 40);
  controller.edit({ size: 50 });
  clock.tick(600);
  for (let index = 0; index < 12; index++) await Promise.resolve();
  assert.equal(writes[1].size, 50);
  binding.dispose();
});

for (const previewFirst of [true, false]) {
  test(`mixed clock edits autosave only desktop fields (${previewFirst ? 'canvas' : 'desktop'} first)`, async () => {
    const { bindComponentAutosave } = await loadModuleExports(entry);
    const { createClockDraftController } = await loadModuleExports(path.resolve(__dirname, '../../public/js/admin/clock-draft-controller.js'));
    const clock = createClock(), writes = [];
    const profile = { label: 'Clock', hourFormat: '24', showSeconds: true };
    const initial = { style: 'peach', ...profile, styleOptions: { peach: profile } };
    const controller = createClockDraftController({ initial, read: async () => initial, confirm: async () => writes.at(-1),
      persist: async value => { writes.push(value); return value; } });
    await controller.reload();
    const binding = bindComponentAutosave(controller, { windowRef: clock });
    const preview = () => controller.edit({ showSeconds: false }, { source: 'preview' });
    const desktop = () => controller.edit({ label: 'Desk' });
    if (previewFirst) { preview(); desktop(); } else { desktop(); preview(); }
    clock.tick(600);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes.length, 1);
    assert.equal(writes[0].label, 'Desk');
    assert.equal(writes[0].showSeconds, true);
    assert.equal(writes[0].styleOptions.peach.showSeconds, true);
    assert.equal(controller.getState().draft.showSeconds, false);
    assert.equal(controller.getStatus().dirty, true);
    assert.equal(await controller.save(), true);
    assert.equal(writes[1].styleOptions.peach.showSeconds, false);
    assert.equal(writes[1].label, 'Desk');
    assert.equal(controller.getStatus().dirty, false);
    binding.dispose();
  });
}

test('retrying a failed desktop clock save leaves the unpublished canvas edit available', async () => {
  const { bindComponentAutosave } = await loadModuleExports(entry);
  const load = file => loadModuleExports(path.resolve(__dirname, '../../public/js/admin', file));
  const { createComponentConfigController } = await load('component-config-controller.js');
  const { saveComponentWithFeedback } = await load('component-save-feedback.js');
  const clock = createClock(), retry = {};
  let online = false;
  const controller = createComponentConfigController({ initial: { label: 'Clock', showSeconds: true },
    persist: async value => { if (!online) throw new Error('offline'); return value; } });
  const binding = bindComponentAutosave(controller, { windowRef: clock, saveButton: retry });
  controller.edit({ showSeconds: false }, { source: 'preview' });
  controller.edit({ label: 'Desk' });
  clock.tick(600);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(retry.hidden, false);
  online = true;
  await saveComponentWithFeedback(controller, '时钟', () => {});
  assert.equal(controller.getState().saved.label, 'Desk');
  assert.equal(controller.getState().saved.showSeconds, true);
  assert.equal(controller.getState().draft.showSeconds, false);
  assert.equal(retry.hidden, true);
  binding.dispose();
});
