'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadModuleExports } = require('../helpers/frontend-modules');

const entry = (name) => path.join(__dirname, '../../public/js/admin', name);
const componentSettingsGraph = path.join(__dirname, '../helpers/component-settings-graph.js');
const plain = (value) => JSON.parse(JSON.stringify(value));

async function fixture() {
  const requests = [];
  const sync = await loadModuleExports(entry('component-settings-sync.js'));
  let socket;
  const window = { dispatchEvent(event) {
    if (event.type === 'app:settings-state') sync.receiveComponentSettings(event.detail);
  } };
  const adapter = await loadModuleExports(componentSettingsGraph, {
    window,
    location: { protocol: 'http:', host: 'localhost' },
    document: { getElementById: () => ({ hidden: false }) },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    WebSocket: class {
      constructor() { socket = this; this.listeners = new Map(); }
      addEventListener(type, listener) { this.listeners.set(type, listener); }
    },
    fetch(url, options) {
      const request = Promise.withResolvers();
      requests.push({ url, options, ...request });
      return request.promise;
    },
  });
  const { createComponentConfigController } = await loadModuleExports(entry('component-config-controller.js'));
  const controller = createComponentConfigController({
    initial: { fontSize: 24, color: '#ffffff' },
    persist: (_draft, changed) => adapter.saveComponentSettings(changed),
    confirm: adapter.confirmComponentSettings,
  });
  sync.registerComponentSettings('example', controller, (settings) => settings, (config) => config);
  adapter.stateService.connectSocket();
  const receive = (settings) => socket.listeners.get('message')({
    data: JSON.stringify({ type: 'snapshot', state: { settings } }),
  });
  const respond = (index, settings) => {
    const payload = { ok: true, data: { settings } };
    requests[index].resolve({ ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload });
  };
  return { controller, requests, receive, respond };
}

test('component settings confirmation uses the state owner and preserves a newer WS update during the read', async () => {
  const f = await fixture();
  f.controller.edit({ fontSize: 28 });
  const saving = f.controller.save();
  f.receive({ fontSize: 28, color: '#ffffff' });
  f.receive({ fontSize: 32, color: '#ff0000' });
  f.respond(0, { fontSize: 28, color: '#ffffff' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.requests.map(({ url }) => url), ['/api/settings', '/api/state']);
  f.controller.edit({ fontSize: 36 });
  f.receive({ fontSize: 40, color: '#00ff00' });
  f.respond(1, { fontSize: 32, color: '#ff0000' });
  assert.equal(await saving, false);
  assert.deepEqual(plain(f.controller.getState().saved), { fontSize: 40, color: '#00ff00' });
  assert.deepEqual(plain(f.controller.getState().draft), { fontSize: 36, color: '#00ff00' });
  assert.equal(f.requests.length, 2);
});

test('delayed desktop gift appearance waits for keep or discard and merges unrelated canvas fields', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { createSettingsStore, DEFAULT_SETTINGS } = require('../../src/storage/settings-store');
  const { routes } = require('../../src/server/routes/settings-routes');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const store = createSettingsStore(db);
  const initial = store.getSettings();
  const context = {
    settings: { defaults: DEFAULT_SETTINGS, get: store.getSettings, setMany: store.setSettings },
    bilibili: { configure() {} }, broadcastSnapshot() {},
    system: { getState: () => ({ settings: store.getSettings() }) },
  };
  const requests = [];
  const [{ createSharedSceneSettingsController }, sync] = await loadModuleExports([
    entry('shared-scene-settings-controller.js'), entry('component-settings-sync.js'),
  ], {
    fetch(url, options) {
      const gate = Promise.withResolvers();
      requests.push({ body: JSON.parse(options.body), ...gate });
      return gate.promise;
    },
  }, { moduleFixtures: new Map([
    [entry('state.js'), { stateService: { getAppState: () => ({ settings: initial }), reloadState: async () => context.system.getState() } }],
  ]) });
  const settings = createSharedSceneSettingsController('gift-wishes', { displayStyle: 'ribbon' }, { sparse: true });
  t.after(settings.dispose);
  const { controller } = settings;
  const release = async (beforeResponse = () => {}) => {
    const request = requests.at(-1);
    const response = { writeHead(status) { this.status = status; }, end(text) { this.text = text; } };
    await routes['POST /api/settings'](context, { body: async () => request.body }, response);
    beforeResponse();
    request.resolve({ ok: response.status === 200, status: response.status, text: async () => response.text });
    return response.status;
  };

  controller.edit({ ribbonHeight: 92 });
  let saving = settings.save();
  store.setSetting('giftWishRibbonHeight', '76');
  sync.receiveComponentSettings(store.getSettings()); // This broadcast predates the rejected write.
  store.setSetting('giftWishRibbonHeight', '81'); // Canvas commits; its broadcast is withheld.
  assert.equal(await release(), 409);
  assert.equal(await saving, false);
  assert.equal(controller.getStatus().conflict, true);
  assert.equal(controller.getState().draft.ribbonHeight, 92);
  assert.equal(controller.getState().saved.ribbonHeight, 81);
  assert.equal(store.getSettings().giftWishRibbonHeight, '81');
  controller.discard();
  assert.equal(controller.getState().draft.ribbonHeight, 81);
  assert.equal(requests.length, 1, 'discard does not write');

  controller.edit({ ribbonHeight: 88 });
  saving = settings.save();
  store.setSetting('giftWishRibbonHeight', '84');
  assert.equal(await release(() => {
    store.setSetting('giftWishRibbonHeight', '85');
    sync.receiveComponentSettings(store.getSettings());
  }), 409);
  assert.equal(await saving, false);
  assert.equal(controller.getState().saved.ribbonHeight, 85, 'a late conflict response cannot replace a newer broadcast');
  saving = settings.save(); // Explicitly keep this desktop draft.
  assert.equal(await release(), 200);
  assert.equal(await saving, true);
  assert.equal(store.getSettings().giftWishRibbonHeight, '88');
  assert.equal(controller.getStatus().dirty, false);

  controller.edit({ ribbonHeight: 90 });
  saving = settings.save();
  store.setSetting('giftWishRibbonHeight', '86');
  assert.equal(await release(() => {
    store.setSetting('giftWishRibbonHeight', '88');
    sync.receiveComponentSettings(store.getSettings());
  }), 409);
  assert.equal(await saving, false);
  controller.discard();
  assert.equal(controller.getState().draft.ribbonHeight, 88, 'a newer broadcast can return to the original value');

  controller.edit({ ribbonSpeed: 0 });
  saving = settings.save();
  store.setSetting('giftWishRibbonHeight', '86');
  assert.equal(await release(), 200);
  assert.equal(await saving, true);
  assert.equal(store.getSettings().giftWishRibbonSpeed, '0');
  assert.equal(controller.getState().draft.ribbonHeight, 86);
});
