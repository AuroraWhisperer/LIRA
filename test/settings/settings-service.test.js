'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { applySettingsPatch } = require('../../src/server/settings-service');
const { DEFAULT_SETTINGS } = require('../../src/storage/settings-store');

function fixture() {
  const events = [];
  let saved = { ...DEFAULT_SETTINGS };
  const dependencies = {
    settings: {
      defaults: DEFAULT_SETTINGS,
      get: () => saved,
      setMany(values, { onCloudChange }) {
        events.push('save');
        const changedKeys = Object.keys(values).filter(key => values[key] !== saved[key]);
        if (values.paused !== undefined && values.paused !== saved.paused) onCloudChange();
        saved = { ...saved, ...values };
        return changedKeys;
      },
    },
    weSing: {
      async prepareConfiguration() {
        events.push('prepare');
        return { async apply() { events.push('apply'); } };
      },
    },
    bilibili: { configure() { events.push('configure'); } },
    broadcastSnapshot(reason) { events.push(`broadcast:${reason}`); },
    cloudSync: { request(scope) { events.push(`cloud:${scope}`); } },
  };
  return { dependencies, events };
}

test('settings consumers observe committed values only after prepared capture is applied', async () => {
  const { dependencies, events } = fixture();
  let finishApply;
  const applied = new Promise(resolve => { finishApply = resolve; });
  dependencies.weSing.prepareConfiguration = async () => {
    events.push('prepare');
    return { async apply() {
      assert.equal(dependencies.settings.get().paused, 'true');
      events.push('apply');
      await applied;
    } };
  };
  const pending = applySettingsPatch(dependencies, { paused: true, weSingLyricOffsetMs: 200 });
  await Promise.resolve();
  assert.deepEqual(events, ['prepare', 'save', 'apply']);
  finishApply();
  await pending;
  assert.deepEqual(events, ['prepare', 'save', 'apply', 'configure', 'broadcast:settings', 'cloud:settings']);
});

test('preparation errors are validation results and do not write settings', async () => {
  const { dependencies, events } = fixture();
  dependencies.weSing.prepareConfiguration = async () => { throw new Error('capture preparation failed'); };
  const result = await applySettingsPatch(dependencies, { paused: true, weSingLyricOffsetMs: 200 });
  assert.deepEqual(result, { error: 'capture preparation failed' });
  assert.deepEqual(events, []);
  assert.equal(dependencies.settings.get().paused, 'false');
});

test('conditional settings compare after async preparation and reauthorize before revealing conflicts', async () => {
  const { dependencies, events } = fixture();
  let release;
  dependencies.weSing.prepareConfiguration = () => new Promise(resolve => { release = resolve; });
  const base = dependencies.settings.get();
  const patch = { giftWishRibbonHeight: 92, weSingLyricOffsetMs: 200 };
  const expected = { giftWishRibbonHeight: base.giftWishRibbonHeight, weSingLyricOffsetMs: base.weSingLyricOffsetMs };
  const saving = applySettingsPatch(dependencies, patch, expected);
  await applySettingsPatch(dependencies, { giftWishRibbonHeight: 81 });
  events.length = 0;
  release({ apply() { events.push('apply'); } });
  assert.equal((await saving).code, 'SETTINGS_CONFLICT');
  assert.equal(dependencies.settings.get().giftWishRibbonHeight, '81');
  assert.equal(events.length, 0, 'a conflict neither commits nor applies or publishes');

  dependencies.authorize = () => { throw Object.assign(new Error('account switched'), { code: 'REQUEST_AUTHORIZATION_CHANGED' }); };
  const switched = applySettingsPatch(dependencies, patch, expected);
  release({ apply() { events.push('apply'); } });
  await assert.rejects(switched, { code: 'REQUEST_AUTHORIZATION_CHANGED' });
  assert.equal(events.length, 0);
});

test('persistence errors propagate without applying prepared configuration or notifying consumers', async () => {
  const { dependencies, events } = fixture();
  dependencies.settings.setMany = () => { throw new Error('database write failed'); };
  await assert.rejects(applySettingsPatch(dependencies, { paused: true, weSingLyricOffsetMs: 200 }), /database write failed/);
  assert.deepEqual(events, ['prepare']);
  assert.equal(dependencies.settings.get().paused, 'false');
});

test('retrying a post-commit capture failure applies and publishes the already persisted settings', async () => {
  const { dependencies, events } = fixture();
  const prepare = dependencies.weSing.prepareConfiguration;
  dependencies.weSing.prepareConfiguration = async () => ({
    async apply() { throw new Error('capture apply failed'); },
  });
  await assert.rejects(applySettingsPatch(dependencies, { paused: true, weSingLyricOffsetMs: 200 }), /capture apply failed/);
  assert.deepEqual(events, ['save']);
  assert.equal(dependencies.settings.get().paused, 'true');
  dependencies.weSing.prepareConfiguration = prepare;
  const retry = await applySettingsPatch(dependencies, { paused: true, weSingLyricOffsetMs: 200 });
  assert.deepEqual(retry.changedKeys, []);
  assert.deepEqual(events.slice(1), ['prepare', 'save', 'apply', 'configure', 'broadcast:settings']);
});

test('a same-value capture apply can be published after its original commit was already confirmed', async t => {
  const { dependencies } = fixture();
  const { createWeSingCapture } = require('../../src/music/wesing-capture-engine');
  const capture = createWeSingCapture({ lyricOffsetMs: 0 });
  t.after(() => capture.stop());
  dependencies.weSing = capture;
  t.mock.method(capture, 'prepareConfiguration').mock.mockImplementationOnce(async () => ({
    async apply() { throw new Error('capture apply failed'); },
  }));
  const offsets = [];
  dependencies.broadcastSnapshot = reason => {
    if (reason === 'settings') offsets.push(capture.getStatus().lyricOffsetMs);
  };
  const patch = { paused: true, weSingLyricOffsetMs: 250 };
  await assert.rejects(applySettingsPatch(dependencies, patch), /capture apply failed/);
  await applySettingsPatch(dependencies, { paused: true });
  t.mock.method(dependencies.bilibili, 'configure').mock.mockImplementationOnce(() => { throw new Error('monitoring failed'); });
  await assert.rejects(applySettingsPatch(dependencies, patch), /monitoring failed/);
  await applySettingsPatch(dependencies, { paused: true });
  await applySettingsPatch(dependencies, { paused: true });
  assert.deepEqual(offsets, [0, 250]);
});

test('authorization changes during capture apply preserve the commit without notifying the next account', async () => {
  const { dependencies, events } = fixture();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let authorized = true;
  dependencies.authorize = () => {
    if (!authorized) throw Object.assign(new Error('authorization changed'), { code: 'REQUEST_AUTHORIZATION_CHANGED' });
  };
  dependencies.weSing.prepareConfiguration = async () => ({ async apply() {
    events.push('apply');
    entered.resolve();
    await release.promise;
  } });
  const pending = applySettingsPatch(dependencies, { paused: true, weSingLyricOffsetMs: 200 });
  await entered.promise;
  authorized = false;
  release.resolve();
  await assert.rejects(pending, { code: 'REQUEST_AUTHORIZATION_CHANGED' });
  assert.equal(dependencies.settings.get().paused, 'true');
  assert.deepEqual(events, ['save', 'apply']);
});

test('a same-value retry publishes a missed commit once and only within its original authorization', async () => {
  const { dependencies, events } = fixture();
  let epoch = 0;
  const save = (patch) => {
    const admitted = epoch;
    return applySettingsPatch({ ...dependencies, authorize() {
      if (epoch !== admitted) throw Object.assign(new Error('authorization changed'), { code: 'REQUEST_AUTHORIZATION_CHANGED' });
    } }, patch);
  };
  const configure = dependencies.bilibili.configure;
  const failPublication = async paused => {
    dependencies.bilibili.configure = () => { throw new Error('monitoring read failed'); };
    await assert.rejects(save({ paused }), /monitoring read failed/);
    dependencies.bilibili.configure = configure;
    events.length = 0;
  };
  await failPublication(true);
  await save({ paused: true });
  await save({ paused: true });
  assert.equal(events.filter(event => event === 'broadcast:settings').length, 1);

  await failPublication(false);
  epoch++;
  await save({ paused: false });
  assert.ok(!events.includes('broadcast:settings'));

  await failPublication(true);
  await save({ accountAvatar: 'cat' });
  assert.deepEqual(events, ['save', 'configure', 'broadcast:settings']);
  await failPublication(false);
  epoch++;
  await save({ accountAvatar: 'panda' });
  assert.deepEqual(events, ['save', 'broadcast:settings:account-avatar']);
});

test('a failed avatar notification is retried once with its original delivery scope', async t => {
  const { dependencies, events } = fixture();
  const broadcast = t.mock.method(dependencies, 'broadcastSnapshot');
  broadcast.mock.mockImplementationOnce(() => { throw new Error('publication failed'); });
  const patch = { accountAvatar: 'dog' };
  await assert.rejects(applySettingsPatch(dependencies, patch), /publication failed/);
  assert.equal(dependencies.settings.get().accountAvatar, 'dog');
  await applySettingsPatch(dependencies, patch);
  await applySettingsPatch(dependencies, patch);
  assert.deepEqual(events, ['save', 'save', 'broadcast:settings:account-avatar', 'save']);
});

test('a concurrent confirmation publishes a committed setting while capture is still applying', async () => {
  const { dependencies, events } = fixture();
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  dependencies.weSing.prepareConfiguration = async () => ({ async apply() {
    entered.resolve();
    await finish.promise;
  } });
  const first = applySettingsPatch(dependencies, { paused: true, weSingLyricOffsetMs: 200 });
  await entered.promise;
  await applySettingsPatch(dependencies, { paused: true });
  assert.ok(events.includes('broadcast:settings'));
  finish.reject(new Error('capture failed'));
  await assert.rejects(first, /capture failed/);
});
