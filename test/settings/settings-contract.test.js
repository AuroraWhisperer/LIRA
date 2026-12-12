'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createSettingsStore, DEFAULT_SETTINGS } = require('../../src/storage/settings-store');
const { routes } = require('../../src/server/routes/settings-routes');
const { createWeSingCapture } = require('../../src/music/wesing-capture');
const { createFixture: createWeSingCacheFixture } = require('../helpers/wesing-capture-fixture');

function fixture(t, options) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const store = createSettingsStore(db, options);
  const dirtyScopes = [];
  const context = {
    settings: {
      defaults: DEFAULT_SETTINGS,
      get: store.getSettings,
      set: store.setSetting,
      setMany: store.setSettings,
    },
    bilibili: { configure() {} },
    broadcastSnapshot() {},
    cloudSync: { request: (scope) => dirtyScopes.push(scope) },
    system: { getState: () => ({ settings: store.getSettings() }) },
  };
  async function post(body, query, headers) {
    const response = {
      writeHead(status) {
        this.status = status;
      },
      end(text) {
        this.payload = JSON.parse(text);
      },
    };
    await routes['POST /api/settings'](context, { body: async () => body, query, req: { headers } }, response);
    return response;
  }
  return { db, store, context, dirtyScopes, post };
}

test('desktop settings reject stale shared fields atomically and keep legacy patches compatible', async t => {
  const { post, store } = fixture(t);
  const base = store.getSettings();
  await post({ giftWishRibbonHeight: 81 });
  const conflict = await post({ giftWishRibbonHeight: 92, giftWishGap: 8,
    base: { giftWishRibbonHeight: base.giftWishRibbonHeight, giftWishGap: base.giftWishGap } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.payload.code, 'SETTINGS_CONFLICT');
  assert.equal(conflict.payload.data.settings.giftWishRibbonHeight, '81');
  assert.equal(store.getSettings().giftWishGap, base.giftWishGap, 'a rejected batch writes nothing');

  const merged = await post({ giftWishGap: 8, base: { giftWishGap: base.giftWishGap } });
  assert.equal(merged.status, 200);
  assert.equal(store.getSettings().giftWishRibbonHeight, '81');
  assert.equal(store.getSettings().giftWishGap, '8');
  assert.equal((await post({ giftWishRibbonHeight: 81,
    base: { giftWishRibbonHeight: base.giftWishRibbonHeight } })).status, 200, 'same target is already applied');
  assert.equal((await post({ giftWishRibbonHeight: 92, base: { giftWishRibbonHeight: '81' } })).status, 200);
  assert.equal(store.getSettings().giftWishRibbonHeight, '92');
  await post({ giftWishRibbonHeight: 83, inventedSetting: 'ignored' });
  assert.equal(store.getSettings().giftWishRibbonHeight, '83', 'old flat requests still save');
  assert.equal(Object.hasOwn(store.getSettings(), 'inventedSetting'), false);

  assert.equal((await post({ giftWishRibbonHeight: 90, base: {} })).status, 400);
  assert.equal((await post({ giftWishRibbonHeight: 90, base: { giftWishRibbonHeight: '83', inventedSetting: 'x' } })).status, 400);
  assert.equal((await post({ giftWishRibbonHeight: 'invalid', base: { giftWishRibbonHeight: '83' } })).status, 400);
  assert.equal(store.getSettings().giftWishRibbonHeight, '83');
});

test('the saved avatar belongs to one local settings store and stays out of cloud and overlay projections', async t => {
  const { serializeCloudSettings } = require('../../src/server/settings-contract');
  const { projectOverlayState } = require('../../src/server/overlay-projection');
  const first = fixture(t);
  const second = fixture(t);
  const { migrateTestSongDb } = require('../helpers/song-database');
  const thumbnail = require('../fixtures/account-avatar-thumbnail.json');
  migrateTestSongDb(first.db);
  migrateTestSongDb(second.db);
  first.store.setSetting('accountAvatar', thumbnail);
  const configure = t.mock.method(first.context.bilibili, 'configure');
  const broadcast = t.mock.method(first.context, 'broadcastSnapshot');
  const compact = new URLSearchParams('return=minimal');
  assert.deepEqual((await first.post({ accountAvatar: 'otter' }, compact)).payload, { ok: true });
  await first.post({ accountAvatar: 'otter' }, compact);
  assert.equal(configure.mock.callCount(), 0);
  assert.deepEqual(broadcast.mock.calls.map(call => call.arguments[0]), ['settings:account-avatar']);
  for (const invalid of ['https://example.test/face.jpg', 'data:image/webp;base64,YQ==', 'a'.repeat(32769)]) {
    assert.equal((await first.post({ accountAvatar: invalid })).status, 400);
  }
  const reopened = createSettingsStore(first.db).getSettings();
  assert.equal(reopened.accountAvatar, 'otter');
  assert.deepEqual(first.store.listAccountAvatarUploads().map(upload => upload.thumbnail), [thumbnail]);
  assert.ok(!JSON.stringify(reopened).includes(thumbnail), 'past uploads stay outside the settings snapshot');
  assert.deepEqual(second.store.listAccountAvatarUploads(), []);
  second.db.exec(`CREATE TRIGGER reject_upload BEFORE INSERT ON account_avatar_uploads
    BEGIN SELECT RAISE(ABORT, 'synthetic collection failure'); END`);
  await assert.rejects(second.post({ accountAvatar: thumbnail }), /synthetic collection failure/);
  assert.equal(createSettingsStore(second.db).getSettings().accountAvatar, 'fox');
  assert.deepEqual(first.dirtyScopes, []);
  assert.equal(Object.hasOwn(serializeCloudSettings(reopened), 'accountAvatar'), false);
  assert.equal(Object.hasOwn(projectOverlayState('queue', { settings: reopened }).settings, 'accountAvatar'), false);
});

test('a mixed avatar patch keeps normal settings publication even if only the avatar differs', async t => {
  const { post, context, dirtyScopes } = fixture(t);
  const configure = t.mock.method(context.bilibili, 'configure');
  const broadcast = t.mock.method(context, 'broadcastSnapshot');
  await post({ accountAvatar: 'cat', paused: false });
  assert.deepEqual(dirtyScopes, []);
  await post({ accountAvatar: 'panda', paused: true });
  assert.deepEqual(dirtyScopes, ['settings']);
  assert.deepEqual(configure.mock.calls.map(call => call.arguments[1].onlyIfNeeded), [false, false]);
  assert.deepEqual(broadcast.mock.calls.map(call => call.arguments[0]), ['settings', 'settings']);
});

test('only committed changes of the avatar key request a display read, including mixed and direct store writes', async t => {
  const projected = [];
  const { db, post, store } = fixture(t, { onAccountAvatarCommitted(read) {
    assert.equal(db.isTransaction, false);
    projected.push(read());
  } });
  await post({ openingEnabled: true });
  await post({ accountAvatar: 'invalid' });
  assert.deepEqual(projected, []);
  await post({ openingEnabled: false, accountAvatar: 'panda' });
  await post({ accountAvatar: 'panda' });
  await post({ openingEnabled: true, accountAvatar: 'panda' });
  assert.deepEqual(projected, ['panda']);
  store.setSetting('accountAvatar', 'otter');
  store.setSetting('accountAvatar', 'otter');
  db.exec(`CREATE TRIGGER reject_avatar BEFORE UPDATE ON settings WHEN NEW.key = 'accountAvatar'
    BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END`);
  assert.throws(() => store.setSettings({ accountAvatar: 'fox' }), /synthetic rollback/);
  assert.deepEqual(projected, ['panda', 'otter']);
});

test('saving the desktop update toggle can acknowledge the write without reading other state', async t => {
  const { post, store, context } = fixture(t);
  const state = t.mock.method(context.system, 'getState');
  const broadcast = t.mock.method(context, 'broadcastSnapshot');
  const compact = new URLSearchParams({ return: 'minimal' });
  assert.deepEqual((await post({ enableAutoUpdate: 'true' }, compact)).payload, { ok: true });
  assert.equal(store.getSettings().enableAutoUpdate, 'true');
  assert.equal(state.mock.callCount(), 0);
  assert.equal(broadcast.mock.callCount(), 1);
  assert.equal((await post({ enableAutoUpdate: 'false' })).payload.data.settings.enableAutoUpdate, 'false');
  assert.equal(state.mock.callCount(), 1);
});

test('an older update toggle reaching the store last cannot undo the newer durable choice', async t => {
  const { post, store, context } = fixture(t);
  const writer = 'f7512638-b321-4f80-8dea-99e362ace18e';
  const write = (n, enabled) => post({ enableAutoUpdate: enabled }, new URLSearchParams('return=minimal'), {
    'x-lira-update-edit': `${writer}/${n}`,
  });
  const broadcast = t.mock.method(context, 'broadcastSnapshot');
  await write(1, 'true');
  await write(3, 'true');
  await write(2, 'false');
  assert.equal(store.getSettings().enableAutoUpdate, 'true');
  assert.equal(broadcast.mock.callCount(), 1);

  const configure = t.mock.method(context.bilibili, 'configure');
  configure.mock.mockImplementationOnce(() => { throw new Error('monitoring read failed'); });
  await assert.rejects(write(5, 'false'), /monitoring read failed/);
  await write(4, 'true');
  assert.equal(store.getSettings().enableAutoUpdate, 'false');
  assert.equal(broadcast.mock.callCount(), 2);
});

test('saving an unchanged setting can recover a missing listener after its last automatic retry', async t => {
  const { createBilibiliRuntime } = require('../../src/server/bilibili-runtime');
  const { store, context, post } = fixture(t);
  store.setSettings({ roomId: '42', danmakuMonitoringEnabled: 'true' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  const start = t.mock.fn();
  const realtime = t.mock.fn();
  const runtime = createBilibiliRuntime({
    settingsStore: store, domainServices: {}, broadcastSnapshot() {},
    onRealtimeStatus: realtime, readRoomGuardCount: async () => null,
    buildClient: roomId => ({ roomId, start, stop() {} }),
  });
  t.after(() => runtime.stop());
  context.bilibili = runtime;
  let available = false;
  runtime.setAuthProvider({
    async getCookieHeader() {
      if (!available) throw new Error('temporary credential read fault');
      return '';
    },
    async getUid() { return 0; },
  });
  await assert.rejects(runtime.reconnect(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  for (const delay of [1000, 2000, 4000]) {
    t.mock.timers.tick(delay);
    await new Promise(resolve => setImmediate(resolve));
  }
  available = true;
  await post({ paused: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(start.mock.callCount(), 1);

  realtime.mock.resetCalls();
  await post({ paused: false });
  assert.equal(realtime.mock.callCount(), 0);
});

test('LIVE preferences persist locally and invalid values reject the entire settings patch', async t => {
  const { normalizeCloudSettingsSnapshot, serializeCloudSettings } = require('../../src/server/settings-contract');
  const f = fixture(t);
  const broadcast = t.mock.method(f.context, 'broadcastSnapshot');
  const initial = { queueLivePinMode: 'pin', queueLivePinModeConfigured: 'false' };
  const chosen = { queueLivePinMode: 'keep', queueLivePinModeConfigured: 'true' };
  const keys = Object.keys(chosen);
  assert.deepEqual(f.store.getSettings(keys), initial);
  assert.equal((await f.post(chosen)).status, 200);
  assert.deepEqual(createSettingsStore(f.db).getSettings(keys), chosen);
  for (const patch of [{ ...initial, queueLivePinMode: 'auto' }, { ...initial, queueLivePinModeConfigured: true }]) {
    assert.equal((await f.post(patch)).status, 400);
    assert.deepEqual(f.store.getSettings(keys), chosen);
  }
  const cloud = serializeCloudSettings(f.store.getSettings());
  const incoming = normalizeCloudSettingsSnapshot({ ...cloud, ...initial });
  assert.ok(keys.every(key => !Object.hasOwn(cloud, key)));
  assert.ok(keys.every(key => !Object.hasOwn(incoming, key)));
  assert.equal((await f.post(initial)).status, 200);
  assert.deepEqual(broadcast.mock.calls.map(call => call.arguments[0]), ['settings', 'settings']);
  assert.deepEqual(f.dirtyScopes, []);
});

test('queue notice colors persist locally and invalid colors reject the whole update', async t => {
  const f = fixture(t);
  assert.equal((await f.post({ queueRequestRequesterColor: '#2468AC', queueRequestSongColor: '#703050' })).status, 200);
  const restored = createSettingsStore(f.db).getSettings();
  assert.equal(restored.queueRequestRequesterColor, '#2468ac');
  assert.equal(restored.queueRequestSongColor, '#703050');
  assert.deepEqual(f.dirtyScopes, [], 'notice appearance stays local');
  assert.equal((await f.post({ queueRequestRequesterColor: '#112233', queueRequestSongColor: 'url(https://invalid.test)' })).status, 400);
  assert.equal(f.store.getSettings().queueRequestRequesterColor, '#2468ac', 'an invalid color must not partly save the patch');
});

test('shared canvas viewing settings persist locally and reject invalid batches without changing the other entry point', async t => {
  const f = fixture(t);
  assert.equal(f.store.getSettings().heartBoxCollectionBackgroundStyle, 'white');
  assert.equal((await f.post({ heartBoxCollectionShowRewards: false,
    heartBoxCollectionBackgroundStyle: 'sakura', liveRankingsRange: 'all' })).status, 200);
  const saved = createSettingsStore(f.db).getSettings();
  assert.equal(saved.heartBoxCollectionShowRewards, 'false');
  assert.equal(saved.heartBoxCollectionBackgroundStyle, 'sakura');
  assert.equal(saved.liveRankingsRange, 'all');
  assert.deepEqual(f.dirtyScopes, [], 'display settings stay local');
  for (const invalid of [{ liveRankingsRange: 'invalid' }, { heartBoxCollectionShowRewards: 'invalid' },
    { heartBoxCollectionBackgroundStyle: 'invalid' }]) {
    assert.equal((await f.post({ liveRankingsRange: 'nearby', ...invalid })).status, 400);
    assert.equal(f.store.getSettings().liveRankingsRange, 'all');
  }
});

test('basic and advanced lyrics save independently, restore presets and reject invalid combinations atomically', async t => {
  const f = fixture(t);
  assert.equal(f.store.getSettings().desktopLyricEnabled, 'true');
  assert.equal(f.store.getSettings().desktopLyricShowRoma, 'true', 'Existing settings keep romanization visible.');
  assert.equal(f.store.getSettings().advancedLyricEnabled, 'false');
  assert.equal(f.store.getSettings().advancedLyricWordProgress, 'false');
  assert.equal(f.store.getSettings().advancedLyricDialAdvance, 'phrase');
  assert.equal(f.store.getSettings().advancedLyricSubtitleGap, '1');
  const presets = [{ id: 'my-corners', name: '四角手记', settings: {
    advancedLyricLayout: 'corners', advancedLyricMaterial: 'marker', advancedLyricGlowEnabled: 'true',
    advancedLyricShowNextLine: 'true',
  } }];
  assert.equal((await f.post({ desktopLyricEnabled: true, advancedLyricEnabled: true,
    desktopLyricFontSize: '64', advancedLyricLayout: 'corners', advancedLyricGlowEnabled: true, advancedLyricHideUnsung: false,
    advancedLyricFontStyle: 'italic', advancedLyricLineHeight: 1.6, advancedLyricLetterSpacing: 0.6,
    advancedLyricDialRadius: 50, advancedLyricDialAdvance: 'line', advancedLyricTranslationScale: 1.35,
    advancedLyricSubtitleGap: 0,
    advancedLyricShadowAngle: -45, advancedLyricWordProgress: true,
    advancedLyricLayoutSequence: 'corners,arc,corners', advancedLyricSavedPresets: presets })).status, 200);
  assert.equal((await f.post({ desktopLyricEnabled: false, desktopLyricShowRoma: false })).status, 200);
  const saved = createSettingsStore(f.db).getSettings();
  assert.equal(saved.advancedLyricEnabled, 'true');
  assert.equal(saved.desktopLyricEnabled, 'false');
  assert.equal(saved.desktopLyricShowRoma, 'false');
  assert.equal(saved.desktopLyricShowTranslation, 'true', 'Romanization does not change the saved translation choice.');
  assert.equal(saved.desktopLyricFontSize, '64');
  assert.equal(saved.advancedLyricLayoutSequence, 'corners,arc');
  assert.equal(saved.advancedLyricHideUnsung, 'false');
  assert.equal(saved.advancedLyricWordProgress, 'true');
  assert.equal(saved.advancedLyricFontStyle, 'italic');
  assert.equal(saved.advancedLyricLineHeight, '1.6');
  assert.equal(saved.advancedLyricLetterSpacing, '0.6');
  assert.equal(saved.advancedLyricDialRadius, '50');
  assert.equal(saved.advancedLyricDialAdvance, 'line');
  assert.equal(saved.advancedLyricTranslationScale, '1.35');
  assert.equal(saved.advancedLyricSubtitleGap, '0');
  assert.equal(saved.advancedLyricShadowAngle, '-45');
  const restored = JSON.parse(saved.advancedLyricSavedPresets)[0];
  assert.equal(restored.name, '四角手记');
  assert.equal(restored.settings.advancedLyricLayout, 'corners');
  assert.equal(restored.settings.advancedLyricGlowEnabled, 'true');
  assert.equal(restored.settings.advancedLyricHideUnsung, 'true', 'old presets inherit timed reveal without rejecting their legacy next-line key');
  assert.equal(restored.settings.advancedLyricWordProgress, 'false', 'old presets use whole-glyph fill unless progress is enabled');
  assert.equal(restored.settings.advancedLyricFontStyle, 'normal', 'old presets keep their original upright text');
  assert.equal(restored.settings.advancedLyricLineHeight, '1.2', 'old presets retain the previous line spacing');
  assert.equal(restored.settings.advancedLyricDialRadius, '42');
  assert.equal(restored.settings.advancedLyricDialAdvance, 'phrase');
  assert.equal(restored.settings.advancedLyricTranslationScale, '1', 'old presets keep the layout’s original translation size');
  assert.equal(restored.settings.advancedLyricSubtitleGap, '1');
  assert.equal((await f.post({ advancedLyricSavedPresets: [{ ...presets[0], settings: {
    advancedLyricHideUnsung: false, advancedLyricFontStyle: 'italic', advancedLyricHighlightOpacity: 0.35, advancedLyricWordProgress: true,
    advancedLyricDialRadius: 28, advancedLyricDialAdvance: 'line', advancedLyricTranslationScale: 0.65,
    advancedLyricSubtitleGap: 2.3,
  } }] })).status, 200);
  const updatedPreset = JSON.parse(f.store.getSettings().advancedLyricSavedPresets)[0];
  assert.equal(updatedPreset.settings.advancedLyricHideUnsung, 'false');
  assert.equal(updatedPreset.settings.advancedLyricWordProgress, 'true');
  assert.equal(updatedPreset.settings.advancedLyricFontStyle, 'italic');
  assert.equal(updatedPreset.settings.advancedLyricHighlightOpacity, '0.35');
  assert.equal(updatedPreset.settings.advancedLyricDialRadius, '28');
  assert.equal(updatedPreset.settings.advancedLyricDialAdvance, 'line');
  assert.equal(updatedPreset.settings.advancedLyricTranslationScale, '0.65');
  assert.equal(updatedPreset.settings.advancedLyricSubtitleGap, '2.3');
  assert.equal(Object.hasOwn(restored.settings, 'desktopLyricEnabled'), false);
  assert.deepEqual(f.dirtyScopes, [], 'visual changes stay local and do not start a cloud settings sync');
  assert.equal((await f.post({ advancedLyricLayout: 'type-impact', advancedLyricLayoutSequence: 'phrase-flow,corner-relay,type-impact' })).status, 200);
  assert.equal(createSettingsStore(f.db).getSettings().advancedLyricLayout, 'type-impact');

  for (const patch of [
    { advancedLyricLayoutSequence: 'corners,unknown' },
    { advancedLyricFontSize: Infinity },
    { advancedLyricFontStyle: 'oblique' },
    { advancedLyricHighlightOpacity: 1.1 },
    { advancedLyricDialRadius: 51 },
    { advancedLyricDialAdvance: 'beat' },
    { advancedLyricTranslationScale: 1.23 },
    { advancedLyricSubtitleGap: 0.15 },
    { advancedLyricEnabled: 'yes' },
    { advancedLyricSavedPresets: [{ ...presets[0], settings: { desktopLyricEnabled: false } }] },
  ]) {
    assert.equal((await f.post({ ...patch, desktopLyricEnabled: true })).status, 400);
    assert.equal(f.store.getSettings().desktopLyricEnabled, 'false', 'an invalid visual patch must not partly enable output');
  }
});

test('selected settings stay isolated and current without exposing internal account keys', (t) => {
  const { store } = fixture(t);
  store.prepareCloudRoomAccount('projection-test');
  const keys = ['enableCustomReplyBot', 'customReplyRules', 'cloudRoomAccountKey'];
  const selected = store.getSettings(keys);
  assert.deepEqual(Object.keys(selected), ['enableCustomReplyBot', 'customReplyRules']);
  selected.enableCustomReplyBot = 'caller-edit';
  assert.notEqual(store.getSettings(keys).enableCustomReplyBot, 'caller-edit');

  store.setSettings({ enableCustomReplyBot: 'true', customReplyRules: '[{"keyword":"test","reply":"reply"}]' });
  const updated = store.getSettings(keys);
  assert.equal(updated.enableCustomReplyBot, 'true');
  assert.equal(updated.customReplyRules, store.getSettings().customReplyRules);
  store.setSetting('enableCustomReplyBot', 'false');
  assert.equal(store.getSettings(keys).enableCustomReplyBot, 'false');
  assert.equal(Object.hasOwn(store.getSettings(), 'cloudRoomAccountKey'), false);
});

test('new request controls default to no additional restrictions and synchronize optional values', async (t) => {
  const f = fixture(t);
  const { SONG_REQUEST_CONTROL_DEFAULTS, SONG_REQUEST_CONTROL_KEYS } = require('../../src/shared/song-request-settings');
  const { serializeCloudSettings, normalizeCloudSettingsSnapshot } = require('../../src/server/settings-contract');
  assert.equal(f.store.getSettings().scSongRequestEnabled, 'true');
  assert.equal(f.store.getSettings().songRequestCancelEnabled, 'true');
  assert.equal(f.store.getSettings().songRequestRequireSpace, 'false');
  for (const [key, value] of Object.entries(SONG_REQUEST_CONTROL_DEFAULTS)) {
    assert.equal(f.store.getSettings()[key], value);
  }
  const patch = {
    scSongRequestEnabled: false,
    songRequestCancelEnabled: false,
    songRequestNumberEnabled: true,
    songRequestRequireSpace: true,
    songRequestMatchMode: 'prefix',
    userQueueLimit: ' 02 ', userCooldownCaptainSeconds: '', userCooldownAdmiralSeconds: 0,
    userDailyLimit: '', userDailyCaptainLimit: 3, userDailyAdmiralLimit: 5, userDailyGovernorLimit: 10,
    userCooldownGovernorSeconds: '0030', songRequestMinMedalLevel: 5, songRequestGuardLevel: 3,
    songRequestGuardMedalBypass: true,
    songRequestUserBlacklist: [{ uid: '123', name: ' 测试用户 ', expiresAt: 0 }],
  };
  assert.equal((await f.post(patch)).status, 200);
  assert.deepEqual(f.dirtyScopes, ['settings']);
  const saved = createSettingsStore(f.db).getSettings();
  const cloud = serializeCloudSettings(saved);
  assert.deepEqual(Object.fromEntries(SONG_REQUEST_CONTROL_KEYS.map((key) => [key, cloud[key]])), {
    ...patch, userQueueLimit: 2, userCooldownGovernorSeconds: 30,
    songRequestUserBlacklist: [{ uid: '123', name: '测试用户', expiresAt: 0 }],
  });
  assert.equal(normalizeCloudSettingsSnapshot(cloud).userCooldownCaptainSeconds, '');
  assert.equal(normalizeCloudSettingsSnapshot(cloud).userCooldownAdmiralSeconds, '0');
  assert.equal(saved.scSongRequestEnabled, 'false');
  assert.equal(saved.songRequestCancelEnabled, 'false');
  assert.equal(normalizeCloudSettingsSnapshot(cloud).songRequestNumberEnabled, 'true');
  assert.equal(saved.songRequestRequireSpace, 'true');
  assert.equal(saved.songRequestMatchMode, 'prefix');
  assert.equal(normalizeCloudSettingsSnapshot(cloud).songRequestMatchMode, 'prefix');
  assert.equal(normalizeCloudSettingsSnapshot(cloud).songRequestCancelEnabled, 'false');
  assert.equal(normalizeCloudSettingsSnapshot(cloud).scSongRequestEnabled, 'false');
  for (const key of SONG_REQUEST_CONTROL_KEYS) delete cloud[key];
  f.store.setSettings(normalizeCloudSettingsSnapshot(cloud));
  for (const key of SONG_REQUEST_CONTROL_KEYS) assert.equal(f.store.getSettings()[key], saved[key]);
  assert.equal((await f.post(SONG_REQUEST_CONTROL_DEFAULTS)).status, 200);
  for (const [key, value] of Object.entries(SONG_REQUEST_CONTROL_DEFAULTS)) assert.equal(f.store.getSettings()[key], value);
});

test('request control limits reject invalid batches without saving or requesting sync', async (t) => {
  const f = fixture(t);
  const cases = {
    scSongRequestEnabled: ['TRUE'],
    songRequestCancelEnabled: [' false '],
    songRequestRequireSpace: [null],
    songRequestMatchMode: [null, [], {}, true, 1, '', ' prefix ', 'PREFIX', 'contains'],
    userQueueLimit: [-1, 301, '', ' ', true, null, [], {}, 1.5, '1e2'],
    userCooldownCaptainSeconds: [-1, 3601, ' ', null, [], false, 0.5],
    userCooldownAdmiralSeconds: [-1, 'NaN'],
    userCooldownGovernorSeconds: [3601, '1e2'],
    userDailyLimit: [-1, 301, ' ', null, true, [], 1.5, '1e2'],
    songRequestMinMedalLevel: [-1, 101, '', true],
    songRequestGuardLevel: [-1, 4, 'captain', true],
    songRequestGuardMedalBypass: [2],
  };
  for (const [key, values] of Object.entries(cases)) {
    for (const value of values) {
      assert.equal((await f.post({ paused: true, [key]: value })).status, 400, `${key}: ${JSON.stringify(value)}`);
      assert.equal(f.store.getSettings().paused, 'false');
    }
  }
  assert.deepEqual(f.dirtyScopes, []);
});

test('clearing request intervals and daily limits saves unlimited values and survives cloud round trips', async (t) => {
  const f = fixture(t);
  const { serializeCloudSettings, normalizeCloudSettingsSnapshot } = require('../../src/server/settings-contract');
  const keys = ['userCooldownSeconds', 'userCooldownCaptainSeconds', 'userCooldownAdmiralSeconds', 'userCooldownGovernorSeconds',
    'userDailyLimit', 'userDailyCaptainLimit', 'userDailyAdmiralLimit', 'userDailyGovernorLimit'];
  assert.equal((await f.post(Object.fromEntries(keys.map((key) => [key, 3])))).status, 200);
  assert.equal((await f.post(Object.fromEntries(keys.map((key) => [key, ''])))).status, 200);
  const restored = normalizeCloudSettingsSnapshot(serializeCloudSettings(createSettingsStore(f.db).getSettings()));
  for (const key of keys) assert.equal(restored[key], key === 'userCooldownSeconds' ? '0' : '');
});

test('user blacklist validates stable IDs and deadlines', async (t) => {
  const f = fixture(t);
  const valid = [{ uid: '123' }, { uid: '9999999999999999999999999', name: '🎵'.repeat(80), expiresAt: 253402300799999 }];
  assert.equal((await f.post({ songRequestUserBlacklist: JSON.stringify(valid) })).status, 200);
  const saved = f.store.getSettings().songRequestUserBlacklist;
  assert.deepEqual(JSON.parse(saved)[0], { uid: '123', name: '', expiresAt: 0 });
  for (const value of [null, {}, 'bad json', [null], [{ uid: 123 }], [{ uid: '0' }], [{ uid: ' 123' }],
    [{ uid: '123', name: null }], [{ uid: '123', name: '🎵'.repeat(81) }], [{ uid: '123', expiresAt: '0' }],
    [{ uid: '123', expiresAt: -1 }], [{ uid: '123', expiresAt: 1.5 }], [{ uid: '123', expiresAt: 253402300800000 }],
    [{ uid: '123', extra: true }], [{ uid: '123' }, { uid: '123', name: '改名' }],
    Array.from({ length: 201 }, (_, i) => ({ uid: String(i + 1) }))]) {
    assert.equal((await f.post({ paused: true, songRequestUserBlacklist: value })).status, 400);
    assert.equal(f.store.getSettings().paused, 'false');
    assert.equal(f.store.getSettings().songRequestUserBlacklist, saved);
  }
});

test('guard priority is opt-in, validates atomically and preserves its value with old cloud snapshots', async (t) => {
  const f = fixture(t);
  assert.equal(f.store.getSettings().guardPriorityEnabled, 'false');
  for (const value of [null, [], {}, 'yes', 2]) {
    assert.equal((await f.post({ paused: true, guardPriorityEnabled: value })).status, 400);
    assert.equal(f.store.getSettings().paused, 'false');
  }
  assert.equal((await f.post({ guardPriorityEnabled: true })).status, 200);
  assert.deepEqual(f.dirtyScopes, ['settings']);
  const { serializeCloudSettings, normalizeCloudSettingsSnapshot } = require('../../src/server/settings-contract');
  const saved = createSettingsStore(f.db).getSettings();
  const cloud = serializeCloudSettings(saved);
  assert.equal(cloud.guardPriorityEnabled, true);
  assert.equal(normalizeCloudSettingsSnapshot(cloud).guardPriorityEnabled, 'true');
  delete cloud.guardPriorityEnabled;
  f.store.setSettings(normalizeCloudSettingsSnapshot(cloud));
  assert.equal(f.store.getSettings().guardPriorityEnabled, 'true');
});

test('song cooldown settings validate atomically, synchronize and survive reopening', async (t) => {
  const f = fixture(t);
  assert.equal(f.store.getSettings().songCooldownMode, 'off');
  assert.equal(f.store.getSettings().songCooldownValue, '1');
  for (const body of [{ songCooldownMode: 'week' }, ...[0, 1000, 1.5, true, null, [], '', '1e2'].map(
    (value) => ({ songCooldownValue: value }))]) {
    assert.equal((await f.post({ paused: true, ...body })).status, 400);
    assert.equal(f.store.getSettings().paused, 'false');
  }
  assert.deepEqual(f.dirtyScopes, []);
  assert.equal((await f.post({ songCooldownMode: 'days', songCooldownValue: ' 02 ' })).status, 200);
  assert.deepEqual(f.dirtyScopes, ['settings']);
  const reopened = createSettingsStore(f.db).getSettings();
  assert.equal(reopened.songCooldownMode, 'days');
  assert.equal(reopened.songCooldownValue, '2');
  const { serializeCloudSettings, normalizeCloudSettingsSnapshot } = require('../../src/server/settings-contract');
  const cloud = serializeCloudSettings(reopened);
  assert.equal(cloud.songCooldownValue, 2);
  assert.equal(normalizeCloudSettingsSnapshot(cloud).songCooldownMode, 'days');
  delete cloud.songCooldownMode;
  delete cloud.songCooldownValue;
  f.store.setSettings(normalizeCloudSettingsSnapshot(cloud));
  assert.equal(f.store.getSettings().songCooldownValue, '2', 'old servers must not erase locally saved cooldown');
});

test('room revision follows committed changes without persisting or counting unrelated writes', async (t) => {
  const { db, store, post } = fixture(t);
  assert.equal(store.getRoomRevision(), 0);
  store.setSettings({ roomId: '100', paused: 'true' });
  assert.equal(store.getRoomRevision(), 1);
  store.setSetting('roomId', '100');
  store.setSettings({ paused: 'false' });
  await post({ roomId: 'https://live.bilibili.com/100' });
  assert.equal(store.getRoomRevision(), 1);
  store.setSettings({ roomId: '200' }, { syncPending: false });
  store.setSetting('roomId', '100');
  assert.equal(store.getRoomRevision(), 3);

  db.exec("CREATE TEMP TRIGGER reject_room_update BEFORE UPDATE ON settings WHEN NEW.key = 'roomId' BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END");
  assert.throws(() => store.setSettings({ roomId: '200' }), /synthetic write failure/);
  assert.throws(() => store.prepareCloudRoomAccount('first'), /synthetic write failure/);
  assert.equal(store.getSettings().roomId, '100');
  assert.equal(store.getRoomRevision(), 3);
  db.exec('DROP TRIGGER reject_room_update');
  store.prepareCloudRoomAccount('first');
  assert.equal(store.getRoomRevision(), 4);
  store.prepareCloudRoomAccount('second');
  store.prepareCloudRoomAccount('second');
  assert.equal(store.getRoomRevision(), 4, 'ownership changes with an already empty room do not change the room');
  assert.equal(createSettingsStore(db).getRoomRevision(), 0, 'the revision only belongs to this process instance');
  assert.equal(Object.hasOwn(store.getSettings(), 'roomRevision'), false);
});

test('heart box display settings persist optional multiplier, zero remaining and independent visibility', async t => {
  const f = fixture(t);
  assert.equal((await f.post({ blindboxCastleMultiplier: '1.25', blindboxCastlesRemaining: 0,
    blindboxShowCastlesRemaining: true, blindboxShowOpenedSinceCastle: true,
    blindboxCompact: true, blindboxAutoPages: false })).status, 200);
  const saved = createSettingsStore(f.db).getSettings();
  assert.equal(saved.blindboxCastleMultiplier, '1.25');
  assert.equal(saved.blindboxCastlesRemaining, '0');
  assert.equal(saved.blindboxShowCastlesRemaining, 'true');
  assert.equal(saved.blindboxCompact, 'true');
  assert.equal(saved.blindboxAutoPages, 'false');
  for (const key of ['blindboxCompact', 'blindboxAutoPages']) assert.equal((await f.post({ [key]: 'yes' })).status, 400);
  for (const value of [-1, 0, 1001, 'NaN', true, '0.001']) {
    assert.equal((await f.post({ blindboxCastleMultiplier: value })).status, 400);
  }
  for (const value of [-1, 1.5, 100000, '', false]) {
    assert.equal((await f.post({ blindboxCastlesRemaining: value })).status, 400);
  }
  assert.equal((await f.post({ blindboxCastleMultiplier: '', blindboxShowCastlesRemaining: false })).status, 200);
  assert.equal(f.store.getSettings().blindboxCastleMultiplier, '');
});

test('blindbox style validates allowed presets locally and rejects invalid values atomically', async t => {
  const f = fixture(t);
  assert.equal(f.store.getSettings().blindboxStyle, 'classic');
  for (const style of ['podium', 'castle', 'classic']) {
    assert.equal((await f.post({ blindboxStyle: style })).status, 200, style);
    assert.equal(createSettingsStore(f.db).getSettings().blindboxStyle, style);
  }
  assert.deepEqual(f.dirtyScopes, [], 'blindbox style stays local');
  for (const invalid of ['unknown', '', 'CLASSIC', null]) {
    assert.equal((await f.post({ blindboxCompact: true, blindboxStyle: invalid })).status, 400, JSON.stringify(invalid));
    assert.equal(f.store.getSettings().blindboxStyle, 'classic');
    assert.equal(f.store.getSettings().blindboxCompact, 'false');
  }
});

test('invalid setting batches do not commit earlier valid fields', async (t) => {
  const f = fixture(t);
  const result = await f.post({
    paused: true,
    danmakuFullscreenDurationSeconds: 1,
  });
  assert.equal(result.status, 400);
  assert.equal(f.store.getSettings().paused, 'false');
  assert.deepEqual(f.dirtyScopes, []);
});

test('clock moon settings persist atomically across reopening', async (t) => {
  const f = fixture(t);
  assert.equal((await f.post({ clockMoonMode: 'auto', clockMoonIntervalSeconds: 7 })).status, 200);
  const reopened = createSettingsStore(f.db).getSettings();
  assert.equal(reopened.clockMoonMode, 'auto');
  assert.equal(reopened.clockMoonIntervalSeconds, '7');
  for (const value of [0, 1.5, 86401]) {
    assert.equal((await f.post({ clockMoonMode: 'dark', clockMoonIntervalSeconds: value })).status, 400);
    assert.equal(f.store.getSettings().clockMoonMode, 'auto');
    assert.equal(f.store.getSettings().clockMoonIntervalSeconds, '7');
  }
  for (const value of [1, 86400]) assert.equal((await f.post({ clockMoonIntervalSeconds: value })).status, 200);
});

test('clock style profiles migrate desktop values, isolate styles, and validate legacy and profile writes atomically', async t => {
  const f = fixture(t);
  const { getClockConfig } = require('../../src/server/clock-contract');
  f.store.setSettings({ clockLabel: '已有客户端文案', clockShowDate: 'false' });
  const first = getClockConfig(f.store.getSettings());
  assert.equal(first.styleOptions.peach.label, '已有客户端文案');
  assert.equal(first.styleOptions.flip.showDate, false);
  const options = structuredClone(first.styleOptions);
  options.flip.flipTextColor = '#abcdef';
  assert.equal((await f.post({ clockStyleOptions: JSON.stringify(options) })).status, 200);
  assert.equal((await f.post({ clockStyle: 'peach', clockLabel: '旧入口写入' })).status, 200);
  let config = getClockConfig(createSettingsStore(f.db).getSettings());
  assert.equal(config.styleOptions.peach.label, '旧入口写入');
  assert.equal(config.styleOptions.flip.label, '已有客户端文案');
  assert.equal(config.styleOptions.flip.flipTextColor, '#abcdef');
  assert.equal((await f.post({ clockStyle: 'flip' })).status, 200);
  config = getClockConfig(f.store.getSettings());
  assert.equal(config.label, '已有客户端文案');
  assert.equal(config.flipTextColor, '#abcdef');
  for (const invalid of [{ flip: { extra: true } }, { unknown: {} }, { flip: { showDate: 'invalid' } }, null]) {
    assert.equal((await f.post({ clockLabel: '不应写入', clockStyleOptions: JSON.stringify(invalid) })).status, 400);
    assert.equal(f.store.getSettings().clockLabel, '旧入口写入');
  }
});

test('song request blacklist persists normalized lines locally and can be cleared', async (t) => {
  const f = fixture(t);
  assert.equal(f.store.getSettings().songRequestBlacklist, '');
  assert.equal((await f.post({ songRequestBlacklist: ' 78 \r\n\n不要唱\r78\r\n hello   world ' })).status, 200);
  assert.equal(createSettingsStore(f.db).getSettings().songRequestBlacklist, '78\n不要唱\nhello world');
  assert.deepEqual(f.dirtyScopes, []);
  for (const invalid of [78, ['78'], null, { word: '78' }]) {
    assert.equal((await f.post({ paused: true, songRequestBlacklist: invalid })).status, 400);
    assert.equal(f.store.getSettings().paused, 'false');
    assert.equal(f.store.getSettings().songRequestBlacklist, '78\n不要唱\nhello world');
  }
  assert.equal((await f.post({ songRequestBlacklist: ' \r\n ' })).status, 200);
  assert.equal(createSettingsStore(f.db).getSettings().songRequestBlacklist, '');
});

test('interaction appearance persists, preserves saved values on reinitialization and rejects invalid batches atomically', async (t) => {
  const f = fixture(t);
  const result = await f.post({
    interactionOverlayTitle: '  今晚唱什么  ',
    interactionBarColor: '#CDEFEA',
    interactionBackgroundOpacity: 0,
    interactionRatingRules: '弹幕评分\r\n仅发整数\n\n取最后一次',
    interactionOverallOpacity: 65,
    interactionFontSize: 24,
    interactionCornerRadius: 0,
    interactionShowStatus: false,
    interactionShowParticipants: 'false',
  });
  assert.equal(result.status, 200);
  const reloaded = createSettingsStore(f.db).getSettings();
  assert.equal(reloaded.interactionOverlayTitle, '今晚唱什么');
  assert.equal(reloaded.interactionBarColor, '#cdefea');
  assert.equal(reloaded.interactionBackgroundOpacity, '0');
  assert.equal(reloaded.interactionRatingRules, '弹幕评分\n仅发整数\n\n取最后一次');
  assert.equal(reloaded.interactionOverallOpacity, '65');
  assert.equal(reloaded.interactionFontSize, '24');
  assert.equal(reloaded.interactionCornerRadius, '0');
  assert.equal(reloaded.interactionShowStatus, 'false');
  assert.equal(reloaded.interactionShowParticipants, 'false');
  for (const invalid of [
    { interactionBarColor: 'red' },
    { interactionBackgroundOpacity: 101 },
    { interactionOverlayHint: '长'.repeat(81) },
    { interactionRatingRules: ['非法类型'] },
    { interactionOverallOpacity: -1 },
    { interactionFontSize: 25 },
    { interactionCornerRadius: 33 },
    { interactionShowStatus: 'yes' },
    { interactionShowParticipants: 1 },
  ]) {
    assert.equal((await f.post({ interactionOverlayTitle: '不得保存', ...invalid })).status, 400);
    assert.equal(f.store.getSettings().interactionOverlayTitle, '今晚唱什么');
  }
  assert.deepEqual(f.dirtyScopes, []);
  assert.equal((await f.post({ interactionOverlayTitle: '', interactionRatingRules: '' })).status, 200);
  assert.equal(createSettingsStore(f.db).getSettings().interactionOverlayTitle, '');
  assert.equal(createSettingsStore(f.db).getSettings().interactionRatingRules, '');
});

test('only changed synchronized settings request a cloud upload', async (t) => {
  const f = fixture(t);
  assert.equal((await f.post({ themeOpacity: '0.8' })).status, 200);
  assert.deepEqual(f.dirtyScopes, []);
  await f.post({ paused: 'false' });
  assert.deepEqual(f.dirtyScopes, []);
  await f.post({ paused: true });
  assert.deepEqual(f.dirtyScopes, ['settings']);
});

test('local settings enforce synchronized integer and boolean contracts', async (t) => {
  const f = fixture(t);
  for (const body of [
    { queueLimit: 0 },
    { queueLimit: 301 },
    { queueLimit: 1.5 },
    { userCooldownSeconds: -1 },
    { userCooldownSeconds: 3601 },
    { queueLimit: [50] },
    { userCooldownSeconds: null },
    { userCooldownSeconds: [] },
    { userCooldownSeconds: false },
    { queueLimit: '1e2' },
    { queueLimit: '0x32' },
    { queueLimit: '50.0' },
    { paused: 'sometimes' },
  ])
    assert.equal((await f.post(body)).status, 400, JSON.stringify(body));
  assert.equal((await f.post({ queueLimit: '300', userCooldownSeconds: 3600, paused: 1 })).status, 200);
  assert.equal(f.store.getSettings().paused, 'true');
  assert.equal((await f.post({ queueLimit: ' 050 ', userCooldownSeconds: '00' })).status, 200);
});

test('settings store rolls back a failed batch without invalidating the cached state', (t) => {
  const f = fixture(t);
  const before = f.store.getSettings();
  f.db.exec(
    "CREATE TRIGGER fail_theme BEFORE UPDATE ON settings WHEN NEW.key = 'themeOpacity' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
  );
  assert.throws(() => f.store.setSettings({ paused: 'true', themeOpacity: '0.8' }), /fixture failure/);
  assert.deepEqual(f.store.getSettings(), before);
  assert.equal(f.db.prepare("SELECT value FROM settings WHERE key = 'paused'").get().value, 'false');
});

test('invalid WeSing settings do not commit other fields in a batch', async (t) => {
  const f = fixture(t);
  for (const values of [
    { weSingCachePath: 'relative/WeSingCache' },
    { weSingCachePath: path.join(os.tmpdir(), 'wrong-name') },
    { weSingLyricOffsetMs: 3001 },
    { weSingLyricOffsetMs: 'invalid-offset' },
  ]) {
    const before = f.store.getSettings();
    const response = await f.post({ paused: true, ...values });
    assert.equal(response.status, 400);
    assert.deepEqual(f.store.getSettings(), before);
    assert.deepEqual(f.dirtyScopes, []);
  }
});

test('failed settings transactions do not apply prepared WeSing configuration', async (t) => {
  const f = fixture(t);
  const { root, cachePath: nextCachePath } = createWeSingCacheFixture();
  const previousCachePath = path.join(root, 'previous', 'WeSingCache');
  f.store.setSettings({ weSingCachePath: previousCachePath, weSingLyricOffsetMs: '0' });
  const capture = createWeSingCapture({ cachePath: previousCachePath, platform: 'win32' });
  t.after(() => {
    capture.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  f.context.weSing = { prepareConfiguration: capture.prepareConfiguration };
  f.db.exec(
    "CREATE TRIGGER fail_wesing BEFORE UPDATE ON settings WHEN NEW.key = 'weSingLyricOffsetMs' BEGIN SELECT RAISE(ABORT, 'fixture setting failure'); END",
  );
  const before = f.store.getSettings();
  await assert.rejects(
    f.post({
      weSingCachePath: nextCachePath,
      weSingLyricOffsetMs: 250,
      paused: true,
    }),
    /fixture setting failure/,
  );
  assert.deepEqual(f.store.getSettings(), before);
  assert.equal(capture.getStatus().cachePath, previousCachePath);
  assert.equal(capture.getStatus().lyricOffsetMs, 0);
  assert.deepEqual(f.dirtyScopes, []);
});
