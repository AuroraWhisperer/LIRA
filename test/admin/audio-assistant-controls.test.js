'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');
const entry = path.resolve('public/js/admin/audio-assistant-controls.js');

async function createControlsFixture({ enabled = false, selected = false, visible = false, outputSwitch = null, configure, start, toast = () => {} } = {}) {
  const nodes = new Map();
  function getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, Object.assign(new EventTarget(), {
      dataset: {}, hidden: false, querySelectorAll: () => [], replaceChildren(...children) { this.children = children; },
    }));
    return nodes.get(id);
  }
  const page = getElementById('otherAudioAssistantFeature');
  const mainPage = getElementById('otherAssistantPage');
  const panel = getElementById('audioAssistantPanel');
  if (outputSwitch) nodes.set('music-player', {
    sinkId: '', pause() {}, async setSinkId() { await outputSwitch(); },
  });
  page.hidden = !selected;
  mainPage.classList = { contains: (name) => name === 'active' && visible };
  page.closest = (selector) => selector === '.main-page' ? mainPage : null;
  page.querySelector = () => ({ setAttribute() {}, firstElementChild: { style: {} } });
  panel.matches = () => false;
  const observed = new Map();
  let notify;
  let subscriptions = 0;
  let receiveState;
  const calls = [];
  const { initAudioAssistantControls } = await loadModuleExports(entry, {
    document: Object.assign(new EventTarget(), { getElementById }),
    ...(outputSwitch ? { navigator: { mediaDevices: { async enumerateDevices() { return []; } } } } : {}),
    Option: function (name, id) { this.textContent = name; this.value = id; },
    setTimeout, clearTimeout,
    MutationObserver: class {
      constructor(callback) { notify = callback; }
      observe(target, options) { observed.set(target, options.attributeFilter); }
      disconnect() { observed.clear(); }
    },
  }, { moduleFixtures: new Map([[path.resolve('public/js/shared/toast.js'), { toast }]]) });
  const controls = initAudioAssistantControls({ enabled: () => enabled, signal: new AbortController().signal,
    bridge: {
      onState(listener) { receiveState = listener; subscriptions++; return () => subscriptions--; },
      async invoke({ op, value }) {
        calls.push(op);
        if (op === 'configure' && configure) return { ok: await configure(value) };
        if (op === 'start' && start) return start();
        return { ok: true, state: { ready: true, status: '音乐来源和设备已刷新。' } };
      },
    },
  });
  function mutate(target, attribute) {
    if (observed.get(target)?.includes(attribute)) notify();
  }
  return {
    controls, calls,
    node: getElementById,
    receive(state) { receiveState(state); },
    get subscriptions() { return subscriptions; },
    select(value) { page.hidden = !value; mutate(page, 'hidden'); },
    show(value) { visible = value; mutate(mainPage, 'class'); },
    enable(value) { enabled = value; controls.setEnabled(value); },
    setActive(checked) {
      const event = new Event('change');
      Object.defineProperty(event, 'target', { value: { checked, matches: selector => selector === '[data-audio-active]' } });
      page.dispatchEvent(event);
    },
  };
}

test('stopping while the player output is switching cancels the waiting assistant start', async (t) => {
  for (const cancel of ['toggle', 'disable', 'dispose']) {
    const switching = Promise.withResolvers();
    const release = Promise.withResolvers();
    const fixture = await createControlsFixture({ enabled: true, outputSwitch: async () => {
      switching.resolve();
      await release.promise;
    } });
    t.after(() => fixture.controls.dispose());
    await new Promise(resolve => setImmediate(resolve));
    fixture.setActive(true);
    await switching.promise;
    assert.deepEqual(fixture.calls, ['get']);
    if (cancel === 'toggle') fixture.setActive(false);
    else if (cancel === 'disable') fixture.enable(false);
    else fixture.controls.dispose();
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fixture.calls, cancel === 'dispose' ? ['get'] : ['get', 'stop'], cancel);
  }
});

test('device source rendering maps each source to its setting without losing missing selections', async (t) => {
  const fixture = await createControlsFixture({ selected: true, visible: true });
  t.after(() => fixture.controls.dispose());
  const state = {
    ready: true, source: 'input', status: '设置已保存。',
    inputs: [{ id: 'mic', name: 'USB Microphone' }], outputs: [{ id: 'speakers', name: 'Studio Out 1/2' }],
    settings: { inputId: 'mic', inputChannels: 'mono:2', inputMusic: false },
    inputDevice: { channels: 4, sampleRate: 48000 },
  };
  fixture.receive(state);
  assert.equal(fixture.node('audioAssistantInput').dataset.audioSetting, 'inputId');
  assert.equal(fixture.node('audioAssistantInput').value, 'mic');
  assert.equal(fixture.node('audioAssistantInputChannels').value, 'mono:2');
  const options = fixture.node('audioAssistantInput').children;
  fixture.receive({ ...state, level: 0.5, position: 3, revision: 2 });
  assert.equal(fixture.node('audioAssistantInput').children, options);
  fixture.show(false);
  fixture.receive({ ...state, source: 'loopback', inputDevice: null, inputError: '输入设备不可用',
    settings: { loopbackId: 'unplugged', inputChannels: 'auto' } });
  assert.equal(fixture.node('audioAssistantInput').value, 'mic');
  fixture.show(true);
  assert.equal(fixture.node('audioAssistantInput').dataset.audioSetting, 'loopbackId');
  assert.equal(fixture.node('audioAssistantInput').value, 'unplugged');
});

test('manually choosing an original channel over a retired mixer setting survives a stale inventory', async (t) => {
  const saved = Promise.withResolvers();
  const patches = [];
  const fixture = await createControlsFixture({ selected: true, visible: true, configure: async (patch) => {
    patches.push(patch);
    await saved.promise;
    return true;
  } });
  t.after(() => fixture.controls.dispose());
  await new Promise(resolve => setImmediate(resolve));
  const state = {
    ready: true, source: 'auto', status: '设置已保存。',
    outputs: [{ id: 'original', name: 'Studio Virtual Out 1/2' }, { id: 'monitor', name: 'Studio Analog Out 1/2' }],
    settings: { cableId: 'original', outputId: 'monitor' },
  };
  fixture.receive(state);
  const cable = fixture.node('audioAssistantCable');
  assert.equal(cable.value, 'original');
  const mixerState = { ...state, settings: { ...state.settings, mixerSplit: true } };
  fixture.receive(mixerState);
  assert.equal(cable.value, '');
  assert.ok(!cable.children.some(option => option.value === 'mixer-split'));

  cable.value = 'original';
  cable.dataset.audioSetting = 'cableId';
  cable.matches = selector => selector === 'select[data-audio-setting], input[type="checkbox"][data-audio-setting]';
  const change = new Event('change');
  Object.defineProperty(change, 'target', { value: cable });
  fixture.node('otherAudioAssistantFeature').dispatchEvent(change);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(patches.length, 1);
  assert.equal(patches[0].cableId, 'original');
  assert.equal(Object.keys(patches[0]).length, 1);
  fixture.receive({ ...mixerState, revision: 2 });
  assert.equal(cable.value, 'original', 'A stale inventory must not overwrite the pending manual selection');
  fixture.receive({ ...state, revision: 3 });
  saved.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cable.value, 'original');
  assert.equal(fixture.node('audioAssistantOutput').value, 'monitor');
});

test('starting with retired options clears them together and requires a successful save', async (t) => {
  for (const ok of [true, false]) {
    const patches = [];
    const fixture = await createControlsFixture({ enabled: true, configure: patch => { patches.push({ ...patch }); return ok; } });
    t.after(() => fixture.controls.dispose());
    await new Promise(resolve => setImmediate(resolve));
    fixture.receive({ ready: true, original: true, settings: { mixerSplit: true, cableId: 'old', outputId: 'monitor' } });
    fixture.setActive(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(patches, [{ cableId: '', original: false }]);
    assert.deepEqual(fixture.calls, ok ? ['get', 'configure', 'start'] : ['get', 'configure']);
  }
});

test('routing menus list the available interfaces and disallow the same endpoint across interfaces', async (t) => {
  const fixture = await createControlsFixture({ selected: true, visible: true });
  t.after(() => fixture.controls.dispose());
  const outputs = [{ id: 'A', name: 'Speakers' }, { id: 'B', name: 'Speakers' }];
  const outputChoices = [...outputs, { id: 'wasapi:default', name: 'WASAPI：系统默认输出' },
    { id: 'directsound:a', name: 'DirectSound：Speakers' }, { id: 'waveout:b', name: 'WaveOut：Speakers' }];
  const option = (control, value) => fixture.node(control).children.find(item => item.value === value);
  const state = { ready: true, source: 'auto', outputs, outputChoices, settings: { cableId: 'A', outputId: 'waveout:b' } };
  fixture.receive(state);
  assert.equal(option('audioAssistantCable', 'B').disabled, true);
  assert.equal(option('audioAssistantOutput', 'A').disabled, true);
  assert.equal(option('audioAssistantOutput', 'directsound:a').disabled, true);
  assert.equal(option('audioAssistantOutput', 'waveout:b').disabled, false, 'Matching device names are not matching endpoints');
  fixture.receive({ ...state, source: 'loopback', inputDevice: { id: 'B', channels: 2, sampleRate: 48000 },
    settings: { ...state.settings, loopbackId: '', outputId: 'wasapi:default' } });
  assert.equal(option('audioAssistantOutput', '').disabled, true);
  assert.equal(option('audioAssistantOutput', 'waveout:b').disabled, true);
  assert.equal(option('audioAssistantInput', 'B').disabled, true);
  assert.equal(option('audioAssistantOutput', 'A').disabled, false, 'A hidden original channel does not constrain loopback');
});

test('a routing conflict lets the user release both selections together before retrying', async (t) => {
  const patches = [];
  const notices = [];
  const state = { ready: true, source: 'auto', settings: { cableId: 'realtek', outputId: 'directsound:broadcast' },
    status: '原声通道正被其他活跃音频会话占用。 通道信息：所选原声通道：Realtek；Windows 活跃音频会话：NVIDIA Broadcast。' };
  const fixture = await createControlsFixture({
    enabled: true,
    start: () => ({ ok: false, error: state.status, state }),
    configure: patch => { patches.push({ ...patch }); return true; },
    toast: (_, options) => { notices.push(options); },
  });
  t.after(() => fixture.controls.dispose());
  fixture.setActive(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(fixture.calls, ['get', 'start'], 'A failure alone must not change the selected devices');
  assert.equal(typeof notices.at(-1).onClick, 'function');
  await notices.at(-1).onClick();
  assert.deepEqual(patches, [{ cableId: '', outputId: '' }]);
  assert.deepEqual(fixture.calls, ['get', 'start', 'configure'], 'Playback is still started by the user');

  const noSpare = { ...state, settings: { ...state.settings, cableId: '' }, status: '没有空闲的独立原声通道。' };
  fixture.receive(noSpare);
  const previousAction = notices.at(-1).onClick;
  assert.equal(typeof previousAction, 'function', 'Changing just the original channel can leave the final output pinned');
  fixture.receive({ ...noSpare, settings: { cableId: '', outputId: '' } });
  assert.equal(notices.at(-1).onClick, undefined, 'Already automatic selections need different guidance');
  await previousAction();
  assert.equal(patches.length, 1, 'An old notice must not overwrite a newer routing choice');
});

test('disabled audio assistant stays idle when login restores its selection inside the hidden toolbox', async (t) => {
  const fixture = await createControlsFixture();
  t.after(() => fixture.controls.dispose());
  fixture.select(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fixture.calls, [], 'Restoring a selected panel is not opening the toolbox');
  fixture.show(true);
  fixture.select(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fixture.calls, ['get'], 'Opening the selected settings must initialize only once');
  fixture.show(false);
  fixture.show(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fixture.calls, ['get']);
});

test('audio settings initialize only when both the toolbox and their selected panel are visible', async (t) => {
  for (const state of [
    { selected: false, visible: true },
    { selected: true, visible: false },
    { selected: true, visible: true },
  ]) {
    const fixture = await createControlsFixture(state);
    t.after(() => fixture.controls.dispose());
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(fixture.calls, state.selected && state.visible ? ['get'] : []);
    fixture.show(true);
    fixture.select(true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(fixture.calls, ['get']);
  }
});

test('enabling the audio assistant loads it outside the toolbox and disposal releases its observers', async () => {
  for (const enabled of [false, true]) {
    const fixture = await createControlsFixture({ enabled });
    try {
      if (!enabled) fixture.enable(true);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(fixture.calls, ['get']);
      assert.equal(fixture.subscriptions, 1);
    } finally { fixture.controls.dispose(); }
    fixture.show(true);
    fixture.select(true);
    assert.equal(fixture.subscriptions, 0);
    assert.deepEqual(fixture.calls, ['get']);
  }
});

test('music sources hide unrecognized background apps without changing source IDs', async () => {
  const { getAudioSourceOptions } = await loadModuleExports(entry);
  const options = getAudioSourceOptions([
    { id: 'pid:1', name: 'msedge · PID 1' },
    { id: 'pid:2', name: 'HP.OMEN.VadRedirectHelper · PID 2' },
    { id: 'pid:3', name: 'QQMusic · 晴天 · 周杰伦' },
    { id: 'pid:4', name: 'WeSing · PID 4' },
    { id: 'pid:5', name: 'cloudmusic · PID 5' },
    { id: 'pid:6', name: 'KuGou · PID 6' },
  ]);
  assert.deepEqual(Array.from(options, ({ id }) => id).filter((id) => id.startsWith('pid:')), ['pid:1', 'pid:3', 'pid:4', 'pid:5', 'pid:6']);
});

test('duplicate browser audio sources remain distinguishable and a previously selected unknown app stays available', async () => {
  const { getAudioSourceOptions } = await loadModuleExports(entry);
  const apps = [
    { id: 'pid:12', name: 'msedge · PID 12' },
    { id: 'pid:34', name: 'msedge · PID 34' },
    { id: 'pid:56', name: 'unknown · PID 56' },
  ];
  const options = getAudioSourceOptions(apps, 'pid:56');
  const names = ['pid:12', 'pid:34'].map(id => options.find((option) => option.id === id).name);
  assert.notEqual(names[0], names[1]);
  assert.ok(options.some((option) => option.id === 'pid:56'));
});

test('input channel choices expose actual mono channels and stereo pairs without inventing extra devices', async () => {
  const { getAudioInputChannels } = await loadModuleExports(entry);
  assert.deepEqual(Array.from(getAudioInputChannels(1), option => option.id), ['auto', 'mono:0']);
  assert.deepEqual(Array.from(getAudioInputChannels(4), option => option.id),
    ['auto', 'stereo:0', 'mono:0', 'mono:1', 'stereo:2', 'mono:2', 'mono:3']);
  assert.deepEqual(Array.from(getAudioInputChannels(), option => option.id), ['auto']);
});

test('audio parameter writes retain a newer same-value edit while earlier requests complete', async () => {
  const { createAudioParameterQueue } = await loadModuleExports(entry);
  const sends = [];
  const completions = [];
  const queue = createAudioParameterQueue((value) => {
    sends.push(JSON.parse(JSON.stringify(value)));
    return new Promise((resolve) => completions.push(resolve));
  }, () => {});
  queue.change('semitones', 1);
  const first = queue.flush();
  await new Promise((resolve) => setImmediate(resolve));
  queue.change('semitones', 2);
  const second = queue.flush();
  queue.change('semitones', 1);
  completions[0](true);
  await first;
  assert.equal(queue.pending.semitones, 1, 'The newer edit must not be cleared just because its value matches an older request');
  const third = queue.flush();
  await new Promise((resolve) => setImmediate(resolve));
  completions[1](true);
  await second;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queue.pending.semitones, 1);
  completions[2](true);
  assert.equal(await third, true);
  assert.deepEqual(sends, [{ semitones: 1 }, { semitones: 2 }, { semitones: 1 }]);
  assert.equal(Object.keys(queue.pending).length, 0);
});

test('audio parameter queue reports failed changes before a caller starts playback and can retry', async () => {
  const { createAudioParameterQueue } = await loadModuleExports(entry);
  let success = false;
  const queue = createAudioParameterQueue(async () => success, () => {});
  queue.change('volume', 0);
  assert.equal(await queue.flush(), false);
  assert.equal(await queue.flush(), true, 'A handled failure must not block later device refresh or file selection');
  success = true;
  queue.change('volume', 0);
  assert.equal(await queue.flush(), true);
});

test('an installed ASIO driver and its saved channel remain selectable, while missing channels are unavailable', async t => {
  const f = await createControlsFixture({ selected: true, visible: true });
  t.after(() => f.controls.dispose());
  for (const [choices, disabled] of [
    [[{ id: 'asio:Studio', name: 'ASIO：Studio（驱动，连接待检查）' },
      { id: 'asio:Studio|2', name: 'ASIO：Studio · 声道 3 / 4（连接待检查）' }], false],
    [[{ id: 'asio:Studio', name: 'ASIO：Studio · Left / Right' }], true],
    [[], true],
  ]) {
    f.receive({ ready: true, settings: { outputId: 'asio:Studio|2' }, outputChoices: choices });
    const selected = f.node('audioAssistantOutput').children.find(item => item.value === 'asio:Studio|2');
    assert.match(selected.textContent, disabled ? /已断开/ : /3.*4/);
    assert.ok(!f.node('audioAssistantOutput').children.some(item => item.textContent.includes('待检查')));
    assert.equal(selected.disabled, disabled);
  }
});

test('starting during a volume acknowledgement waits for that single write and its result', async () => {
  const { createAudioParameterQueue } = await loadModuleExports(entry);
  for (const ok of [true, false]) {
    const receipt = Promise.withResolvers();
    const sent = [];
    const queue = createAudioParameterQueue(patch => { sent.push(patch.volume); return receipt.promise; }, () => {});
    queue.change('volume', 85);
    const first = queue.flush();
    await new Promise(resolve => setImmediate(resolve));
    const beforeStart = queue.flush();
    receipt.resolve(ok);
    assert.deepEqual(await Promise.all([first, beforeStart]), [ok, ok]);
    assert.deepEqual(sent, [85]);
  }
});

test('start waits for every outstanding configuration even when the final edit succeeds', async () => {
  const { createAudioParameterQueue } = await loadModuleExports(entry);
  const volume = Promise.withResolvers();
  const sent = [];
  const queue = createAudioParameterQueue(patch => {
    sent.push(Object.keys(patch));
    return 'volume' in patch ? volume.promise : true;
  }, () => {});
  queue.change('volume', 85);
  const first = queue.flush();
  await new Promise(resolve => setImmediate(resolve));
  queue.change('semitones', 2);
  const beforeStart = queue.flush();
  volume.resolve(false);
  assert.equal(await first, false);
  assert.equal(await beforeStart, false);
  assert.deepEqual(sent, [['volume'], ['semitones']]);
  queue.change('semitones', 3);
  assert.equal(await queue.flush(), true);
});

test('stopping still reaches the running assistant when an outstanding volume save fails', async t => {
  const sent = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  const volumes = [];
  const fixture = await createControlsFixture({ enabled: true, configure({ volume }) {
    volumes.push(volume);
    if (volumes.length > 1) return true;
    sent.resolve();
    return receipt.promise;
  } });
  t.after(() => fixture.controls.dispose());
  fixture.receive({ ready: true, running: true });
  const editVolume = value => {
    const input = { tagName: 'INPUT', type: 'range', dataset: { audioSetting: 'volume' }, validity: { valid: true }, value };
    const event = new Event('input');
    Object.defineProperty(event, 'target', { value: { closest: () => input } });
    fixture.node('otherAudioAssistantFeature').dispatchEvent(event);
  };
  editVolume('85');
  await sent.promise;
  editVolume('90');
  fixture.setActive(false);
  receipt.resolve(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(volumes, [85, 90]);
  assert.equal(fixture.calls.at(-1), 'stop');
});
