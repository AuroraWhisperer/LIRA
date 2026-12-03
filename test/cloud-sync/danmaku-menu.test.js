'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { buildDesktopMenuCommands } = require('../../src/server/danmaku-menu');
const { createCloudSyncRuntime } = require('../../src/server/cloud-sync-runtime');
const { applySettingsPatch } = require('../../src/server/settings-service');
const { createSettingsStore } = require('../../src/storage/settings-store');
const { createFixture } = require('../helpers/cloud-sync-controller-fixture');
const { createServerRuntime } = require('../../src/server');
const { CLOUD_SYNC_KEYS, hasCloudSettingChanges } = require('../../src/shared/cloud-settings');
const drawGuess = require('../../src/games/draw-guess');

const settings = { danmakuMonitoringEnabled: 'true', paused: 'false' };

test('desktop menu follows monitoring, pause and ready AI configuration without listing automatic actions', () => {
  assert.deepEqual(buildDesktopMenuCommands({ settings }).map(command => command.split(' ')[0]), ['点歌', '随机点歌']);
  const ai = { ready: true, trigger: '小米', deepseekApiKey: 'secret' };
  const commands = buildDesktopMenuCommands({ settings: { ...settings, paused: 'true' }, ai });
  assert.equal(commands.length, 1);
  assert.ok(commands[0].includes(ai.trigger));
  assert.doesNotMatch(commands[0], /secret/);
  assert.deepEqual(buildDesktopMenuCommands({ settings: { ...settings, danmakuMonitoringEnabled: 'false' }, ai }), []);
  assert.deepEqual(buildDesktopMenuCommands({ settings: { ...settings, paused: 'true' }, ai: { ...ai, ready: false } }), []);
});

test('keyword menu describes enabled rules without uploading their private replies or cloud exact triggers', () => {
  const value = {
    ...settings, paused: 'true', enableCustomReplyBot: 'true',
    customReplyRules: JSON.stringify([{ keyword: 'xx', reply: 'private reply' }]),
  };
  const commands = buildDesktopMenuCommands({ settings: value });
  assert.equal(commands.length, 1);
  assert.doesNotMatch(commands[0], /xx|private reply/);
  assert.deepEqual(buildDesktopMenuCommands({ settings: { ...value, enableCustomReplyBot: 'false' } }), []);
  assert.deepEqual(buildDesktopMenuCommands({ settings: { ...value, customReplyRules: '[{"keyword":"xx","reply":"text","enabled":false}]' } }), []);
  assert.equal(hasCloudSettingChanges(['customReplyRules', 'enableCustomReplyBot']), false);
  assert.equal(CLOUD_SYNC_KEYS.includes('customReplyRules'), false);
});

test('menu includes only accepting interaction and game sessions', () => {
  const current = (input) => buildDesktopMenuCommands({ settings: { ...settings, paused: 'true' }, ...input });
  assert.equal(current({ interaction: { kind: 'poll', phase: 'collecting', connected: true } }).length, 1);
  assert.deepEqual(current({ interaction: { kind: 'poll', phase: 'finished', connected: true } }), []);
  assert.deepEqual(current({ interaction: { kind: 'rating', phase: 'collecting', connected: false } }), []);
  assert.equal(current({ game: { game: 'gomoku', state: { turn: 'viewer', winner: '' } } }).length, 1);
  assert.deepEqual(current({ game: { game: 'gomoku', state: { turn: 'host', winner: '' } } }), []);
  assert.equal(current({ game: { game: 'draw-guess', state: { phase: 'drawing' } } }).length, 1);
  assert.deepEqual(current({ game: { game: 'draw-guess', state: { phase: 'round-result' } } }), []);
});

test('keyword saves request and upload exactly when the projected menu changes', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const store = createSettingsStore(db);
  const bilibili = { configure() {} };
  const runtime = createCloudSyncRuntime({
    getSettingsStore: () => store, getBilibiliRuntime: () => bilibili, getAiConfig: () => ({}),
    getGameSession: () => null, getInteractionSession: () => null, broadcastSnapshot() {},
  });
  const account = JSON.stringify(['https://api.example.test', 'fixture', 1]);
  const uploads = [], requests = [];
  let remote = { initialized: true, revision: 1, values: runtime.getCloudSettingsSnapshot() };
  const { controller } = createFixture({
    licenseManager: {
      getCloudState: async () => ({ settings: remote, songs: { initialized: true, revision: 1 }, bilibili: { initialized: true, revision: 1 } }),
      async updateCloudSettings(values) {
        uploads.push(values);
        remote = { initialized: true, revision: remote.revision + 1, values };
        return remote;
      },
    },
    runtime: {
      prepareCloudRoomAccount: runtime.prepareCloudRoomAccount,
      getCloudSettingsSnapshot: runtime.getCloudSettingsSnapshot, getPendingCloudSettings: runtime.getPendingCloudSettings,
      applyCloudSettingsSnapshot: runtime.applyCloudSettingsSnapshot, acknowledgePendingCloudSettings: runtime.acknowledgePendingCloudSettings,
      onCloudSyncRequested: runtime.onCloudSyncRequested,
    },
  });
  t.after(() => controller.dispose());
  runtime.onCloudSyncRequested(scope => requests.push(scope));
  await controller.start();
  assert.deepEqual(uploads, []);
  const key = { keyword: 'key', reply: 'old' };
  const edited = { ...key, reply: 'new' };
  const disabled = { keyword: 'other', reply: 'local', enabled: false };
  async function save(values, expected) {
    const before = uploads.length, prevRequests = requests.length;
    const result = await applySettingsPatch({
      settings: { defaults: store.getDefaultSettings(), get: store.getSettings, setMany: store.setSettings },
      bilibili, broadcastSnapshot() {}, cloudSync: { request: runtime.requestCloudSync },
    }, values);
    assert.ok(result.changedKeys.length);
    await controller.whenIdle();
    assert.deepEqual(requests.slice(prevRequests), expected ? ['settings'] : []);
    assert.equal(uploads.length - before, expected);
  }

  await save({ customReplyRules: [key] }, 1);
  const projected = uploads.at(-1);
  assert.ok(projected.menuCommands.some(command => command.includes('关键词')));
  assert.doesNotMatch(JSON.stringify(projected.menuCommands), /key|old/);
  await save({ customReplyRules: [edited] }, 0);
  assert.equal(JSON.parse(store.getSettings().customReplyRules)[0].reply, 'new');
  assert.deepEqual(runtime.getCloudSettingsSnapshot(account), projected);
  assert.equal(store.getPendingCloudSettings(account), null);
  await save({ customReplyRules: [{ ...disabled, enabled: true }, edited] }, 0);
  await save({ customReplyRules: [disabled, edited] }, 0);
  await save({ customReplyRules: [disabled] }, 1);
  assert.ok(!uploads.at(-1).menuCommands.some(command => command.includes('关键词')));
  await save({ enableCustomReplyBot: false, customReplyRules: [key] }, 0);
  await save({ enableCustomReplyBot: true }, 1);
  await save({ danmakuMonitoringEnabled: false }, 1);
  await save({ customReplyRules: [] }, 0);
  await save({ enableCustomReplyBot: false }, 0);
  await save({ queueLimit: 28, customReplyRules: [key] }, 1);

  store.setSetting('queueLimit', '29');
  const pending = store.getPendingCloudSettings(account);
  await save({ customReplyRules: [edited] }, 0);
  assert.deepEqual(store.getPendingCloudSettings(account), pending);
  await controller.syncNow();
  assert.equal(uploads.at(-1).queueLimit, 29);
  assert.equal(store.getPendingCloudSettings(account), null);
});

test('single-key persistence tracks keyword menu transitions without replacing unrelated pending edits', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const store = createSettingsStore(db);
  const account = 'menu-single-key';
  store.prepareCloudRoomAccount(account);
  const pending = () => store.getPendingCloudSettings(account);
  store.setSetting('customReplyRules', '[{"keyword":"k","reply":"old"}]');
  const first = pending();
  assert.ok(first);
  store.setSetting('customReplyRules', '[{"keyword":"k","reply":"new"}]');
  assert.deepEqual(pending(), first);
  store.setSetting('enableCustomReplyBot', 'false');
  assert.notEqual(pending().mutationId, first.mutationId);
  store.acknowledgePendingCloudSettings(account, pending().mutationId);
  store.setSetting('customReplyRules', '[]');
  store.setSetting('enableCustomReplyBot', 'true');
  assert.equal(pending(), null);
});

test('menu sync coalesces current session changes and discards queued work after shutdown', async () => {
  let active = true;
  let game;
  let settingsStore = { getSettings: () => ({ ...settings, paused: 'true' }) };
  const runtime = createCloudSyncRuntime({
    getSettingsStore: () => settingsStore,
    getAiConfig: () => ({}),
    getGameSession: () => game,
    getInteractionSession: () => undefined,
    isActive: () => active,
  });
  const requested = [];
  runtime.onCloudSyncRequested((scope) => requested.push(scope));
  runtime.initializeMenuSync();
  game = { game: 'gomoku', state: { turn: 'host', winner: '' } };
  runtime.scheduleMenuSync();
  game = { game: 'gomoku', state: { turn: 'viewer', winner: '' } };
  runtime.scheduleMenuSync();
  await Promise.resolve();
  assert.deepEqual(requested, ['settings']);

  runtime.scheduleMenuSync();
  await Promise.resolve();
  assert.equal(requested.length, 1);

  game = undefined;
  runtime.scheduleMenuSync();
  active = false;
  settingsStore = null;
  await Promise.resolve();
  assert.equal(requested.length, 1);
});

test('current menu is projected into pending uploads and changes request cloud sync without storing menu state', async (t) => {
  const scratchRoot = path.resolve(__dirname, '../../tmp');
  fs.mkdirSync(scratchRoot, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(scratchRoot, 'danmaku-menu-'));
  const runtime = createServerRuntime({ dataDir, licenseGate: { isAuthorized: () => true },
    aiSecretCodec: { encrypt: value => value, decrypt: value => value } });
  const requested = [];
  const unsubscribe = runtime.onCloudSyncRequested((scope) => requested.push(scope));
  t.after(async () => {
    unsubscribe();
    await runtime.stop({ exitProcess: false });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const server = await runtime.start({ host: '127.0.0.1', startPort: 0 });
  const accountKey = 'menu-test-account';
  runtime.prepareCloudRoomAccount(accountKey);
  const request = async (endpoint, body, method = 'POST') => {
    const response = await fetch(`${server.baseUrl}${endpoint}`, {
      method, body: JSON.stringify(body), headers: {
        authorization: `Bearer ${runtime.getApiToken()}`, 'content-type': 'application/json', origin: server.baseUrl,
      },
    });
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    return payload;
  };
  await request('/api/settings', { paused: true, danmakuMonitoringEnabled: true, enableCustomReplyBot: false });
  const pendingId = runtime.getPendingCloudSettings(accountKey).mutationId;
  requested.length = 0;
  const configuredAi = await request('/api/ai/config', { enabled: true, trigger: '小米', model: 'test-model',
    deepseekResponsesUrl: 'https://example.test/responses', deepseekApiKey: 'synthetic-key' }, 'PUT');
  assert.equal(configuredAi.data.hasDeepSeekApiKey, true, JSON.stringify(configuredAi));
  assert.equal(runtime.getSetting('danmakuMonitoringEnabled'), 'true');
  assert.deepEqual(requested, ['settings']);
  const aiCommands = runtime.getPendingCloudSettings(accountKey).values.menuCommands;
  assert.equal(aiCommands.length, 1);
  assert.ok(aiCommands[0].includes('小米'));
  assert.equal(runtime.getPendingCloudSettings(accountKey).mutationId, pendingId);
  assert.equal(runtime.getSetting('menuCommands'), undefined);
  assert.doesNotMatch(JSON.stringify(runtime.getCloudSettingsSnapshot()), /synthetic-key/);
  requested.length = 0;
  await request('/api/ai/config', { reasoningEnabled: true }, 'PUT');
  assert.deepEqual(requested, []);
  requested.length = 0;
  await request('/api/ai/config', { enabled: false }, 'PUT');
  assert.deepEqual(requested, ['settings']);
  assert.deepEqual(runtime.getCloudSettingsSnapshot().menuCommands, []);
  requested.length = 0;
  await request('/api/ai/config', { trigger: '小梨' }, 'PUT');
  assert.deepEqual(requested, []);
  const board = await request('/api/games/session', { game: 'gomoku', mode: 'multi' });
  assert.deepEqual(requested, []);
  await request('/api/games/session/move', { sessionId: board.data.sessionId, value: 'A1' });
  assert.deepEqual(requested, ['settings']);
  assert.equal(runtime.getCloudSettingsSnapshot().menuCommands.length, 1);
  requested.length = 0;
  await request('/api/games/session', { action: 'stop', sessionId: board.data.sessionId });
  assert.deepEqual(requested, ['settings']);
  assert.deepEqual(runtime.getPendingCloudSettings(accountKey).values.menuCommands, []);
  await request('/api/games/session', { game: 'draw-guess' });
  const fullProjection = drawGuess.publicDrawGuessState;
  let projections = 0;
  t.mock.method(drawGuess, 'publicDrawGuessState', (...args) => { projections++; return fullProjection(...args); });
  assert.deepEqual(runtime.getCloudSettingsSnapshot().menuCommands, []);
  assert.deepEqual(runtime.getPendingCloudSettings(accountKey).values.menuCommands, []);
  assert.equal(projections, 0, 'menu synchronization must not build the full game canvas or score table');
});
