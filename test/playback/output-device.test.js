'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');

async function fixture(preference = null, nativeOutput = null, outputModule = null) {
  const { getPlaybackOutput, PLAYBACK_OUTPUT_KEY } = outputModule || await loadModuleExports(path.resolve('public/js/playback/features/output-device.js'));
  const windowListeners = new Map();
  const deviceListeners = new Map();
  const saved = new Map(preference ? [[PLAYBACK_OUTPUT_KEY, JSON.stringify(preference)]] : []);
  const writes = [];
  const calls = [];
  let devices = ['a', 'b'];
  let changeSink = async () => {};
  let failSave = false;
  let receive;
  let componentState;
  let state;
  const audio = {
    sinkId: '', paused: false,
    pause() { this.paused = true; },
    async setSinkId(id) { calls.push(id); await changeSink(id); this.sinkId = id; },
  };
  const storage = {
    getItem: key => saved.get(key),
    setItem(key, value) {
      if (failSave) throw new Error('disk full');
      saved.set(key, value);
      writes.push(JSON.parse(value));
    },
  };
  const options = {
    nativeOutput,
    storage,
    windowRef: {
      addEventListener: (event, listener) => windowListeners.set(event, listener),
      removeEventListener: event => windowListeners.delete(event),
    },
    mediaDevices: {
      async enumerateDevices() {
        return [
          { kind: 'audioinput', deviceId: 'mic', label: 'Microphone' },
          { kind: 'audiooutput', deviceId: 'default', label: 'Default' },
          ...devices.map(id => ({ kind: 'audiooutput', deviceId: id, label: `Channel ${id}` })),
        ];
      },
      addEventListener: (event, listener) => deviceListeners.set(event, listener),
      removeEventListener: event => deviceListeners.delete(event),
    },
    bridge: {
      onState(callback) { receive = callback; return () => { receive = null; }; },
      onComponentState(callback) { componentState = callback; return () => { componentState = null; }; },
    },
  };
  const output = getPlaybackOutput(audio, options);
  output.subscribe(next => { state = next; });
  return {
    audio, output, calls, writes, saved, windowListeners, deviceListeners,
    get state() { return state; },
    savedPreference: () => JSON.parse(saved.get(PLAYBACK_OUTPUT_KEY) || 'null'),
    setDevices: values => { devices = values; },
    setChangeSink: callback => { changeSink = callback; },
    failSave: () => { failSave = true; },
    receive: value => receive(value),
    componentState: value => componentState(value),
    hasSubscription: () => Boolean(receive),
    storageEvent: preference => {
      const value = JSON.stringify(preference);
      saved.set(PLAYBACK_OUTPUT_KEY, value);
      windowListeners.get('storage')({ key: PLAYBACK_OUTPUT_KEY, newValue: value, storageArea: storage });
    },
    reinitialize: () => getPlaybackOutput(audio, options),
  };
}

test('an automatic browser device disappearing preserves default playback before native audio is used', async t => {
  const { getPlaybackOutput } = await loadModuleExports(path.resolve('public/js/playback/features/output-device.js'), { setTimeout, clearTimeout });
  const audio = new EventTarget();
  Object.assign(audio, { sinkId: '', paused: false, pause() { this.paused = true; },
    async setSinkId(id) {
      if (id) throw Object.assign(new Error('device disappeared'), { name: 'NotFoundError' });
      this.sinkId = id;
    },
  });
  const output = getPlaybackOutput(audio, {
    windowRef: {}, storage: { getItem: () => null, setItem: () => assert.fail('failed choice cannot be saved') },
    mediaDevices: { enumerateDevices: async () => [{ kind: 'audiooutput', deviceId: 'vanished', label: 'Gone' }] },
    nativeBridge: { onFault: () => () => {}, invoke: async () => ({ ok: true, data: [] }) },
  });
  t.after(() => output.dispose());
  await output.prepare();
  assert.equal(await output.select('vanished'), false);
  assert.equal(audio.sinkId, '');
  assert.equal(audio.paused, false);
  await output.prepare();
});

test('component preparation keeps browser playback available and preserves a pending native device', async () => {
  let ready = false;
  const selected = [];
  const native = {
    enumerate: async () => {
      if (!ready) { const error = new Error('preparing'); error.code = 'AUDIO_COMPONENT_NOT_READY'; throw error; }
      return [{ deviceId: 'asio:studio', name: 'Studio', backend: 'asio' }];
    },
    select: async id => selected.push(id), browser: async () => {}, prepare: async () => {}, dispose() {},
  };
  const browser = await fixture(null, native);
  await browser.output.prepare();
  assert.equal(browser.audio.paused, false);
  const preference = { deviceId: 'asio:studio', name: 'Studio', backend: 'asio' };
  const f = await fixture(preference, native);
  await assert.rejects(f.output.prepare());
  assert.equal(f.savedPreference().deviceId, preference.deviceId);
  assert.equal(f.writes.length, 0);
  ready = true;
  f.componentState({ status: 'ready' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(selected, ['asio:studio']);
  f.output.dispose();
  browser.output.dispose();
});

test('a saved ASIO choice can switch to the system output while the component is preparing', async t => {
  const calls = [];
  const f = await fixture({ deviceId: 'asio:studio', name: 'Studio' }, {
    async enumerate() { throw Object.assign(new Error('preparing'), { code: 'AUDIO_COMPONENT_NOT_READY' }); },
    async browser(id) { calls.push(id); },
    async prepare() {}, dispose() {},
  });
  t.after(() => f.output.dispose());
  await assert.rejects(f.output.prepare());
  assert.equal(await f.output.select(''), true);
  await f.output.prepare();
  assert.deepEqual(calls, ['']);
  assert.equal(f.savedPreference().deviceId, '');
});

test('native output choices reach their backend, persist after success and never use setSinkId as a fake backend', async () => {
  const calls = [];
  let reject = false;
  const native = {
    enumerate: async () => [{ deviceId: 'waveout:port', name: 'WaveOut: Studio', backend: 'waveout' }],
    select: async id => { calls.push(['native', id]); if (reject) throw new Error('disconnected'); },
    browser: async id => calls.push(['browser', id]),
    prepare: async () => calls.push(['prepare']),
    dispose: () => calls.push(['dispose']),
  };
  const f = await fixture(null, native);
  await f.output.prepare();
  assert.equal(await f.output.select('waveout:port'), true);
  assert.deepEqual(f.calls, []);
  assert.ok(calls.some(call => call[0] === 'native' && call[1] === 'waveout:port'));
  assert.equal(f.savedPreference().deviceId, 'waveout:port');
  reject = true;
  assert.equal(await f.output.select('waveout:port'), false);
  await assert.rejects(f.output.prepare(), /输出通道不可用/);
  assert.equal(f.audio.paused, true);
  assert.equal(await f.output.select(''), true);
  await f.output.prepare();
  f.output.dispose();
  assert.deepEqual(calls.at(-1), ['dispose']);
});

for (const interruption of ['a newer synchronized preference', 'disposal']) {
  test(`ASIO channel enumeration cannot save after ${interruption}`, async (t) => {
    const enumerating = Promise.withResolvers();
    const finishEnumeration = Promise.withResolvers();
    let opened = false;
    let refreshPending = true;
    let actualDevice = '';
    const native = {
      async enumerate() {
        if (opened && refreshPending) {
          refreshPending = false;
          enumerating.resolve();
          await finishEnumeration.promise;
        }
        return [{ deviceId: 'asio:studio', name: 'Studio', backend: 'asio' }];
      },
      async select(id) { actualDevice = id; opened = true; },
      async browser(id) { actualDevice = id; },
      async prepare() {},
      dispose() {},
    };
    const f = await fixture(null, native);
    t.after(() => f.output.dispose());
    await f.output.prepare();
    const selection = f.output.select('asio:studio');
    await enumerating.promise;
    if (interruption === 'disposal') f.output.dispose();
    else f.storageEvent({ deviceId: 'b', name: 'Channel b' });
    finishEnumeration.resolve();

    assert.equal(await selection, false);
    if (interruption !== 'disposal') {
      await f.output.prepare();
      assert.equal(actualDevice, 'b');
      assert.equal(f.state.deviceId, 'b');
      assert.equal(f.savedPreference().deviceId, 'b');
    }
    assert.equal(f.writes.length, 0);
  });
}

test('output selection applies to the media element before saving and restores the saved device', async () => {
  const f = await fixture({ deviceId: 'a', name: 'Channel a' });
  await f.output.prepare();
  assert.deepEqual(f.calls, ['a']);
  assert.equal(f.writes.length, 0);
  assert.equal(f.reinitialize(), f.output, 'one owner per audio element');
  f.setChangeSink(async id => {
    assert.equal(id, 'b');
    assert.equal(f.savedPreference().deviceId, 'a', 'keep the old preference until the switch succeeds');
  });
  assert.equal(await f.output.select('b'), true);
  assert.equal(f.audio.sinkId, 'b');
  assert.equal(f.savedPreference().deviceId, 'b');
  assert.deepEqual(Array.from(f.state.devices, item => item.deviceId), ['a', 'b']);
  f.output.dispose();
});

test('switch failure preserves the usable channel and save failure is reported without undoing a successful switch', async () => {
  const f = await fixture({ deviceId: 'a', name: 'Channel a' });
  await f.output.prepare();
  f.setChangeSink(async () => { throw Object.assign(new Error('device denied'), { name: 'NotAllowedError' }); });
  assert.equal(await f.output.select('b'), false);
  assert.equal(f.state.deviceId, 'a');
  assert.equal(f.audio.sinkId, 'a');
  assert.equal(f.savedPreference().deviceId, 'a');
  const switchError = f.state.message;
  await f.output.prepare();
  f.setChangeSink(async () => {});
  f.failSave();
  assert.equal(await f.output.select('b'), true);
  assert.equal(f.audio.sinkId, 'b');
  assert.equal(f.state.deviceId, 'b');
  assert.equal(f.savedPreference().deviceId, 'a');
  assert.ok(f.state.message);
  assert.notEqual(f.state.message, switchError);
  f.output.dispose();
});

test('a missing saved output blocks playback without falling back and reconnecting restores it without starting music', async () => {
  const f = await fixture({ deviceId: 'missing', name: 'My output' });
  await assert.rejects(f.output.prepare(), /输出通道不可用/);
  assert.equal(f.state.deviceId, 'missing');
  assert.deepEqual(f.calls, []);
  assert.equal(f.audio.paused, true);
  assert.equal(f.savedPreference().deviceId, 'missing');
  f.setDevices(['missing']);
  await f.output.refresh();
  await f.output.prepare();
  assert.equal(f.audio.sinkId, 'missing');
  assert.equal(f.audio.paused, true);
  f.setDevices([]);
  await f.deviceListeners.get('devicechange')();
  await assert.rejects(f.output.prepare(), /输出通道不可用/);
  assert.equal(f.audio.sinkId, 'missing');
  assert.equal(await f.output.select(''), true, 'the user can explicitly return to the default output');
  await f.output.prepare();
  assert.equal(f.audio.sinkId, '');
  f.output.dispose();
});

test('newer output choices supersede pending switches and playback waits for the final selection', async () => {
  const f = await fixture();
  await f.output.prepare();
  let finishFirst;
  let started;
  const firstStarted = new Promise(resolve => { started = resolve; });
  f.setChangeSink(id => id === 'a' ? new Promise(resolve => { finishFirst = resolve; started(); }) : Promise.resolve());
  const first = f.output.select('a');
  await firstStarted;
  const ready = f.output.prepare();
  const second = f.output.select('b');
  finishFirst();
  assert.equal(await first, false);
  await ready;
  assert.equal(await second, true);
  assert.equal(f.audio.sinkId, 'b');
  assert.deepEqual(f.writes.map(value => value.deviceId), ['b']);
  f.output.dispose();
});

test('resuming waits for a native output selected while the original device is preparing', async t => {
  const [{ createPlaybackControls }, outputModule] = await loadModuleExports(
    ['playback-controls', 'output-device'].map(name => path.resolve(`public/js/playback/features/${name}.js`)),
  );
  const preparingA = Promise.withResolvers();
  const finishA = Promise.withResolvers();
  const enumeratingB = Promise.withResolvers();
  const finishB = Promise.withResolvers();
  let selected = '';
  let prepared = '';
  const plays = [];
  const native = {
    async enumerate() {
      if (selected === 'wasapi:a') {
        enumeratingB.resolve();
        await finishB.promise;
      }
      return ['a', 'b'].map(name => ({ deviceId: `wasapi:${name}`, backend: 'wasapi', name }));
    },
    async select(id) { selected = id; },
    async prepare() {
      const id = selected;
      if (id === 'wasapi:a') {
        preparingA.resolve();
        await finishA.promise;
      }
      prepared = id;
    },
    dispose() {},
  };
  const f = await fixture({ deviceId: 'wasapi:a', name: 'A' }, native, outputModule);
  t.after(() => f.output.dispose());
  await f.output.select('wasapi:a');
  Object.assign(f.audio, { paused: true, dataset: { trackId: 'song' }, src: 'https://example.test/song.mp3',
    play() { plays.push([selected, prepared]); this.paused = false; },
  });
  const controls = createPlaybackControls({
    playbackState: { current: { id: 'song', source: 'qq' }, selectedSource: 'qq' },
    getPlaybackAudio: () => f.audio, renderPlayback() {}, showError: assert.fail,
  });
  const resuming = controls.togglePlayback();
  await preparingA.promise;
  const switching = f.output.select('wasapi:b');
  await enumeratingB.promise;
  finishA.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(plays, []);
  finishB.resolve();
  await switching;
  await resuming;
  assert.deepEqual(plays, [['wasapi:b', 'wasapi:b']]);
});

test('other windows synchronize without writing back and processing defers a change until the original channel is safe', async () => {
  const f = await fixture();
  await f.output.prepare();
  f.storageEvent({ deviceId: 'a', name: 'Channel a' });
  await f.output.prepare();
  assert.equal(f.audio.sinkId, 'a');
  assert.equal(f.writes.length, 0);
  f.receive({ revision: 2, internalSource: true, running: true });
  assert.equal(await f.output.select('b'), false);
  assert.equal(f.audio.sinkId, 'a');
  f.storageEvent({ deviceId: 'b', name: 'Channel b' });
  await assert.rejects(f.output.prepare(), /输出通道不可用/);
  assert.equal(f.audio.paused, true);
  let notifications = 0;
  const unsubscribe = f.output.subscribe(() => notifications++);
  f.receive({ revision: 4, internalSource: true, running: true, level: 0.8 });
  assert.equal(notifications, 1, 'a level-only revision keeps the initial output snapshot');
  unsubscribe();
  f.receive({ revision: 3, running: false });
  assert.equal(f.state.processing, true, 'stale idle state cannot unlock an active processor');
  f.receive({ revision: 5, internalSource: true, running: false });
  await f.output.prepare();
  assert.equal(f.audio.sinkId, 'b');
  assert.equal(f.writes.length, 0);
  f.output.dispose();
  assert.equal(f.windowListeners.size, 0);
  assert.equal(f.deviceListeners.size, 0);
  assert.equal(f.hasSubscription(), false);
});

test('actual recovery keeps the internal output locked while safe deferred restoration permits the next playback', async () => {
  const f = await fixture();
  await f.output.prepare();
  f.receive({ internalSource: true, pendingRecovery: true, recoveryDeferred: false });
  assert.equal(await f.output.select('a'), false);
  f.receive({ internalSource: true, pendingRecovery: true, recoveryDeferred: true });
  assert.equal(await f.output.select('a'), true);
  await f.output.prepare();
  assert.equal(f.audio.sinkId, 'a');
  f.output.dispose();
});

test('assistant startup waits for an in-flight output switch and holds synchronized preferences until processing stops', async () => {
  const f = await fixture();
  await f.output.prepare();
  let finishSwitch;
  let started;
  const switching = new Promise(resolve => { started = resolve; });
  f.setChangeSink(id => id === 'a' ? new Promise(resolve => { finishSwitch = resolve; started(); }) : Promise.resolve());
  const selection = f.output.select('a');
  await switching;
  let assistantStarted = false;
  const start = f.output.lockWhile(async () => {
    assert.equal(f.audio.sinkId, 'a');
    assert.equal(f.savedPreference().deviceId, 'b', 'the earlier switch must not overwrite a newer synchronized preference');
    assistantStarted = true;
    f.receive({ starting: true, internalSource: true });
    f.receive({ running: true, internalSource: true });
    return { ok: true };
  });
  assert.equal(await f.output.select('b'), false, 'the startup lock rejects new local selections');
  f.storageEvent({ deviceId: 'b', name: 'Channel b' });
  assert.equal(assistantStarted, false);
  finishSwitch();
  assert.equal(await selection, true);
  assert.equal((await start).ok, true);
  assert.equal(f.audio.sinkId, 'a');
  await assert.rejects(f.output.prepare(), /输出通道不可用/, 'a pending synchronized preference keeps this window paused');
  f.receive({ running: false, internalSource: true });
  await f.output.prepare();
  assert.equal(f.audio.sinkId, 'b');
  f.output.dispose();
});

test('failed assistant startup releases its lock and applies a synchronized preference', async () => {
  const f = await fixture();
  await f.output.prepare();
  await assert.rejects(f.output.lockWhile(async () => {
    f.storageEvent({ deviceId: 'b', name: 'Channel b' });
    throw new Error('startup failed');
  }), /startup failed/);
  await f.output.prepare();
  assert.equal(f.state.processing, false);
  assert.equal(f.audio.sinkId, 'b');
  f.output.dispose();
});

test('startup also waits for a selection queued before device enumeration starts', async () => {
  const f = await fixture();
  await f.output.prepare();
  const selection = f.output.select('a');
  const started = f.output.lockWhile(async () => {
    assert.equal(f.audio.sinkId, 'a');
    return true;
  });
  assert.equal(await selection, true);
  assert.equal(await started, true);
  f.output.dispose();
});
