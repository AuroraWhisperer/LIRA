'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { getClockConfig } = require('../../src/server/clock-contract');
const { DEFAULT_SETTINGS } = require('../../src/storage/settings-store');
const entry = file => path.resolve(__dirname, '../../public/js', file);
const load = (file, globals = {}) => loadModuleExports(entry(file), { TextEncoder, queueMicrotask, structuredClone, ...globals });
const clockConfig = getClockConfig(DEFAULT_SETTINGS);
function item(type = 'clock', mode = 'independent', config = clockConfig) {
  return { id: randomUUID(), type, name: type, x: 0, y: 0, width: 320, height: 180, visible: true, locked: false,
    appearance: mode === 'shared' ? { mode } : { mode, config } };
}
const documentOf = (items = [item()]) => ({ schemaVersion: 1, id: randomUUID(), title: 'Audit', canvas: { width: 1920, height: 1080 }, items });

test('selecting per-wish styles gives the layer the follow limit without saving a shared limit', async () => {
  const { COMPONENT_PREVIEW_DEFINITIONS } = await load('admin/component-preview-definitions.js');
  const { createSceneItemController } = await load('admin/scene-item-controller.js');
  const wishes = COMPONENT_PREVIEW_DEFINITIONS['gift-wishes'];
  const { createSceneExtraDefaults } = await load('shared/scene-extra-components.js');
  const fixed = createSceneExtraDefaults('gift-wishes');
  const follow = wishes.variants.find(({ value }) => value === 'original');
  const direct = { ...fixed, ...wishes.styleChange(fixed, follow.value) };
  const layers = [1, 3, 1].map(limit => item('gift-wishes', 'independent', { ...fixed, limit }));
  const document = documentOf(layers);
  const model = { getSnapshot: () => document, edit: change => change(document) };
  const owned = { getState: () => ({ draft: {}, saved: {} }), edit() { assert.fail('a style switch only changes this layer'); } };
  for (const layer of layers) {
    createSceneItemController(model, layer.id, null, owned, id => id !== layers[2].id).edit({ displayStyle: 'original' });
  }
  assert.equal(direct.limit, 30);
  assert.deepEqual(layers.map(layer => layer.appearance.config.limit), [direct.limit, 3, 1]);
});

test('replacing an installed style edits only the scene and never patches the previous resource', async () => {
  const { createSceneItemController } = await load('admin/scene-item-controller.js');
  const layer = item('queue', 'independent', { overlayQueueStyle: 'identity', resourceStyle: { id: 'installed' } });
  const document = documentOf([layer]);
  const defaults = { getState: () => ({ draft: {}, saved: {} }) };
  const owned = { getState: () => ({ draft: { ...layer.appearance.config }, saved: { ...layer.appearance.config } }),
    edit() { assert.fail('style replacement must not mutate the old installed resource'); } };
  const model = { getSnapshot: () => document, edit: change => change(document) };
  const controller = createSceneItemController(model, layer.id, defaults, owned);
  controller.edit({ overlayQueueStyle: 'identity', resourceStyle: null });
  assert.deepEqual(layer.appearance.config, { overlayQueueStyle: 'identity' });
  controller.edit({ overlayQueueStyle: 'identity', resourceStyle: { id: 'replacement' }, overlayShowIndex: 'false' });
  assert.deepEqual(layer.appearance.config, {
    overlayQueueStyle: 'identity', resourceStyle: { id: 'replacement' }, overlayShowIndex: 'false',
  });
});
test('moving one item does not rebuild unchanged appearances across 32 instances', async () => {
  const { createSceneDocumentModel } = await load('admin/scene-document-model.js');
  const { createSceneItemController } = await load('admin/scene-item-controller.js');
  const document = documentOf(Array.from({ length: 32 }, () => item()));
  const model = createSceneDocumentModel(document);
  let notifications = 0;
  let changed = 0;
  let reads = 0;
  const defaults = { getState: () => { reads++; return { loaded: true, draft: {}, saved: {} }; },
    subscribe(fn) { fn(); return () => {}; } };
  const stops = document.items.map(item => createSceneItemController(model, item.id, defaults).subscribe(state => {
    notifications++; if (JSON.stringify(state.draft) !== JSON.stringify(item.appearance.config)) changed++;
  }));
  notifications = changed = reads = 0;
  for (let index = 0; index < 60; index++) model.edit(draft => { draft.items[0].x++; });
  assert.equal(notifications, 0); assert.equal(changed, 0);
  assert.equal(reads, 0, 'geometry changes must be skipped before reading appearance owners');
  model.edit(draft => { draft.items[0].appearance.config.label = 'changed'; });
  assert.equal(reads, 1, 'a real appearance change still reads and notifies its owner');
  assert.equal(notifications, 1);
  stops.forEach(stop => stop());
});

test('shared appearance polls notify only affected owners and recover read errors without changing data', async () => {
  const timers = new Map();
  let timerId = 0;
  const globals = { AbortController, setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); } };
  const { createSceneDocumentModel } = await load('admin/scene-document-model.js');
  const { createSceneItemController } = await load('admin/scene-item-controller.js');
  const { createCanvasSharedAppearance } = await load('admin/canvas-shared-appearance.js', globals);
  const { sceneAppearanceKey } = await load('shared/scene-shared-appearance.js');
  const layers = ['songlist', 'opening'].flatMap(type => Array.from({ length: 3 }, () => item(type, 'independent', {})));
  const model = createSceneDocumentModel(documentOf(layers));
  let title = 'before';
  let installedTitle = 'installed';
  let failing = false;
  const provider = createCanvasSharedAppearance({ model, request: async body => {
    if (failing) throw new Error('unavailable');
    return Object.fromEntries(body.items.map(({ type, config }) => [sceneAppearanceKey(type, config),
      { title: config.resourceStyle ? installedTitle : type === 'songlist' ? title : 'opening' }]));
  } });
  const notices = layers.map(() => 0);
  let statusNotices = 0;
  const defaults = { getState: () => assert.fail('a locally owned appearance must not read an unrelated default owner'),
    subscribe(listener) { listener(); return () => {}; } };
  const stops = layers.map((layer, index) => createSceneItemController(model, layer.id, defaults, provider)
    .subscribe(() => { notices[index]++; }));
  stops.push(provider.subscribe(() => { statusNotices++; }));
  try {
    await provider.reload();
    notices.fill(0); statusNotices = 0;
    await provider.reload();
    assert.equal(notices.reduce((sum, count) => sum + count, 0), 0);
    assert.equal(statusNotices, 0);
    title = 'after';
    await provider.reload();
    assert.equal(notices.slice(0, 3).every(count => count === 1), true);
    assert.equal(notices.slice(3).every(count => count === 0), true);
    assert.equal(statusNotices, 1, 'one poll publishes one aggregate status notification');
    notices.fill(0); statusNotices = 0;
    failing = true;
    await provider.reload();
    failing = false;
    await provider.reload();
    assert.equal(notices.every(count => count === 2), true, 'unchanged data must still clear a displayed read failure');
    assert.equal(statusNotices, 2);

    model.edit(document => { document.items[0].appearance.config.resourceStyle = { id: 'installed' }; });
    await provider.reload();
    notices.fill(0);
    title = 'old owner changed';
    await provider.reload();
    assert.deepEqual(notices, [0, 1, 1, 0, 0, 0], 'replacing a style detaches its previous owner subscription');
    notices.fill(0);
    installedTitle = 'new owner changed';
    await provider.reload();
    assert.deepEqual(notices, [1, 0, 0, 0, 0, 0], 'the replacement style follows its new owner');
    notices.fill(0);
    stops[0]();
    installedTitle = 'after unsubscribe';
    await provider.reload();
    assert.equal(notices.reduce((sum, count) => sum + count, 0), 0);
  } finally { stops.forEach(stop => stop()); provider.dispose(); }
  assert.equal(timers.size, 0);
});

test('same-style instances share edits while a different clock style and scene geometry stay independent', async () => {
  const { createSceneDocumentModel } = await load('admin/scene-document-model.js');
  const { createSceneItemController } = await load('admin/scene-item-controller.js');
  const { createComponentConfigController } = await load('admin/component-config-controller.js');
  const document = documentOf([item(), item(), item('clock', 'shared'), item('clock', 'independent', { ...clockConfig, style: 'flip' })]);
  const model = createSceneDocumentModel(document);
  const defaults = createComponentConfigController({ initial: clockConfig });
  const notices = [0, 0, 0, 0];
  const controllers = document.items.map(item => createSceneItemController(model, item.id, defaults));
  const stops = controllers.map((controller, index) => controller.subscribe(() => { notices[index]++; }));
  assert.deepEqual(notices, [1, 1, 1, 1]);
  controllers[0].edit({ label: 'independent' });
  assert.deepEqual(notices.slice(0, 3), [2, 2, 2]);
  assert.equal(controllers[1].getState().draft.label, 'independent');
  assert.notEqual(controllers[3].getState().draft.label, 'independent');
  const { clockAppearanceChange } = await load('shared/clock-settings.js');
  defaults.edit(clockAppearanceChange(defaults.getState().draft, { label: 'shared' }));
  assert.equal(controllers[0].getState().draft.label, 'shared');
  const beforeGeometry = [...notices];
  model.beginGesture();
  model.updateGestureGeometry([document.items[0].id], 20, 0);
  model.commitGesture();
  model.undo();
  assert.deepEqual(notices, beforeGeometry);
  assert.equal(model.undo(), false, 'appearance edits belong to the shared owner, not scene history');
  assert.equal(Object.isFrozen(model.getSnapshot().items[0].appearance.config), true);
  controllers[0].getState().draft.label = 'external mutation';
  assert.notEqual(model.getSnapshot().items[0].appearance.config.label, 'external mutation');
  stops.forEach(stop => stop());
});
