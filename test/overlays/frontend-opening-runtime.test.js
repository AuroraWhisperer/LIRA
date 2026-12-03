'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');

const entry = (area, name) => path.join(__dirname, '../..', 'public', 'js', area, name);
const flush = () => new Promise(setImmediate);
const reply = (data) => ({ ok: true, json: async () => ({ ok: true, data }) });
const savedConfig = (extra = {}) => ({
  enabled: true,
  title: '开播准备中',
  subtitle: '欢迎来到直播间',
  name: '',
  footer: '一起听歌',
  quality: 'normal',
  trackMotion: 'heart',
  showNotes: true,
  showEq: true,
  audio: 'browser',
  volume: 0.35,
  audioUrl: '/opening-media/sample.ogg',
  characterUrl: '',
  ...extra,
});

function createDom() {
  const nodes = new Map();
  const timers = new Map();
  let nextTimer = 0;
  let now = 0;
  function element() {
    const attributes = new Map();
    const classes = new Set();
    const styles = new Map();
    return {
      listeners: new Map(),
      children: [],
      elements: [],
      dataset: {},
      hidden: false,
      isConnected: true,
      value: '',
      textContent: '',
      checked: false,
      srcWrites: 0,
      loadCount: 0,
      playCount: 0,
      paused: true,
      currentTime: 0,
      volume: 1,
      get src() { return attributes.get('src') || ''; },
      set src(value) { attributes.set('src', value); this.srcWrites += 1; },
      classList: {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
        toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name),
      },
      style: { setProperty: (name, value) => styles.set(name, value) },
      getAttribute: (name) => attributes.get(name) ?? null,
      setAttribute: (name, value) => attributes.set(name, String(value)),
      querySelectorAll: () => [],
      closest: () => null,
      removeAttribute: (name) => attributes.delete(name),
      append(node) { this.children.push(node); },
      replaceChildren(...children) { this.children = children; },
      addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(listener);
      },
      removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); },
      async dispatch(type, event = {}) {
        for (const listener of this.listeners.get(type) || []) await listener(event);
      },
      load() { this.loadCount += 1; },
      play() { this.playCount += 1; this.paused = false; return Promise.resolve(); },
      pause() { this.paused = true; },
    };
  }
  const document = {
    ...element(),
    documentElement: element(),
    body: element(),
    getElementById(id) {
      if (!nodes.has(id)) {
        const node = element(); node.id = id; nodes.set(id, node);
      }
      return nodes.get(id);
    },
    querySelector: () => document.getElementById('viewport'),
    createElement: element,
  };
  const window = {
    ...element(),
    setTimeout(callback, delay) {
      timers.set(++nextTimer, { callback, delay });
      return nextTimer;
    },
    clearTimeout(id) { timers.delete(id); },
  };
  window.parent = window;
  const motion = { ...element(), matches: false };
  const svg = document.getElementById('openingTrackSvg');
  svg.resets = 0;
  svg.pauseAnimations = () => { svg.paused = true; };
  svg.unpauseAnimations = () => { svg.paused = false; };
  svg.setCurrentTime = () => { svg.resets += 1; };
  const stage = document.getElementById('openingStage');
  stage.classList.add('is-disabled');
  return {
    document, window, timers, motion, svg, stage,
    advance(ms) { now += ms; },
    async tick(delay) {
      const timer = [...timers].find(([, value]) => value.delay === delay);
      assert.ok(timer, `expected a ${delay}ms timer`);
      timers.delete(timer[0]);
      await timer[1].callback();
      await flush();
    },
    globals(fetch, search = '') {
      return {
        document, window, fetch: (url, options) => String(url).includes('/api/component-styles/list')
          ? Promise.resolve(reply([])) : fetch(url, options), URL, URLSearchParams, AbortController,
        performance, Date: class extends Date { static now() { return now; } },
        HTMLElement: class {}, MutationObserver: class { observe() {} disconnect() {} },
        location: new URL(`http://127.0.0.1:3000/opening${search}`),
        matchMedia: () => motion,
        setTimeout: window.setTimeout,
        clearTimeout: window.clearTimeout,
      };
    },
  };
}

async function loadOverlay(dom, fetch, search) {
  await loadModuleExports(entry('overlays', 'opening.js'), dom.globals(fetch, search));
  await flush();
}

test('opening canvas receives media only from its parent and pauses on disconnect or disposal', async () => {
  const dom = createDom();
  const messages = [];
  dom.window.parent = { postMessage: message => messages.push(message) };
  const globals = dom.globals(() => { throw new Error('canvas must not fetch configuration'); }, '?componentPreview=1&sceneComponent=1');
  globals.requestAnimationFrame = callback => { callback(); };
  await loadModuleExports(entry('overlays', 'opening.js'), globals);
  assert.equal(messages[0].type, 'component-preview:ready');
  const receive = (type, values = {}, source = dom.window.parent) => dom.window.dispatch('message', {
    source, origin: 'null', data: { type: `component-preview:${type}`, ...values },
  });
  await receive('init', { config: { style: 'classic' } });
  assert.equal(messages.at(-1).type, 'component-preview:prepared');
  await receive('data', { data: savedConfig() }, {});
  assert.ok(dom.stage.classList.contains('is-disabled'));
  const classic = savedConfig({ style: 'classic', characterUrl: '/opening-character/upload.png' });
  await receive('data', { data: { enabled: true, style: 'bunny-loading', audio: 'none', audioUrl: '', styles: { classic } } });
  const audio = dom.document.getElementById('openingAudio');
  assert.equal(audio.src, '/opening-media/sample.ogg');
  assert.equal(dom.document.getElementById('openingAvatar').src, '/opening-character/upload.png');
  assert.equal(dom.stage.classList.contains('is-disabled'), false);
  await receive('data', { data: null });
  assert.equal(audio.paused, true);
  assert.equal(audio.getAttribute('src'), null);
  assert.equal(dom.stage.classList.contains('is-disabled'), true);
  await receive('data', { data: savedConfig() });
  await receive('dispose');
  assert.equal(audio.paused, true);
  assert.equal(audio.getAttribute('src'), null);
  await receive('data', { data: savedConfig() });
  assert.equal(audio.getAttribute('src'), null);
});

test('opening source polls while disabled and updates text without restarting media or motion', async () => {
  const dom = createDom();
  let config = savedConfig({ enabled: false });
  await loadOverlay(dom, async () => reply(config));
  const audio = dom.document.getElementById('openingAudio');
  assert.ok(dom.stage.classList.contains('is-disabled'));
  assert.equal(audio.getAttribute('src'), null);

  config = savedConfig();
  await dom.tick(1000);
  assert.equal(dom.stage.classList.contains('is-disabled'), false);
  assert.equal(audio.playCount, 1);
  assert.equal(dom.svg.resets, 1);
  const particles = dom.document.getElementById('openingParticles').children;
  audio.currentTime = 31;

  config = savedConfig({ title: '新标题', volume: 0.6 });
  await dom.tick(1000);
  await dom.tick(1000);
  assert.equal(dom.document.getElementById('openingTitle').textContent, '新标题');
  assert.equal(audio.currentTime, 31);
  assert.equal(audio.volume, 0.6);
  assert.equal(audio.srcWrites, 1);
  assert.equal(audio.loadCount, 1);
  assert.equal(audio.playCount, 1);
  assert.equal(dom.svg.resets, 1);
  assert.equal(dom.document.getElementById('openingParticles').children, particles);
  assert.equal(dom.document.listeners.get('visibilitychange').size, 1);

  config = savedConfig({ audioUrl: '/opening-media/next.ogg', characterUrl: '/opening-character/person.png' });
  await dom.tick(1000);
  assert.equal(audio.playCount, 2);
  assert.equal(dom.document.getElementById('openingAvatar').srcWrites, 1);
  config = savedConfig({ enabled: false });
  await dom.tick(1000);
  assert.ok(audio.paused);
  assert.equal(audio.currentTime, 0);
  assert.equal(audio.getAttribute('src'), null);
  assert.ok(dom.stage.classList.contains('is-disabled'));
  assert.ok(dom.svg.paused);
});

test('opening low quality stays paused after visibility changes and reduced motion changes', async () => {
  const dom = createDom();
  let config = savedConfig({ quality: 'low' });
  await loadOverlay(dom, async () => reply(config));
  assert.ok(dom.svg.paused);
  dom.document.hidden = true;
  await dom.document.dispatch('visibilitychange');
  dom.document.hidden = false;
  await dom.document.dispatch('visibilitychange');
  assert.ok(dom.svg.paused);
  assert.equal(dom.document.getElementById('openingParticles').children.length, 0);

  config = savedConfig();
  await dom.tick(1000);
  assert.equal(dom.svg.paused, false);
  dom.motion.matches = true;
  await dom.motion.dispatch('change');
  assert.ok(dom.svg.paused);
  config = savedConfig({ title: '减少动态效果' });
  await dom.tick(1000);
  assert.ok(dom.svg.paused);
  dom.motion.matches = false;
  await dom.motion.dispatch('change');
  assert.equal(dom.svg.paused, false);
  assert.deepEqual([...dom.timers.values()].map((timer) => timer.delay), [1000]);
});

test('opening polling retains the last config on failure and honors explicit URL overrides', async () => {
  const dom = createDom();
  let fail = false;
  let config = savedConfig();
  await loadOverlay(dom, async () => {
    if (fail) throw new Error('offline');
    return reply(config);
  }, '?audio=none&title=URL');
  assert.equal(dom.document.getElementById('openingTitle').textContent, 'URL');
  assert.equal(dom.document.getElementById('openingAudio').playCount, 0);
  fail = true;
  await dom.tick(1000);
  assert.equal(dom.stage.classList.contains('is-disabled'), false);
  fail = false;
  config = savedConfig({ title: '保存的标题', subtitle: '已恢复' });
  await dom.tick(1000);
  assert.equal(dom.document.getElementById('openingTitle').textContent, 'URL');
  assert.equal(dom.document.getElementById('openingSubtitle').textContent, '已恢复');
});

test('opening clears private text and browser audio on denied access and only resumes on authorized configuration', async () => {
  const dom = createDom();
  let allowed = true;
  await loadOverlay(dom, async () => allowed ? reply(savedConfig({ name: 'previous owner' })) : { ok: false, status: 423 });
  allowed = false;
  await dom.tick(1000);
  assert.equal(dom.stage.classList.contains('is-disabled'), true);
  assert.equal(dom.document.getElementById('openingName').textContent, '');
  assert.equal(dom.document.getElementById('openingAudio').getAttribute('src'), null);
  allowed = true;
  await dom.tick(1000);
  assert.equal(dom.stage.classList.contains('is-disabled'), false);
});

test('opening fetch is single-flight, bounded, and discarded after pagehide', async () => {
  const dom = createDom();
  const requests = [];
  await loadOverlay(dom, (_url, options) => new Promise((resolve, reject) => {
    requests.push({ resolve, signal: options.signal });
    if (requests.length === 1) {
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }
  }));
  assert.equal(requests.length, 1);
  assert.deepEqual([...dom.timers.values()].map((timer) => timer.delay), [5000]);
  await dom.tick(5000);
  assert.ok(requests[0].signal.aborted);
  // Start the next pending request without waiting for its response.
  const next = [...dom.timers.entries()].find(([, timer]) => timer.delay === 1000);
  assert.ok(next);
  dom.timers.delete(next[0]);
  const pending = next[1].callback();
  assert.equal(requests.length, 2);
  await dom.window.dispatch('pagehide');
  assert.ok(requests[1].signal.aborted);
  requests[1].resolve(reply(savedConfig()));
  await pending;
  await flush();
  assert.ok(dom.stage.classList.contains('is-disabled'));
  assert.equal(dom.timers.size, 0);
  assert.equal(dom.document.listeners.get('visibilitychange').size, 0);
  assert.equal(dom.motion.listeners.get('change').size, 0);
});

test('opening accepts only its parent config and preserves it over a late saved response', async () => {
  const dom = createDom();
  dom.window.parent = {};
  let resolveConfig;
  await loadOverlay(dom, () => new Promise((resolve) => { resolveConfig = resolve; }), '?title=OLD');
  const event = {
    source: dom.window.parent,
    origin: 'http://127.0.0.1:3000',
    data: { type: 'lira:opening-preview-config', config: savedConfig({ title: '正在编辑' }) },
  };
  await dom.window.dispatch('message', { ...event, source: {} });
  await dom.window.dispatch('message', { ...event, origin: 'https://other.test' });
  assert.ok(dom.stage.classList.contains('is-disabled'));
  await dom.window.dispatch('message', event);
  resolveConfig(reply(savedConfig({ title: '旧保存值' })));
  await flush();
  assert.equal(dom.document.getElementById('openingTitle').textContent, '正在编辑');
  assert.equal(dom.document.getElementById('openingAudio').playCount, 1);
  assert.equal(dom.timers.size, 0, 'parent owns preview updates without duplicate polling');
  await dom.window.dispatch('message', {
    ...event,
    data: { type: 'lira:opening-preview-config', config: savedConfig({ audioUrl: 'https://other.test/a.mp3', characterUrl: 'https://other.test/a.png' }) },
  });
  assert.equal(dom.document.getElementById('openingAudio').getAttribute('src'), null);
  assert.equal(dom.document.getElementById('openingAvatar').getAttribute('src'), null);
});

for (const failure of ['http', 'payload', 'network']) {
  test(`opening editor blocks writes after ${failure} read failure and retries before editing`, async () => {
    const dom = createDom();
    const writes = [];
    let reads = 0;
    const retry = Promise.withResolvers();
    const form = dom.document.getElementById('openingAnimationForm');
    const volume = dom.document.getElementById('openingAudioVolume');
    const title = dom.document.getElementById('openingTitle');
    form.elements = [volume, title];
    const module = await loadModuleExports(entry('admin', 'start-animation.js'), dom.globals(async (_url, options = {}) => {
      if (options.method) { writes.push(JSON.parse(options.body)); return { ok: true }; }
      reads += 1;
      if (reads > 1) return retry.promise;
      if (failure === 'network') throw new Error('OFFLINE');
      return failure === 'http' ? { ok: false } : { ok: true, json: async () => ({ ok: false }) };
    }));
    module.initStartAnimation();
    await flush();
    assert.equal(volume.disabled, true);
    volume.value = '80';
    await form.dispatch('input', { target: volume });
    for (const { callback } of dom.timers.values()) await callback();
    assert.deepEqual(writes, []);

    const loading = dom.document.getElementById('openingReload').dispatch('click');
    await dom.document.getElementById('openingReload').dispatch('click');
    assert.equal(reads, 2, 'retry clicks cannot overlap reads');
    assert.equal(volume.disabled, true);
    retry.resolve(reply(savedConfig({ title: '已保存的标题' })));
    await loading;
    await flush();
    assert.equal(volume.disabled, false);
    assert.equal(title.value, '已保存的标题');
    volume.value = '80';
    await form.dispatch('input', { target: volume });
    await dom.tick(220);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], { openingAudioVolume: '0.8' });
  });
}

test('opening editor serializes saves with the latest controls and does not create an inline preview', async () => {
  const dom = createDom();
  const preview = dom.document.getElementById('openingPreview');
  const saves = [];
  const globals = dom.globals((_url, options = {}) => {
    if (options.method === 'POST') return new Promise((resolve) => saves.push({ resolve, payload: JSON.parse(options.body) }));
    return Promise.resolve(reply(savedConfig()));
  });
  globals.location = new URL('http://localhost:3000/admin');
  const module = await loadModuleExports(entry('admin', 'start-animation.js'), globals);
  module.initStartAnimation();
  await flush();
  assert.equal(preview.srcWrites, 0);
  assert.equal(dom.document.getElementById('openingUrl').textContent, 'http://127.0.0.1:3000/opening');
  const saveStatus = dom.document.getElementById('openingSaveStatus');
  const title = dom.document.getElementById('openingTitle');
  title.value = '第一版';
  await dom.document.getElementById('openingAnimationForm').dispatch('input', { target: title });
  assert.equal(saveStatus.dataset.state, 'pending');
  const firstSave = dom.tick(220);
  await flush();
  assert.equal(saves.length, 1);
  title.value = '最新文案';
  await dom.document.getElementById('openingAnimationForm').dispatch('input', { target: title });
  const queuedSave = dom.tick(220);
  await flush();
  assert.equal(saves.length, 1, 'do not overlap settings writes');
  saves[0].resolve({ ok: true });
  await flush();
  assert.equal(saves.length, 2);
  assert.equal(saves[1].payload.openingTitle, '最新文案');
  assert.equal(saveStatus.dataset.state, 'saving', 'a completed request cannot claim newer queued edits are saved');
  saves[1].resolve({ ok: true });
  await Promise.all([firstSave, queuedSave]);
  assert.equal(saveStatus.dataset.state, 'saved');
  assert.equal(preview.srcWrites, 0);
  await dom.document.getElementById('openingAnimationForm').dispatch('change', { target: title });
  await dom.tick(220);
  assert.equal(saves.length, 2, 'duplicate input/change must not save the same payload again');
});

test('opening save feedback waits for edits made before their debounce timer fires', async () => {
  const dom = createDom();
  const saves = [];
  const module = await loadModuleExports(entry('admin', 'start-animation.js'), dom.globals((_url, options = {}) => {
    if (options.method === 'POST') return new Promise(resolve => saves.push({ resolve, payload: JSON.parse(options.body) }));
    return Promise.resolve(reply(savedConfig()));
  }));
  module.initStartAnimation();
  await flush();
  const form = dom.document.getElementById('openingAnimationForm');
  const title = dom.document.getElementById('openingTitle');
  const status = dom.document.getElementById('openingSaveStatus');
  title.value = '第一版';
  await form.dispatch('input', { target: title });
  const firstSave = dom.tick(220);
  await flush();
  title.value = '尚未发出的最新版';
  await form.dispatch('input', { target: title });
  saves[0].resolve({ ok: true });
  await firstSave;
  assert.equal(status.dataset.state, 'pending');
  assert.equal(saves.length, 1);
  const secondSave = dom.tick(220);
  await flush();
  assert.equal(status.dataset.state, 'saving');
  assert.equal(saves[1].payload.openingTitle, '尚未发出的最新版');
  saves[1].resolve({ ok: true });
  await secondSave;
  assert.equal(status.dataset.state, 'saved');
});

for (const failure of ['http', 'network']) {
  test(`opening ${failure} save failure stays visible and retries the retained edits`, async () => {
    const dom = createDom();
    const get = dom.document.getElementById;
    dom.document.getElementById = id => id === 'toast' ? null : get(id);
    const writes = [];
    let fail = true;
    const retried = Promise.withResolvers();
    const module = await loadModuleExports(entry('admin', 'start-animation.js'), dom.globals(async (_url, options = {}) => {
      if (options.method !== 'POST') return reply(savedConfig());
      writes.push(JSON.parse(options.body));
      if (!fail) return retried.promise;
      if (failure === 'network') throw new Error('OFFLINE');
      return { ok: false };
    }));
    module.initStartAnimation();
    await flush();
    const title = get('openingTitle');
    title.value = '重试后保留文案';
    await get('openingAnimationForm').dispatch('input', { target: title });
    await dom.tick(220);
    const status = get('openingSaveStatus');
    const retry = get('openingRetrySave');
    assert.equal(retry.disabled, false);
    fail = false;
    await retry.dispatch('click');
    assert.equal(status.dataset.state, 'saving');
    assert.equal(retry.disabled, true);
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1], writes[0]);
    retried.resolve({ ok: true });
    await flush();
    assert.equal(status.dataset.state, 'saved');
    assert.equal(title.value, '重试后保留文案');
  });
}

test('opening ignores unrelated settings while hidden and keeps configuration, media and focus refreshes', async () => {
  const dom = createDom();
  const settings = { openingEnabled: 'true', openingStyle: 'classic', openingTitle: '原文案', openingCharacterFile: '', requestPrice: '1' };
  const config = extra => {
    const classic = savedConfig({ style: 'classic', ...extra });
    return { ...classic, styles: { classic, 'pixel-cassette': savedConfig({ style: 'pixel-cassette' }) } };
  };
  let remote = config({ title: settings.openingTitle });
  let reads = 0;
  const [module, { stateService }] = await loadModuleExports([
    entry('admin', 'start-animation.js'), entry('admin', 'state.js'),
  ], dom.globals(async () => { reads++; return reply(remote); }));
  stateService.appState = { settings };
  module.initStartAnimation();
  await flush();
  assert.equal(reads, 1);
  dom.document.hidden = true;
  await dom.document.dispatch('visibilitychange');
  await dom.window.dispatch('focus');
  for (let index = 0; index < 20; index++) {
    await dom.window.dispatch('app:settings-state', { detail: { ...settings, requestPrice: String(index + 2) } });
    await flush();
  }
  assert.equal(reads, 1);
  remote = config({ title: '画布新文案' });
  const changed = { ...settings, openingTitle: remote.title };
  await dom.window.dispatch('app:settings-state', { detail: changed });
  await flush();
  assert.equal(reads, 2);
  assert.equal(dom.document.getElementById('openingTitle').value, remote.title);
  remote = config({ title: remote.title, characterName: '新人物图.png', characterUrl: '/opening-character/new.png' });
  await dom.window.dispatch('app:settings-state', { detail: { ...changed, openingCharacterFile: 'new.png' } });
  await flush();
  dom.document.hidden = false;
  assert.equal(reads, 3);
  assert.equal(dom.document.getElementById('openingCharacterName').textContent, remote.characterName);
  await dom.document.dispatch('visibilitychange');
  await flush();
  assert.equal(reads, 4);
  await dom.window.dispatch('focus');
  await dom.window.dispatch('focus');
  assert.equal(reads, 4);
  await dom.tick(3000);
  assert.equal(reads, 5, 'repeated focus reconciles local media once');
});

test('opening retains related settings received during a refresh or while local edits await saving', async () => {
  const dom = createDom();
  const config = extra => {
    const classic = savedConfig({ style: 'classic', ...extra });
    return { ...classic, styles: { classic, 'pixel-cassette': savedConfig({ style: 'pixel-cassette' }) } };
  };
  const settings = { openingEnabled: 'true', openingStyle: 'classic', openingTitle: '初始文案' };
  let remote = config({ title: settings.openingTitle });
  const pending = Promise.withResolvers();
  const writes = [];
  let holdNextRead = false;
  let reads = 0;
  const [module, { stateService }] = await loadModuleExports([
    entry('admin', 'start-animation.js'), entry('admin', 'state.js'),
  ], dom.globals(async (_url, options = {}) => {
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      writes.push(body);
      remote = config({ title: body.openingTitle, characterName: '新人物图.png', characterUrl: '/opening-character/new.png' });
      return { ok: true };
    }
    reads++;
    if (holdNextRead) { holdNextRead = false; return pending.promise; }
    return reply(remote);
  }));
  stateService.appState = { settings };
  module.initStartAnimation();
  await flush();
  holdNextRead = true;
  await dom.window.dispatch('app:settings-state', { detail: { ...settings, openingTitle: '第二版' } });
  remote = config({ title: '最新一版' });
  const latest = { ...settings, openingTitle: remote.title };
  await dom.window.dispatch('app:settings-state', { detail: latest });
  assert.equal(reads, 2, 'related notifications do not overlap reads');
  pending.resolve(reply(config({ title: '第二版' })));
  await flush();
  const title = dom.document.getElementById('openingTitle');
  assert.equal(reads, 3);
  assert.equal(title.value, '最新一版');
  title.value = '本地编辑';
  await dom.document.getElementById('openingAnimationForm').dispatch('input', { target: title });
  await dom.window.dispatch('app:settings-state', { detail: { ...latest, openingCharacterFile: 'new.png' } });
  assert.equal(reads, 3, 'pending local input is not overwritten');
  assert.equal(title.value, '本地编辑');
  await dom.tick(220);
  await flush();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].openingTitle, '本地编辑');
  assert.equal(reads, 4);
  assert.equal(title.value, '本地编辑');
  assert.equal(dom.document.getElementById('openingCharacterName').textContent, '新人物图.png');
});

test('the opening editor follows the saved active style and edits that style after a settings refresh', async () => {
  const dom = createDom();
  const classic = savedConfig({ style: 'classic', volume: 0.25 });
  const pixel = savedConfig({ style: 'pixel-cassette', volume: 0.7 });
  let active = classic;
  const writes = [];
  const module = await loadModuleExports(entry('admin', 'start-animation.js'), dom.globals(async (_url, options = {}) => {
    if (options.method === 'POST') { writes.push(JSON.parse(options.body)); return { ok: true }; }
    return reply({ ...active, styles: { classic, 'pixel-cassette': pixel } });
  }));
  module.initStartAnimation();
  await flush();
  active = pixel;
  await dom.window.dispatch('app:settings-state', { detail: { openingStyle: active.style } });
  await flush();
  const volume = dom.document.getElementById('openingAudioVolume');
  assert.equal(dom.document.getElementById('openingStyle').value, pixel.style);
  assert.equal(volume.value, '70');
  volume.value = '80';
  await dom.document.getElementById('openingAnimationForm').dispatch('input', { target: volume });
  await dom.tick(220);
  assert.deepEqual(writes, [{ openingPixelAudioVolume: '0.8' }]);
});

test('opening focus refresh preserves newer edits and permits restoring a value changed in the canvas', async () => {
  const dom = createDom();
  const writes = [];
  const config = extra => {
    const classic = savedConfig({ style: 'classic', ...extra });
    return { ...classic, styles: { classic, 'pixel-cassette': savedConfig({ style: 'pixel-cassette' }) } };
  };
  let remote = config({ title: '原文案' });
  let holdRead = false;
  let finishRead;
  const module = await loadModuleExports(entry('admin', 'start-animation.js'), dom.globals(async (_url, options = {}) => {
    if (options.method === 'POST') { writes.push(JSON.parse(options.body)); return { ok: true }; }
    if (holdRead) return new Promise(resolve => { finishRead = resolve; });
    return reply(remote);
  }));
  module.initStartAnimation();
  await flush();
  holdRead = true;
  dom.advance(3000);
  const refreshing = dom.window.dispatch('focus');
  const title = dom.document.getElementById('openingTitle');
  title.value = '客户端新输入';
  await dom.document.getElementById('openingAnimationForm').dispatch('input', { target: title });
  finishRead(reply(config({ title: '过时的返回值' })));
  await refreshing;
  assert.equal(title.value, '客户端新输入');
  await dom.tick(220);
  assert.equal(writes[0].openingTitle, '客户端新输入');
  holdRead = false;
  remote = config({ title: '画布修改' });
  dom.advance(3000);
  await dom.window.dispatch('focus');
  await flush();
  assert.equal(title.value, '画布修改');
  title.value = '客户端新输入';
  await dom.document.getElementById('openingAnimationForm').dispatch('input', { target: title });
  await dom.tick(220);
  assert.equal(writes.length, 2, 'the former client payload must not suppress a save after a canvas edit');
  assert.equal(writes[1].openingTitle, '客户端新输入');
});

test('opening style selection saves while retaining classic-only settings', async () => {
  const dom = createDom();
  const writes = [];
  const preview = dom.document.getElementById('openingPreview');
  const module = await loadModuleExports(entry('admin', 'start-animation.js'), dom.globals(async (_url, options = {}) => {
    if (options.method === 'POST') writes.push(JSON.parse(options.body));
    return reply(savedConfig({ style: 'bunny-loading', styles: {
      classic: savedConfig({ title: '保留的标题', characterUrl: '/opening-character/custom.png', characterName: '舞台人物.png' }),
      'pixel-cassette': savedConfig({ pixelCharacterName: '像素大头贴.webp' }),
    } }));
  }));
  module.initStartAnimation();
  await flush();
  const style = dom.document.getElementById('openingStyle');
  style.value = 'pixel-cassette';
  await dom.document.getElementById('openingAnimationForm').dispatch('change', { target: style });
  assert.equal(dom.document.getElementById('openingCharacterName').textContent, '像素大头贴.webp');
  await dom.tick(220);
  assert.deepEqual(writes[0], { openingStyle: 'pixel-cassette' });
  style.value = 'classic';
  await dom.document.getElementById('openingAnimationForm').dispatch('change', { target: style });
  assert.equal(dom.document.getElementById('openingTitle').value, '保留的标题');
  assert.equal(dom.document.getElementById('openingCharacterName').textContent, '舞台人物.png');
  assert.equal(preview.srcWrites, 0);
});

test('pixel avatar upload and clear use the pixel slot', async () => {
  const dom = createDom();
  const writes = [];
  const preview = dom.document.getElementById('openingPreview');
  const globals = dom.globals(async (url, options = {}) => {
    if (options.method) writes.push({ url, method: options.method });
    return reply(savedConfig({ style: 'pixel-cassette',
      characterUrl: '/opening-character/classic.png', characterName: 'classic.png',
      pixelCharacterUrl: options.method === 'POST' ? '/opening-character/pixel.png' : '',
      pixelCharacterName: options.method === 'POST' ? 'pixel.png' : '',
    }));
  });
  globals.FormData = class { append() {} };
  const module = await loadModuleExports(entry('admin', 'start-animation.js'), globals);
  module.initStartAnimation();
  await flush();
  assert.notEqual(dom.document.getElementById('openingCharacterName').textContent, 'classic.png');
  const upload = dom.document.getElementById('openingCharacterFile');
  upload.files = [{ name: 'pixel.png', size: 32 }];
  await upload.dispatch('change', { target: upload });
  await dom.document.getElementById('openingResetCharacter').dispatch('click');
  assert.deepEqual(writes, [
    { url: '/api/opening/character?style=pixel-cassette', method: 'POST' },
    { url: '/api/opening/character?style=pixel-cassette', method: 'DELETE' },
  ]);
  assert.equal(preview.srcWrites, 0);
});
