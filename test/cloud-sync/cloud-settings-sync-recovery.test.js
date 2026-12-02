'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { openSqliteDatabase } = require('../../src/storage/database');
const { SONG_SCHEMA } = require('../../src/storage/schema');
const { createSettingsStore } = require('../../src/storage/settings-store');
const { DEFAULT_SETTINGS } = require('../../src/storage/settings-defaults');
const { createCloudSyncRuntime } = require('../../src/server/cloud-sync-runtime');
const { serializeCloudSettings } = require('../../src/server/settings-contract');
const { createFixture } = require('../helpers/cloud-sync-controller-fixture');

test('same revision restores the confirmed mapping after authorization resumes, respecting pending edits and account changes', async (t) => {
  let revision = 8, count = 4, identity = 1, pending = null;
  let applied = 0;
  const settings = { ...DEFAULT_SETTINGS };
  const published = [];
  const projection = createCloudSyncRuntime({
    getSettingsStore: () => ({ getSettings: () => settings, setSettings: patch => Object.assign(settings, patch) }),
    getBilibiliRuntime: () => ({ configure() { applied++; } }),
    getAiConfig: () => ({}), getGameSession: () => null, getInteractionSession: () => null,
    isActive: () => true,
    broadcastSnapshot(reason) {
      assert.equal(reason, 'cloud:settings');
      published.push([settings.roomId, projection.getBlindBoxMappingState()?.customCount ?? null]);
    },
  });
  const mapping = projection.getBlindBoxMappingState;
  const fixture = createFixture({
    licenseManager: {
      getCloudSyncIdentity: () => ({ accountName: `fixture-${identity}`, streamerId: identity }),
      getCloudState: async () => ({
        settings: { initialized: true, revision, values: { ...serializeCloudSettings(settings), roomId: String(identity * 111) },
          blindBoxMapping: { mode: 'v2', applied: true, customCount: count, settingsRevision: revision } },
        songs: { initialized: true, revision: 1 }, bilibili: { initialized: true, revision: 1 },
      }),
      updateCloudSettings: async () => { throw new Error('synthetic pending upload'); },
    },
    runtime: { applyCloudSettingsSnapshot: projection.applyCloudSettingsSnapshot,
      setBlindBoxMappingState: projection.setBlindBoxMappingState, getPendingCloudSettings: () => pending },
  });
  t.after(() => fixture.controller.dispose());
  await fixture.controller.start();
  assert.equal(mapping().customCount, 4);
  assert.deepEqual(published, [['111', 4]], 'the first settings broadcast already carries its mapping');
  assert.equal(applied, 1);
  fixture.emitState('offline');
  assert.equal(mapping(), null);
  revision = 7;
  fixture.emitState('authorized');
  await fixture.controller.whenIdle();
  assert.equal(mapping(), null);
  revision = 8;
  await fixture.controller.syncNow();
  assert.equal(mapping()?.customCount, 4);
  await fixture.controller.syncNow();
  assert.deepEqual(published.splice(0), [['111', 4], ['111', null], ['111', 4]]);
  count = 6;
  await fixture.controller.syncNow();
  await fixture.controller.syncNow();
  assert.deepEqual(published.splice(0), [['111', 6]], 'a mapping-only change publishes once');
  assert.equal(applied, 1, 'same revision only publishes the server summary');
  pending = { mutationId: 'editing', values: { giftBlindBoxConfig: [] } };
  count = 9;
  await fixture.controller.syncNow();
  assert.equal(mapping().customCount, 6);
  fixture.emitState('offline');
  pending = null;
  identity = 2;
  revision = 1;
  count = 2;
  fixture.emitState('authorized');
  await fixture.controller.whenIdle();
  assert.equal(mapping().customCount, 2);
  assert.deepEqual(published, [['111', null], ['222', 2]]);
  assert.equal(applied, 2);
});

function fixture(t, getGameSession) {
  const root = path.resolve(__dirname, '../../tmp');
  fs.mkdirSync(root, { recursive: true });
  const directory = fs.mkdtempSync(path.join(root, 'settings-recovery-'));
  const file = path.join(directory, 'settings.sqlite');
  let db;
  let settings;
  let active;
  let projection;
  let identity = { accountName: 'first', streamerId: 1 };
  let upload = async () => {};
  let read = async () => {};
  const cloud = new Map();
  const uploads = [];
  const key = () => JSON.stringify(['https://api.example.test', identity.accountName, identity.streamerId]);
  function cloudState() {
    if (!cloud.has(key())) cloud.set(key(), {
      revision: 1,
      values: { ...serializeCloudSettings(settings.getDefaultSettings()), roomId: '123', queueLimit: 50,
        giftAutoThanksEnabled: false, giftStatsQueryEnabled: false },
    });
    return cloud.get(key());
  }
  function open() {
    // Production pragmas (WAL, synchronous NORMAL): the 243 default-setting inserts otherwise fsync one by one.
    db = openSqliteDatabase(file);
    db.exec(SONG_SCHEMA);
    settings = createSettingsStore(db);
    const cloudRuntime = createCloudSyncRuntime({
      getSettingsStore: () => settings, getBilibiliRuntime: () => ({ configure() {} }), getAiConfig: () => ({}),
      getGameSession: getGameSession || (() => null), getInteractionSession: () => null,
      isActive: () => true, broadcastSnapshot() {},
    });
    if (getGameSession) projection = cloudRuntime;
    active = createFixture({
      licenseManager: {
        getCloudSyncIdentity: () => identity,
        ...(projection ? {} : { watchCloudStateChangesInternal: undefined }),
        getCloudState: async () => { await read(); return ({
          settings: { initialized: true, ...cloudState() },
          songs: { initialized: true, revision: 1 },
          bilibili: { initialized: false, revision: 0 },
        }); },
        async updateCloudSettings(values) {
          const account = key();
          const snapshot = { revision: cloudState().revision + 1, values: { ...cloudState().values, ...values } };
          uploads.push({ account, values: structuredClone(values) });
          const acknowledgement = await upload(values, snapshot);
          cloud.set(account, snapshot);
          return acknowledgement ?? snapshot;
        },
      },
      runtime: {
        prepareCloudRoomAccount: (account) => settings.prepareCloudRoomAccount(account),
        getCloudSettingsSnapshot: (accountKey) => {
          if (accountKey) settings.assertCloudSettingsAccount(accountKey);
          return serializeCloudSettings(settings.getSettings());
        },
        acceptCloudSettingsAccount: (accountKey) => settings.acceptCloudSettingsAccount(accountKey),
        applyCloudSettingsSnapshot: cloudRuntime.applyCloudSettingsSnapshot,
        getPendingCloudSettings: (account) => {
          const pending = settings.getPendingCloudSettings?.(account);
          return pending ? { ...pending, values: serializeCloudSettings(pending.values) } : null;
        },
        acknowledgePendingCloudSettings: (account, mutationId) => settings.acknowledgePendingCloudSettings(account, mutationId),
        ...(projection && {
          getCloudSettingsSnapshot: projection.getCloudSettingsSnapshot,
          getPendingCloudSettings: projection.getPendingCloudSettings,
          onCloudSyncRequested: projection.onCloudSyncRequested,
        }),
      },
    });
  }
  open();
  t.after(async () => {
    active.controller.dispose();
    await active.controller.whenIdle();
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return {
    get db() { return db; },
    get settings() { return settings; },
    get controller() { return active.controller; },
    get projection() { return projection; },
    echoSettings(revision) { active.emitCloud({ scopes: { settings: revision } }); },
    key, cloud, uploads,
    setUpload(fn) { upload = fn; },
    setRead(fn) { read = fn; },
    edit(values, notify = true) {
      settings.setSettings(values);
      if (notify) active.emitLocal('settings');
    },
    async restart() {
      active.controller.dispose();
      await active.controller.whenIdle();
      db.close();
      open();
      return active.controller.start();
    },
    setAccount(accountName, streamerId) {
      identity = { accountName, streamerId };
      active.emitState('authorized');
    },
  };
}

test('unsent settings survive closing SQLite and restarting, then clear only after successful upload', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  f.setUpload(async () => { throw new Error('OFFLINE'); });
  f.edit({ queueLimit: '77' });
  await f.controller.whenIdle();
  await f.restart();
  assert.equal(f.settings.getSettings().queueLimit, '77');
  assert.equal(f.cloud.get(f.key()).values.queueLimit, 50);
  f.setUpload(async () => {});
  await f.controller.syncNow();
  assert.equal(f.cloud.get(f.key()).values.queueLimit, 77);
  assert.equal(f.settings.getPendingCloudSettings(f.key()), null);
  await f.restart();
  assert.equal(f.settings.getSettings().queueLimit, '77');
});

test('a committed setting is recovered even when the process stops before the dirty notification', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  f.edit({ queueLimit: '78' }, false);
  await f.restart();
  assert.equal(f.settings.getSettings().queueLimit, '78');
  assert.equal(f.cloud.get(f.key()).values.queueLimit, 78);
});

for (const damage of ['missing', 'changed']) {
  test(`a ${damage} submitted field in a settings acknowledgement preserves the edit until readback`, async (t) => {
    const f = fixture(t);
    await f.controller.start();
    const owner = f.key();
    f.setUpload((_submitted, snapshot) => {
      const values = { ...snapshot.values, giftEffectDanmakuEnabled: false };
      if (damage === 'missing') delete values.giftEffectDanmakuEnabled;
      return { revision: snapshot.revision, values };
    });
    f.edit({ giftEffectDanmakuEnabled: 'true' }, false);
    const mutationId = f.settings.getPendingCloudSettings(owner).mutationId;
    const atReadback = [];
    f.setRead(() => atReadback.push({
      enabled: f.settings.getSettings().giftEffectDanmakuEnabled,
      mutationId: f.settings.getPendingCloudSettings(owner)?.mutationId,
    }));

    await f.controller.syncNow();
    assert.deepEqual(atReadback, [{ enabled: 'true', mutationId }]);
    assert.equal(f.settings.getSettings().giftEffectDanmakuEnabled, 'true');
    assert.equal(f.settings.getPendingCloudSettings(owner), null);
    assert.equal(f.uploads.length, 1);
  });
}

test('a canonical blind-box name in a complete settings receipt is applied immediately', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  const draft = { name: 'Cafe\u0301', price: 2, outputs: ['礼物'] };
  f.edit({ giftBlindBoxConfig: JSON.stringify([draft]) }, false);
  f.setUpload((_submitted, snapshot) => {
    snapshot.values.giftBlindBoxConfig = [{ ...draft, name: 'Café' }];
  });
  f.setRead(() => {
    assert.equal(f.settings.getPendingCloudSettings(f.key()), null);
    assert.equal(JSON.parse(f.settings.getSettings().giftBlindBoxConfig)[0].name, 'Café');
  });
  await f.controller.syncNow();
  assert.equal(f.uploads.length, 1);
});

test('a partial settings receipt cannot acknowledge an edit after switching accounts during readback', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  const owner = f.key();
  f.setUpload((_submitted, snapshot) => {
    const values = { ...snapshot.values };
    delete values.giftEffectDanmakuEnabled;
    return { revision: snapshot.revision, values };
  });
  f.edit({ giftEffectDanmakuEnabled: 'true' }, false);
  const mutationId = f.settings.getPendingCloudSettings(owner).mutationId;
  const reading = Promise.withResolvers(), release = Promise.withResolvers();
  f.setRead(() => { reading.resolve(); return release.promise; });
  const syncing = f.controller.syncNow();
  await reading.promise;
  f.setAccount('second', 2);
  f.setRead(() => {});
  release.resolve();
  await syncing;
  await f.controller.whenIdle();
  assert.equal(f.settings.getSettings().giftEffectDanmakuEnabled, 'false');
  assert.equal(f.settings.getPendingCloudSettings(owner)?.mutationId, mutationId);
  f.setAccount('first', 1);
  await f.controller.whenIdle();
  assert.equal(f.settings.getSettings().giftEffectDanmakuEnabled, 'true');
  assert.equal(f.settings.getPendingCloudSettings(owner), null);
  assert.deepEqual(f.uploads.map(entry => entry.account), [owner]);
});

test('a late settings acknowledgement cannot overwrite or clear a newer committed edit', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  const pending = Promise.withResolvers();
  f.setUpload(() => pending.promise);
  f.edit({ queueLimit: '77' });
  await new Promise(setImmediate);
  f.edit({ queueLimit: '88' }, false);
  pending.resolve();
  await f.controller.whenIdle();
  assert.equal(f.settings.getSettings().queueLimit, '88');
  assert.equal(f.settings.getPendingCloudSettings(f.key()).values.queueLimit, '88');
  await f.controller.syncNow();
  assert.equal(f.cloud.get(f.key()).values.queueLimit, 88);
  assert.equal(f.settings.getPendingCloudSettings(f.key()), null);
});

test('pending settings stay with their owner across account switches and late responses', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  const firstKey = f.key();
  const pending = Promise.withResolvers();
  f.setUpload(() => pending.promise);
  const blacklist = JSON.stringify([{ uid: '123', name: '仅首个账号可见', expiresAt: 0 }]);
  f.edit({ roomId: '456', queueLimit: '77', userQueueLimit: '2', userCooldownCaptainSeconds: '0',
    songRequestMinMedalLevel: '5', songRequestUserBlacklist: blacklist });
  await new Promise(setImmediate);
  f.setAccount('second', 2);
  pending.resolve();
  await f.controller.whenIdle();
  assert.equal(f.settings.getSettings().queueLimit, '50');
  assert.equal(f.settings.getSettings().roomId, '123');
  assert.equal(f.settings.getSettings().userQueueLimit, '0');
  assert.equal(f.settings.getSettings().userCooldownCaptainSeconds, '');
  assert.equal(f.settings.getSettings().songRequestMinMedalLevel, '0');
  assert.equal(f.settings.getSettings().songRequestUserBlacklist, '[]');
  assert.equal(f.settings.getPendingCloudSettings(firstKey).values.queueLimit, '77');
  assert.equal(f.settings.getPendingCloudSettings(firstKey).values.songRequestUserBlacklist, blacklist);
  assert.equal(f.settings.getPendingCloudSettings(f.key()), null);
  assert.ok(f.uploads.every((entry) => entry.account === firstKey));
  f.setAccount('first', 1);
  await f.controller.whenIdle();
  assert.equal(f.settings.getSettings().queueLimit, '77');
  assert.equal(f.settings.getSettings().roomId, '456');
  assert.equal(f.settings.getSettings().userQueueLimit, '2');
  assert.equal(f.settings.getSettings().userCooldownCaptainSeconds, '0');
  assert.equal(f.settings.getSettings().songRequestMinMedalLevel, '5');
  assert.equal(f.settings.getSettings().songRequestUserBlacklist, blacklist);
  assert.equal(f.settings.getPendingCloudSettings(firstKey), null);
});

test('failed account restoration cannot capture or upload the previous account settings', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  const firstKey = f.key();
  const blacklist = JSON.stringify([{ uid: '123', name: 'First account only', expiresAt: 0 }]);
  f.setUpload(async () => { throw new Error('OFFLINE'); });
  f.edit({ queueLimit: '77', songRequestUserBlacklist: blacklist });
  await f.controller.whenIdle();
  // Upgrade from a database that predates the separate settings snapshot owner.
  f.db.prepare('DELETE FROM settings WHERE key = ?').run('cloudSettingsAccountKey');
  const secondKey = JSON.stringify(['https://api.example.test', 'second', 2]);
  f.cloud.set(secondKey, {
    revision: 5,
    values: { ...serializeCloudSettings(f.settings.getDefaultSettings()), roomId: '222', queueLimit: 20,
      giftAutoThanksEnabled: false, giftStatsQueryEnabled: false },
  });
  f.setRead(async () => { throw new Error('OFFLINE'); });
  f.setAccount('second', 2);
  await f.controller.whenIdle();
  assert.throws(() => f.edit({ paused: 'true' }), { code: 'CLOUD_SETTINGS_NOT_READY' });
  assert.equal(f.settings.getPendingCloudSettings(secondKey), null);
  assert.equal(f.settings.getPendingCloudSettings(firstKey).values.queueLimit, '77');

  await assert.rejects(f.restart(), /OFFLINE/);
  assert.throws(() => f.edit({ queueLimit: '88' }), { code: 'CLOUD_SETTINGS_NOT_READY' });
  f.setUpload(async () => {});
  const interaction = await f.controller.setGiftInteraction({ key: 'giftAutoThanksEnabled', enabled: true });
  assert.equal(interaction.ok, false);
  assert.equal(interaction.error, 'CLOUD_SETTINGS_NOT_READY');
  // Menu changes can request a sync without changing persisted cloud settings.
  f.controller.markDirty('settings');
  await f.controller.whenIdle();
  assert.equal(f.uploads.some(entry => entry.account === secondKey), false);

  f.setRead(async () => {});
  await f.controller.syncNow();
  assert.equal(f.settings.getSettings().roomId, '222');
  assert.equal(f.settings.getSettings().queueLimit, '20');
  assert.equal(f.settings.getSettings().songRequestUserBlacklist, '[]');
  assert.equal(f.cloud.get(secondKey).revision, 5);
  f.edit({ paused: 'true' });
  await f.controller.whenIdle();
  assert.equal(f.cloud.get(secondKey).values.queueLimit, 20);
  assert.deepEqual(f.cloud.get(secondKey).values.songRequestUserBlacklist, []);
  f.setAccount('first', 1);
  await f.controller.whenIdle();
  assert.equal(f.cloud.get(firstKey).values.queueLimit, 77);
  assert.equal(f.settings.getSettings().songRequestUserBlacklist, blacklist);
  assert.equal(f.settings.getPendingCloudSettings(firstKey), null);
});

test('settings runtime restores the snapshot owner atomically before enabling edits', (t) => {
  const f = fixture(t);
  const runtime = createCloudSyncRuntime({
    getSettingsStore: () => f.settings,
    getBilibiliRuntime: () => ({ configure() {} }),
    getAiConfig: () => ({}),
    getGameSession: () => null,
    getInteractionSession: () => null,
    broadcastSnapshot() {},
  });
  runtime.prepareCloudRoomAccount('first');
  const first = runtime.getCloudSettingsSnapshot('first');
  runtime.prepareCloudRoomAccount('second');
  assert.throws(() => runtime.getCloudSettingsSnapshot('second'), { code: 'CLOUD_SETTINGS_NOT_READY' });
  const second = { ...first, roomId: '222', queueLimit: 20 };
  f.db.exec(`CREATE TRIGGER reject_settings_owner BEFORE UPDATE ON settings
    WHEN NEW.key = 'cloudSettingsAccountKey' BEGIN SELECT RAISE(ABORT, 'owner write failed'); END;`);
  assert.throws(() => runtime.applyCloudSettingsSnapshot(second, 'second'), /owner write failed/);
  assert.equal(f.settings.getSettings().roomId, '');
  assert.throws(() => runtime.getCloudSettingsSnapshot('second'), { code: 'CLOUD_SETTINGS_NOT_READY' });
  f.db.exec('DROP TRIGGER reject_settings_owner');
  runtime.applyCloudSettingsSnapshot(second, 'second');
  assert.equal(runtime.getCloudSettingsSnapshot('second').queueLimit, 20);
  f.edit({ queueLimit: '21' }, false);
  assert.equal(f.settings.getPendingCloudSettings('second').values.queueLimit, '21');
  assert.equal(f.settings.getSettings().cloudSettingsAccountKey, undefined);
});

test('returning to the previous account still requires restoring its detached room', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  const firstKey = f.key();
  assert.equal(f.settings.getSettings().roomId, '123');
  f.setRead(async () => { throw new Error('OFFLINE'); });
  f.setAccount('second', 2);
  await f.controller.whenIdle();
  f.setAccount('first', 1);
  await f.controller.whenIdle();
  assert.throws(() => f.edit({ paused: 'true' }), { code: 'CLOUD_SETTINGS_NOT_READY' });
  f.setRead(async () => {});
  await f.controller.syncNow();
  assert.equal(f.settings.getSettings().roomId, '123');
  assert.equal(f.cloud.get(firstKey).values.roomId, '123');
  assert.equal(f.uploads.length, 0);
});

test('old cloud snapshots preserve optional controls only for the same settings owner', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  const firstKey = f.key();
  const blacklist = JSON.stringify([{ uid: '123', name: 'First account only', expiresAt: 0 }]);
  f.edit({ songRequestUserBlacklist: blacklist, songCooldownMode: 'days', songCooldownValue: '2',
    danmakuMonitoringEnabled: 'false',
    openingTitle: 'Local opening title' });
  await f.controller.whenIdle();
  const oldValues = { ...f.cloud.get(firstKey).values };
  delete oldValues.songRequestUserBlacklist;
  delete oldValues.songCooldownMode;
  delete oldValues.songCooldownValue;
  delete oldValues.danmakuMonitoringEnabled;
  delete oldValues.giftMonitoringEnabled;
  f.cloud.set(firstKey, { revision: 3, values: oldValues });
  await f.controller.syncNow();
  assert.equal(f.settings.getSettings().songRequestUserBlacklist, blacklist);
  assert.equal(f.settings.getSettings().songCooldownValue, '2');
  assert.equal(f.settings.getSettings().danmakuMonitoringEnabled, 'false');

  const secondKey = JSON.stringify(['https://api.example.test', 'second', 2]);
  f.cloud.set(secondKey, { revision: 3, values: { ...oldValues, roomId: '222', enableBilibili: false } });
  f.setAccount('second', 2);
  await f.controller.whenIdle();
  assert.equal(f.settings.getSettings().songRequestUserBlacklist, '[]');
  assert.equal(f.settings.getSettings().songCooldownMode, f.settings.getDefaultSettings().songCooldownMode);
  assert.equal(f.settings.getSettings().danmakuMonitoringEnabled, 'false');
  assert.equal(f.settings.getSettings().giftMonitoringEnabled, 'false');
  assert.equal(f.settings.getSettings().openingTitle, 'Local opening title');
  f.edit({ paused: 'true' });
  await f.controller.whenIdle();
  assert.deepEqual(f.cloud.get(secondKey).values.songRequestUserBlacklist, []);
});

test('settings and their pending record roll back together when persistence fails', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  f.db.exec(`CREATE TRIGGER reject_pending BEFORE INSERT ON settings
    WHEN NEW.key LIKE 'cloudSettingsSyncPending:%'
    BEGIN SELECT RAISE(ABORT, 'pending write failed'); END;`);
  assert.throws(() => f.edit({ queueLimit: '77' }), /pending write failed/);
  assert.equal(f.settings.getSettings().queueLimit, '50');
  assert.equal(f.db.prepare('SELECT value FROM settings WHERE key = ?').get('queueLimit').value, '50');
  assert.equal(f.settings.getPendingCloudSettings(f.key()), null);
});

test('only owned local cloud settings create private pending records without cloud-apply echoes', async (t) => {
  const f = fixture(t);
  f.settings.setSettings({ queueLimit: '60' });
  await f.controller.start();
  assert.equal(f.settings.getPendingCloudSettings(f.key()), null);
  f.edit({ openingTitle: '本地标题' }, false);
  assert.equal(f.settings.getPendingCloudSettings(f.key()), null);
  f.settings.setSetting('paused', 'true');
  const pending = f.settings.getPendingCloudSettings(f.key());
  assert.equal(pending.values.paused, 'true');
  assert.equal(Object.hasOwn(pending.values, 'openingTitle'), false);
  assert.ok(Object.keys(f.settings.getSettings()).every((key) => !key.startsWith('cloudSettingsSyncPending:')));
  await f.controller.syncNow();
  assert.equal(f.settings.getPendingCloudSettings(f.key()), null);
  assert.equal(f.cloud.get(f.key()).values.paused, true);
});

test('successful gift interaction uploads acknowledge the included pending settings', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  f.edit({ queueLimit: '77' }, false);
  const result = await f.controller.setGiftInteraction({ key: 'giftAutoThanksEnabled', enabled: true });
  assert.equal(result.ok, true);
  assert.equal(f.cloud.get(f.key()).values.queueLimit, 77);
  assert.equal(f.settings.getPendingCloudSettings(f.key()), null);
});

const customBox = (customId, name) => ({ customId, giftId: null, name, price: 2,
  outputs: [{ giftId: '101', name: '礼物', price: 3 }] });
const REMOVED_ID = '11111111-1111-4111-8111-111111111111';
const KEPT_ID = '22222222-2222-4222-8222-222222222222';
const invalidBoxes = () => Object.assign(new Error('INVALID_GIFT_BLIND_BOX_CONFIG'), { code: 'INVALID_GIFT_BLIND_BOX_CONFIG' });

async function staleBoxFixture(t, getGameSession) {
  const f = fixture(t, getGameSession);
  await f.controller.start();
  const kept = customBox(KEPT_ID, '仍有效');
  f.cloud.get(f.key()).values.giftBlindBoxCustomConfigV2 = [kept];
  f.edit({ queueLimit: '37', giftBlindBoxCustomConfigV2: JSON.stringify([
    customBox(REMOVED_ID, '已被接管或删除'), { ...kept, price: 4 }, customBox(undefined, '新草稿'),
  ]) }, false);
  f.setUpload(async (values, snapshot) => {
    if (values.giftBlindBoxCustomConfigV2.some(box => box.customId === REMOVED_ID)) throw invalidBoxes();
    snapshot.values.giftBlindBoxCustomConfigV2 = values.giftBlindBoxCustomConfigV2.map(box =>
      box.customId ? box : { ...box, customId: firstDraftId });
  });
  return f;
}

test('stale custom identities stop blocking unrelated settings after database reopen', async (t) => {
  const f = await staleBoxFixture(t);
  await f.restart();
  const remote = f.cloud.get(f.key()).values;
  assert.equal(remote.queueLimit, 37);
  assert.deepEqual(remote.giftBlindBoxCustomConfigV2.map(box => box.name), ['仍有效', '新草稿']);
  assert.equal(remote.giftBlindBoxCustomConfigV2[0].price, 4);
  assert.equal(f.settings.getPendingCloudSettings(f.key()), null);
  assert.deepEqual(JSON.parse(f.settings.getSettings().giftBlindBoxCustomConfigV2), remote.giftBlindBoxCustomConfigV2);
});

const firstDraftId = 'eeeeeeee-eeee-4eee-8eee-000000000001';

function stageFirstDraft(f, boxes = [customBox(undefined, '新草稿')]) {
  const owner = f.key();
  f.settings.prepareCloudRoomAccount(owner);
  f.settings.acceptCloudSettingsAccount(owner);
  f.settings.setSettings({ giftBlindBoxCustomConfigV2: JSON.stringify(boxes) },
    { syncPending: false, accountKey: owner });
  f.cloud.set(owner, { initialized: false, revision: 0, values: {} });
  return owner;
}

test('an echoed draft remains pending until readback supplies its assigned ID', async t => {
  const f = fixture(t);
  await f.controller.start();
  const owner = f.key();
  f.edit({ giftBlindBoxCustomConfigV2: JSON.stringify([customBox(undefined, '新草稿')]) }, false);
  const mutation = f.settings.getPendingCloudSettings(owner).mutationId;
  f.setUpload((values, snapshot) => {
    snapshot.values.giftBlindBoxCustomConfigV2 = [{ ...values.giftBlindBoxCustomConfigV2[0], customId: firstDraftId }];
    return { revision: snapshot.revision, values };
  });
  f.setRead(() => assert.equal(f.settings.getPendingCloudSettings(owner)?.mutationId, mutation));
  await f.controller.syncNow();
  assert.equal(f.settings.getPendingCloudSettings(owner), null);
  assert.equal(JSON.parse(f.settings.getSettings().giftBlindBoxCustomConfigV2)[0].customId, firstDraftId);
  assert.equal(f.uploads.length, 1);
});

for (const receipt of [200, 504]) {
  test(`a first settings seed (${receipt}) keeps its assigned draft ID when the menu changes in flight`, async t => {
    let game = null;
    const f = fixture(t, () => game);
    const owner = stageFirstDraft(f);
    f.projection.initializeMenuSync();
    const assigned = [];
    f.setUpload(async (values, snapshot) => {
      const box = values.giftBlindBoxCustomConfigV2[0];
      if (!box.customId) {
        assigned.push(box.name);
        snapshot.values.giftBlindBoxCustomConfigV2 = [{ ...box, customId: firstDraftId }];
      }
      if (f.uploads.length !== 1) return;
      f.cloud.set(owner, snapshot);
      game = { game: 'draw-guess', state: { phase: 'drawing' } };
      f.projection.scheduleMenuSync();
      await Promise.resolve();
      if (receipt === 504) throw Object.assign(new Error('lost acknowledgement'), { status: 504 });
    });
    await f.controller.start();
    await new Promise(setImmediate);
    await f.controller.whenIdle();
    assert.deepEqual(assigned, ['新草稿']);
    assert.deepEqual(f.uploads.map(({ values }) => values.giftBlindBoxCustomConfigV2[0].customId), [undefined, firstDraftId]);
    assert.deepEqual(f.cloud.get(owner).values.menuCommands, f.projection.getCloudSettingsSnapshot(owner).menuCommands);
    assert.equal(JSON.parse(f.settings.getSettings().giftBlindBoxCustomConfigV2)[0].customId, firstDraftId);
    assert.equal(f.settings.getPendingCloudSettings(owner), null);
  });
}

test('an explicit gift change after a lost first seed uses the assigned ID from readback', async t => {
  const f = fixture(t);
  const owner = stageFirstDraft(f);
  f.setUpload((values, snapshot) => {
    const [box] = values.giftBlindBoxCustomConfigV2;
    if (!box.customId) {
      const customId = f.uploads.length === 1 ? firstDraftId : 'eeeeeeee-eeee-4eee-8eee-000000000002';
      snapshot.values.giftBlindBoxCustomConfigV2 = [{ ...box, customId }];
    }
    if (f.uploads.length !== 1) return;
    Object.assign(snapshot.values, { giftAutoThanksEnabled: false, giftStatsQueryEnabled: false });
    f.cloud.set(owner, snapshot);
    throw Object.assign(new Error('lost seed acknowledgement'), { status: 504 });
  });
  await f.controller.start();
  const result = await f.controller.setGiftInteraction({ key: 'giftAutoThanksEnabled', enabled: true });
  assert.deepEqual(f.uploads.map(({ values }) => values.giftBlindBoxCustomConfigV2[0].customId), [undefined, firstDraftId]);
  assert.equal(result.ok, true);
  assert.equal(f.cloud.get(owner).values.giftAutoThanksEnabled, true);
});

for (const receipt of [200, 504]) {
  test(`a first seed (${receipt}) shares its assigned ID with an in-flight queueLimit edit`, async t => {
    const f = fixture(t);
    const owner = stageFirstDraft(f);
    const allocated = [];
    const followup = [];
    let newMutation, oldLimit, readOldCommit = false, confirmedBeforeFollowup = false;
    f.setRead(() => { if (f.uploads.length === 1 && f.cloud.get(owner).revision === 1) readOldCommit = true; });
    f.setUpload((values, snapshot) => {
      const [box] = values.giftBlindBoxCustomConfigV2;
      if (!box.customId) {
        const customId = `eeeeeeee-eeee-4eee-8eee-${String(allocated.length + 1).padStart(12, '0')}`;
        allocated.push(customId);
        snapshot.values.giftBlindBoxCustomConfigV2 = [{ ...box, customId }];
      }
      if (f.uploads.length === 1) {
        oldLimit = values.queueLimit;
        f.cloud.set(owner, snapshot);
        f.edit({ queueLimit: '77' });
        newMutation = f.settings.getPendingCloudSettings(owner).mutationId;
        if (receipt === 504) throw Object.assign(new Error('lost seed acknowledgement'), { status: 504 });
      } else {
        const pending = f.settings.getPendingCloudSettings(owner);
        followup.push([pending?.mutationId, pending?.values.queueLimit,
          JSON.parse(pending.values.giftBlindBoxCustomConfigV2)[0].customId,
          JSON.parse(f.settings.getSettings().giftBlindBoxCustomConfigV2)[0].customId]);
        confirmedBeforeFollowup = readOldCommit;
      }
    });
    await f.controller.start();
    await f.controller.whenIdle();
    assert.deepEqual(allocated, [firstDraftId]);
    assert.notEqual(oldLimit, 77);
    assert.deepEqual(f.uploads.map(({ values }) => [values.queueLimit, values.giftBlindBoxCustomConfigV2[0].customId]),
      [[oldLimit, undefined], [77, firstDraftId]]);
    assert.deepEqual(followup, [[newMutation, '77', firstDraftId, firstDraftId]]);
    assert.equal(f.settings.getSettings().queueLimit, '77');
    assert.equal(f.cloud.get(owner).values.queueLimit, 77);
    assert.equal(f.settings.getPendingCloudSettings(owner), null);
    if (receipt === 504) assert.ok(confirmedBeforeFollowup, 'read the committed seed before sending the edited settings');
    t.diagnostic(`seed ${receipt}: ${f.uploads.length} PUTs, ${allocated.length} allocation, queueLimit ${oldLimit} -> ${f.cloud.get(owner).values.queueLimit}`);
  });
}

test('seed readback gives the same reordered draft its ID and preserves changed, added and removed rows', async t => {
  const f = fixture(t);
  const boxes = ['保留', '改价', '删除'].map(name => customBox(undefined, name));
  const owner = stageFirstDraft(f, boxes);
  const allocated = [];
  let editedDuringRead = false;
  f.setRead(() => {
    if (f.uploads.length !== 1 || editedDuringRead) return;
    editedDuringRead = true;
    const edited = [{ ...boxes[1], price: 9 }, customBox(undefined, '新增'), boxes[0]];
    f.edit({ giftBlindBoxCustomConfigV2: JSON.stringify(edited), queueLimit: '89' }, false);
  });
  f.setUpload((values, snapshot) => {
    snapshot.values.giftBlindBoxCustomConfigV2 = values.giftBlindBoxCustomConfigV2.map(box => {
      if (box.customId) return box;
      const customId = `eeeeeeee-eeee-4eee-8eee-${String(allocated.length + 1).padStart(12, '0')}`;
      allocated.push(box.name);
      return { ...box, customId };
    });
    if (f.uploads.length !== 1) return;
    f.cloud.set(owner, snapshot);
    f.edit({ queueLimit: '77' });
    throw Object.assign(new Error('lost seed acknowledgement'), { status: 504 });
  });
  await f.controller.start();
  await f.controller.whenIdle();
  assert.deepEqual(allocated, ['保留', '改价', '删除', '改价', '新增']);
  assert.deepEqual(f.uploads[1].values.giftBlindBoxCustomConfigV2.map(box => [box.name, box.customId, box.price]),
    [['改价', undefined, 9], ['新增', undefined, 2], ['保留', firstDraftId, 2]]);
  assert.equal(f.cloud.get(owner).values.queueLimit, 89);
  assert.deepEqual(JSON.parse(f.settings.getSettings().giftBlindBoxCustomConfigV2), f.cloud.get(owner).values.giftBlindBoxCustomConfigV2);
});

test('a superseding edit waits for seed readback and rejects an ID from a different cloud snapshot', async t => {
  const f = fixture(t);
  const owner = stageFirstDraft(f);
  let canRead = false;
  f.setRead(() => {
    if (f.uploads.length && !canRead) throw new Error('summary unavailable');
  });
  f.setUpload((values, snapshot) => {
    const [box] = values.giftBlindBoxCustomConfigV2;
    if (f.uploads.length === 1) {
      f.edit({ queueLimit: '77' });
      f.cloud.set(owner, { revision: 1, values: { ...snapshot.values, queueLimit: 33,
        giftBlindBoxCustomConfigV2: [{ ...box, customId: KEPT_ID }] } });
      throw Object.assign(new Error('unknown seed outcome'), { status: 504 });
    }
    snapshot.values.giftBlindBoxCustomConfigV2 = [{ ...box, customId: firstDraftId }];
  });
  await f.controller.start();
  await f.controller.whenIdle();
  assert.equal(f.uploads.length, 1);
  assert.equal(f.settings.getPendingCloudSettings(owner).values.queueLimit, '77');
  canRead = true;
  await f.controller.syncNow();
  assert.deepEqual(f.uploads.map(({ values }) => values.giftBlindBoxCustomConfigV2[0].customId), [undefined, undefined]);
  assert.equal(f.cloud.get(owner).values.queueLimit, 77);
  assert.equal(JSON.parse(f.settings.getSettings().giftBlindBoxCustomConfigV2)[0].customId, firstDraftId);
});

test('a failed local ID merge rolls back both copies and retries the acknowledged seed before the next PUT', async t => {
  const f = fixture(t);
  const owner = stageFirstDraft(f);
  f.setUpload((values, snapshot) => {
    if (f.uploads.length !== 1) return;
    snapshot.values.giftBlindBoxCustomConfigV2 = [{ ...values.giftBlindBoxCustomConfigV2[0], customId: firstDraftId }];
    f.edit({ queueLimit: '77' });
    f.db.exec(`CREATE TEMP TRIGGER fail_id_merge BEFORE UPDATE ON settings
      WHEN NEW.key = 'giftBlindBoxCustomConfigV2' BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END`);
  });
  await f.controller.start();
  await f.controller.whenIdle();
  const pending = f.settings.getPendingCloudSettings(owner);
  assert.equal(pending.values.queueLimit, '77');
  assert.equal(JSON.parse(pending.values.giftBlindBoxCustomConfigV2)[0].customId, undefined);
  assert.equal(f.settings.getSettings().giftBlindBoxCustomConfigV2, pending.values.giftBlindBoxCustomConfigV2);
  assert.equal(f.uploads.length, 1);
  f.db.exec('DROP TRIGGER fail_id_merge');
  await f.controller.syncNow();
  assert.deepEqual(f.uploads.map(({ values }) => values.giftBlindBoxCustomConfigV2[0].customId), [undefined, firstDraftId]);
  assert.equal(f.cloud.get(owner).values.queueLimit, 77);
});

function trackBoxCommits(f, firstReceipt, afterFirstCommit) {
  const statuses = [];
  const assigned = [];
  f.setUpload(async (values, snapshot) => {
    const boxes = values.giftBlindBoxCustomConfigV2;
    if (boxes.some(box => box.customId === REMOVED_ID)) {
      statuses.push(400);
      throw Object.assign(invalidBoxes(), { status: 400 });
    }
    snapshot.values.giftBlindBoxCustomConfigV2 = boxes.map(box => {
      if (box.customId) return box;
      const customId = `eeeeeeee-eeee-4eee-8eee-${String(assigned.length + 1).padStart(12, '0')}`;
      assigned.push(customId);
      return { ...box, customId };
    });
    f.cloud.set(f.key(), snapshot);
    f.echoSettings(snapshot.revision);
    const first = statuses.length === 1;
    statuses.push(first ? firstReceipt : 200);
    if (first) await afterFirstCommit?.();
    if (first && firstReceipt === 504) {
      throw Object.assign(new Error(), { status: 504 });
    }
  });
  return { statuses, assigned };
}

for (const [firstReceipt, startGame] of [[504, false], [504, true], [200, true]]) {
  test(`a committed blind-box repair (${firstReceipt}, game ${startGame}) keeps its assigned id across menu updates`, async (t) => {
    let game = null;
    const f = await staleBoxFixture(t, () => game);
    const owner = f.key();
    const original = f.settings.getPendingCloudSettings(owner).mutationId;
    const oldMenu = ['点歌 歌名', '随机点歌 [条件]'];
    const newMenu = [...oldMenu, '你画我猜（进行中）：发送答案'];
    f.projection.initializeMenuSync();
    const startupUploads = f.uploads.length;
    let reads = 0, mutationDuringGame;
    f.setRead(() => { reads++; });
    const { statuses, assigned } = trackBoxCommits(f, firstReceipt, async () => {
      if (!startGame) return;
      game = { game: 'draw-guess', state: { phase: 'drawing' } };
      f.projection.scheduleMenuSync();
      await Promise.resolve();
      mutationDuringGame = f.settings.getPendingCloudSettings(owner).mutationId;
    });
    f.projection.requestCloudSync('settings');
    await new Promise(setImmediate);
    await f.controller.whenIdle();
    assert.deepEqual(statuses, startGame ? [400, firstReceipt, 200] : [400, firstReceipt]);
    assert.deepEqual(assigned, [firstDraftId]);
    const sent = f.uploads.slice(startupUploads).map(({ values }) => [
      values.menuCommands, values.giftBlindBoxCustomConfigV2.map(box => box.customId ?? 'draft'),
    ]);
    const expected = [[oldMenu, [REMOVED_ID, KEPT_ID, 'draft']], [oldMenu, [KEPT_ID, 'draft']]];
    if (startGame) {
      assert.equal(mutationDuringGame, original);
      expected.push([newMenu, [KEPT_ID, firstDraftId]]);
    }
    assert.deepEqual(sent, expected);
    assert.deepEqual(f.cloud.get(owner).values.menuCommands, startGame ? newMenu : oldMenu);
    assert.deepEqual(JSON.parse(f.settings.getSettings().giftBlindBoxCustomConfigV2).map(box => box.customId), [KEPT_ID, firstDraftId]);
    assert.equal(f.settings.getPendingCloudSettings(owner), null);
    const revision = f.cloud.get(owner).revision, readsBeforeExplicit = reads;
    assert.equal(readsBeforeExplicit, startGame ? 3 : 2);
    await f.controller.syncNow();
    assert.equal(reads, readsBeforeExplicit + 1);
    assert.equal(f.uploads.length - startupUploads, expected.length);
    assert.equal(f.cloud.get(owner).revision, revision);
  });
}

test('an explicit gift change sharing an uncertain settings mutation uses the confirmed draft id', async (t) => {
  const f = await staleBoxFixture(t);
  const { statuses, assigned } = trackBoxCommits(f, 504);
  f.setRead(() => { if (statuses.includes(504)) throw new Error('read unavailable'); });
  await assert.rejects(f.controller.syncNow(), /read unavailable/);
  f.setRead(() => {});
  const result = await f.controller.setGiftInteraction({ key: 'giftAutoThanksEnabled', enabled: true });
  assert.equal(result.ok, true);
  assert.deepEqual(statuses, [400, 504, 200]);
  assert.deepEqual(assigned, [firstDraftId]);
  assert.equal(f.uploads.at(-1).values.giftBlindBoxCustomConfigV2[1].customId, firstDraftId);
  assert.equal(f.cloud.get(f.key()).values.giftAutoThanksEnabled, true);
  assert.equal(f.settings.getPendingCloudSettings(f.key()), null);
});

test('a new blind-box edit during readback keeps its pending mutation and never inherits the old draft id', async (t) => {
  const f = await staleBoxFixture(t);
  const owner = f.key();
  const { statuses, assigned } = trackBoxCommits(f, 504);
  const oldMutation = f.settings.getPendingCloudSettings(owner).mutationId;
  const replacement = [{ ...customBox(KEPT_ID, '仍有效'), price: 9 }, customBox(undefined, '另一草稿')];
  let reads = 0, newMutation;
  f.setRead(() => {
    if (++reads !== 2) return;
    f.edit({ giftBlindBoxCustomConfigV2: JSON.stringify(replacement), queueLimit: '89' }, false);
    newMutation = f.settings.getPendingCloudSettings(owner).mutationId;
  });
  await f.controller.syncNow();
  assert.notEqual(newMutation, oldMutation);
  const pending = f.settings.getPendingCloudSettings(owner);
  assert.equal(pending.mutationId, newMutation);
  assert.equal(pending.values.giftBlindBoxCustomConfigV2, JSON.stringify(replacement));
  assert.equal(f.settings.getSettings().giftBlindBoxCustomConfigV2, pending.values.giftBlindBoxCustomConfigV2);
  assert.deepEqual(statuses, [400, 504]);
  await f.controller.syncNow();
  assert.deepEqual(statuses, [400, 504, 200]);
  assert.deepEqual(assigned, [firstDraftId, 'eeeeeeee-eeee-4eee-8eee-000000000002']);
  const remote = f.cloud.get(owner).values;
  assert.deepEqual(remote.giftBlindBoxCustomConfigV2.map(box => [box.name, box.customId, box.price]),
    [['仍有效', KEPT_ID, 9], ['另一草稿', assigned[1], 2]]);
  assert.equal(remote.queueLimit, 89);
  assert.equal(f.settings.getPendingCloudSettings(owner), null);
});

test('an edit to the newly assigned box survives the old mutation acknowledgement', async (t) => {
  const f = await staleBoxFixture(t);
  const owner = f.key();
  const oldMutation = f.settings.getPendingCloudSettings(owner).mutationId;
  const { statuses, assigned } = trackBoxCommits(f, 504);
  const acknowledge = f.settings.acknowledgePendingCloudSettings;
  let newMutation, deletedOld;
  f.settings.acknowledgePendingCloudSettings = (account, id) => {
    if (id !== oldMutation) return acknowledge(account, id);
    const boxes = JSON.parse(f.settings.getSettings().giftBlindBoxCustomConfigV2);
    boxes[1].price = 9;
    f.edit({ giftBlindBoxCustomConfigV2: JSON.stringify(boxes) }, false);
    newMutation = f.settings.getPendingCloudSettings(owner).mutationId;
    deletedOld = acknowledge(account, id);
    return deletedOld;
  };
  await f.controller.syncNow();
  assert.equal(deletedOld, false);
  const pending = f.settings.getPendingCloudSettings(owner);
  assert.equal(pending.mutationId, newMutation);
  assert.deepEqual(JSON.parse(pending.values.giftBlindBoxCustomConfigV2).map(box => [box.customId, box.price]),
    [[KEPT_ID, 4], [firstDraftId, 9]]);
  await f.controller.syncNow();
  assert.deepEqual(statuses, [400, 504, 200]);
  assert.deepEqual(assigned, [firstDraftId]);
  assert.equal(f.cloud.get(owner).values.giftBlindBoxCustomConfigV2[1].price, 9);
  assert.equal(f.settings.getPendingCloudSettings(owner), null);
});

test('conflict recovery cannot acknowledge edits made while reading the effective custom identities', async (t) => {
  const f = await staleBoxFixture(t);
  const reading = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.setRead(async () => { reading.resolve(); await release.promise; });
  const syncing = f.controller.syncNow();
  const settled = syncing.catch(error => error);
  await reading.promise;
  f.edit({ queueLimit: '88' }, false);
  release.resolve();
  await settled;
  assert.equal(f.settings.getSettings().queueLimit, '88');
  assert.equal(f.settings.getPendingCloudSettings(f.key()).values.queueLimit, '88');
  f.setRead(async () => {});
  await f.controller.syncNow();
  assert.equal(f.cloud.get(f.key()).values.queueLimit, 88);
  assert.equal(f.settings.getPendingCloudSettings(f.key()), null);
});

test('ambiguous blind box errors retain the pending snapshot and report the conflict', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  f.edit({ queueLimit: '37' }, false);
  const mutation = f.settings.getPendingCloudSettings(f.key()).mutationId;
  f.setUpload(async () => { throw invalidBoxes(); });
  await assert.rejects(f.controller.syncNow(), { code: 'INVALID_GIFT_BLIND_BOX_CONFIG' });
  assert.equal(f.settings.getPendingCloudSettings(f.key()).mutationId, mutation);
  assert.equal(f.cloud.get(f.key()).values.queueLimit, 50);
});

test('a retired-identity recovery cannot retry or clear pending settings after an account switch', async (t) => {
  const f = await staleBoxFixture(t);
  const originalKey = f.key();
  const reading = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.setRead(async () => { reading.resolve(); await release.promise; });
  const syncing = f.controller.syncNow().catch(error => error);
  await reading.promise;
  f.setAccount('second', 2);
  release.resolve();
  await syncing;
  await f.controller.whenIdle();
  assert.equal(f.cloud.get(originalKey).values.queueLimit, 50);
  assert.equal(f.settings.getPendingCloudSettings(originalKey).values.queueLimit, '37');
  assert.equal(f.settings.getSettings().queueLimit, '50');
  assert.equal(f.settings.getPendingCloudSettings(f.key()), null);
  assert.equal(f.uploads.length, 1, 'only the original rejected request was sent');
});
