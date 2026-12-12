'use strict';

// Real ES module smoke test for the queue overlay. loadModuleExports links
// the actual import graph with vm.SourceTextModule, so
// an identifier referenced across a module boundary without an import throws a
// ReferenceError here exactly as it does in the browser.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadModuleExports, loadModuleScope } = require('../helpers/frontend-modules');
const { FakeNode } = require('../helpers/fake-dom');

const ROOT_DIR = path.join(__dirname, '../..');
const QUEUE_ENTRY = path.join(ROOT_DIR, 'public', 'js', 'overlays', 'queue.js');
const QUEUE_RENDER_ENTRY = path.join(ROOT_DIR, 'public', 'js', 'overlays', 'queue-render.js');

function createFakeList(className = 'paused') {
  const list = new FakeNode('div');
  list.className = className;
  list.scrollHeight = 400;
  list.querySelectorAll = () => [];
  list.insertAdjacentHTML = (_position, html) => { list.loopCopy = html; };
  const animation = {
    currentTime: 0,
    effect: { getTiming: () => ({ duration: 60000 }) },
    cancel() { this.currentTime = 0; },
  };
  list.getAnimations = () => {
    animation.animationName = ['scrolling', 'scrolling-bounce'].find(name => list.classList.contains(name));
    return animation.animationName ? [animation] : [];
  };
  return list;
}

function createQueueDom() {
  const rootVars = new Map();
  const rootStyle = {
    setProperty(name, value) { rootVars.set(name, value); },
    getPropertyValue(name) { return rootVars.get(name) || ''; },
  };
  const panelClasses = new Set();
  const panel = {
    className: '',
    style: { setProperty() {} },
    classList: {
      add(...names) {
        names.forEach((name) => panelClasses.add(name));
      },
      remove(...names) {
        names.forEach((name) => panelClasses.delete(name));
      },
      toggle(name, force) {
        const on = force === undefined ? !panelClasses.has(name) : Boolean(force);
        if (on) panelClasses.add(name);
        else panelClasses.delete(name);
        return on;
      },
      contains(name) {
        return panelClasses.has(name);
      },
    },
    querySelector() {
      return null;
    },
  };
  let list = createFakeList();
  const viewport = {
    clientHeight: 400,
    style: {},
    parentElement: null,
    getBoundingClientRect: () => ({ top: 0, height: 400 }),
    querySelector() {
      return list;
    },
  };
  let html = '';
  const content = {
    className: '',
    get innerHTML() { return html; },
    set innerHTML(value) {
      html = value;
      list = createFakeList(html.match(/class="((?:classic|identity)-list [^"]*)"/)?.[1]);
    },
    style: {},
    querySelector(selector) {
      return selector === '.classic-list-window' ||
        selector === '.identity-list-window' ||
        selector === '.storybook-list-window' ||
        selector === '.neon-vinyl-list-window' ||
        selector === '.cherry-ribbon-list-window' ||
        selector === '.golden-lily-list-window'
        ? viewport
        : null;
    },
    querySelectorAll() {
      return [];
    },
    parentElement: null,
    children: [],
  };
  const document = {
    documentElement: {
      clientHeight: 800,
      style: rootStyle,
    },
    addEventListener() {},
    querySelector(selector) {
      if (selector === '.overlay-panel') return panel;
      return selector.includes('.scrolling') && list.getAnimations().length ? list : null;
    },
    getElementById(id) {
      return id === 'queueContent' ? content : null;
    },
    createElement: tag => new FakeNode(tag),
    head: { appendChild() {} },
  };
  return { document, content, viewport, panel, panelClasses, rootVars };
}

function loadQueueOverlay(dom, entry = QUEUE_RENDER_ENTRY) {
  return loadModuleExports(entry, {
    document: dom.document,
    location: { search: '' },
    URLSearchParams,
    requestAnimationFrame: (fn) => fn(),
    window: { innerHeight: 800 },
  });
}

const BASE_SETTINGS = {
  overlayQueueStyle: 'classic',
  themePrimary: '#ff6f91',
  themeBackground: '#181823',
  queueSongFontSize: '40',
  themeFontScale: '1',
  queueScrollSpeed: '80',
  overlayLowPowerMode: 'false',
};

test('every queue theme escapes viewer text and marks only the LIVE song and its loop copy', async () => {
  const dom = createQueueDom();
  const render = await loadQueueOverlay(dom);
  dom.viewport.clientHeight = 200;
  const current = {
    song_name: '<em>当前</em>', requester_name: '<b>观众A</b>',
    requester_medal_name: '<i>灯牌</i>', requester_medal_level: 26,
  };
  const waiting = [
    { song_name: '下一首', requester_name: '观众B' },
    { song_name: '第三首', requester_name: '观众C' },
  ];
  for (const [name, style] of [
    ['renderClassicQueue', 'classic'],
    ['renderIdentityQueue', 'identity'],
    ['renderStorybookQueue', 'storybook'],
    ['renderNeonVinylQueue', 'neon-vinyl'],
    ['renderCherryRibbonQueue', 'cherry-ribbon'],
    ['renderGoldenLilyQueue', 'golden-lily'],
  ]) {
    const settings = { ...BASE_SETTINGS, overlayQueueStyle: style, queueScrollMode: 'loop' };
    for (const liveIndex of style === 'classic' ? [0, 2] : [2]) {
      const [first, ...rest] = [current, ...waiting].map((item, index) => ({ ...item, is_live: index === liveIndex }));
      render[name](settings, first, rest, dom.content, []);
      const copiedRows = dom.viewport.querySelector().loopCopy;
      assert.ok(copiedRows && dom.content.innerHTML.includes(copiedRows), `${style} repeats the original rows`);
      const rows = copiedRows.trim().split(/(?=<div class="[\w-]+-row\b)/);
      assert.equal(rows.length, 3, style);
      rows.forEach((row, index) => {
        const tag = row.slice(0, row.indexOf('>'));
        assert.equal(/\bis-live\b/.test(tag), index === liveIndex, style);
        assert.equal(tag.match(/\bdata-live="([^"]*)"/)?.[1], index === liveIndex ? 'true' : undefined, style);
        assert.equal(row.includes('class="queue-live-badge"'), index === liveIndex, style);
      });
    }
    const html = dom.content.innerHTML;
    assert.match(html, /&lt;em&gt;当前&lt;\/em&gt;/, name);
    assert.match(html, /&lt;b&gt;观众A&lt;\/b&gt;/, name);
    if (style !== 'classic') assert.match(html, /&lt;i&gt;灯牌&lt;\/i&gt;/, name);
    assert.doesNotMatch(html, /<em>当前|<b>观众A|<i>灯牌/, name);
    waiting.forEach((item) => assert.ok(html.includes(item.song_name), `${name} keeps ${item.song_name}`));
  }
});

test('long queues restart only when a LIVE request overtakes a surviving song', async t => {
  for (const mode of ['bounce', 'loop']) await t.test(mode, async () => {
    const dom = createQueueDom();
    dom.viewport.clientHeight = 200;
    const frames = [];
    let receive;
    const evaluate = await loadModuleScope(QUEUE_ENTRY, {
      document: dom.document, window: { document: dom.document }, location: { search: '' }, URLSearchParams,
      requestAnimationFrame: callback => frames.push(callback),
      WebSocket: class {
        addEventListener(type, listener) { if (type === 'message') receive = listener; }
      },
      setTimeout() {}, clearTimeout() {},
    });
    evaluate('connectSocket()');
    const send = (state, reason, type = 'snapshot:patch', reasons) =>
      receive({ data: JSON.stringify({ type, state, reason, reasons }) });
    const paint = () => {
      frames.splice(0).forEach(callback => callback());
      const list = dom.viewport.querySelector();
      assert.ok(list.classList.contains(mode === 'bounce' ? 'scrolling-bounce' : 'scrolling'));
      return list.getAnimations()[0];
    };
    const songs = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, song_name: '同名歌曲', requester_name: '同一观众' }));
    const [a, b, c, ...tail] = songs;
    const queue = (...first) => ({ current: null, waiting: [...first, ...tail] });
    const live = row => ({ ...row, is_live: true });
    send({ settings: { queueScrollMode: mode, overlayIndexThreshold: 11 }, queue: queue(a, b, c) }, 'connect', 'snapshot');
    paint().currentTime = 6400;

    send({ queue: queue(live(a), b, c) }, 'live:status');
    assert.equal(paint().currentTime, 6400, 'lighting the first song in place');
    assert.match(dom.content.innerHTML, /data-live="true"/, 'a patch carrying queue rows applies even with a status reason');
    send({ queue: queue(a, live(b), c) }, 'queue:live');
    send({ queue: queue(a, live(b), c, { id: 20, song_name: '加歌' }) }, 'queue:add');
    assert.equal(paint().currentTime, 6400, 'in-place switch and add before the same frame');
    send({ queue: queue(live(b), c) }, 'queue:delete');
    assert.equal(paint().currentTime, 6400, 'removing preceding songs and crossing the index threshold');
    send({ queue: queue(b, c) }, 'queue:unlive');
    assert.equal(paint().currentTime, 6400, 'clearing LIVE');

    send({ queue: queue(b, live(c)) }, 'queue:live');
    send({ queue: queue({ ...live(c), is_pinned: true }, b) }, 'queue:pin');
    assert.equal(paint().currentTime, 6400, 'manually pinning the LIVE song');
    send({ queue: queue(b, live(c)) }, 'queue:unpin');
    send({ queue: queue(live(c), b) }, 'settings');
    evaluate('relayoutQueue()');
    assert.equal(paint().currentTime, 0, 'keep to pin discards the pending restore, including during resize');

    paint().currentTime = 3700;
    send({ queue: { current: live(b), waiting: [c, ...tail] } }, 'songs:save', 'snapshot:patch', ['queue:live', 'songs:save']);
    assert.equal(paint().currentTime, 0, 'a different request for the same song is promoted');
  });
});

test('identity nameplates pair the level with the room medal once and keep guard identity visible', async () => {
  const dom = createQueueDom();
  const { renderIdentityQueue } = await loadQueueOverlay(dom);
  const item = { requester_medal_name: '<星灯>', requester_medal_level: 27 };
  function text(guard, style) {
    renderIdentityQueue({ identityQueueMedalStyle: style }, { ...item, requester_guard_level: guard }, [], dom.content);
    return dom.content.innerHTML.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  assert.match(text(3), /舰长 27$/);
  assert.match(text(3, 'level-name'), /舰长 27 &lt;星灯&gt;$/);
  const fan = text(0, 'level-name');
  assert.match(fan, /27 &lt;星灯&gt;$/);
  assert.equal(fan.match(/星灯/g).length, 1);
});

test('queue overlay applies the saved song font size and notice colors', async () => {
  const dom = createQueueDom();
  const namespace = await loadQueueOverlay(dom);

  namespace.applyTheme({ ...BASE_SETTINGS, queueRequestRequesterColor: '#2468ac', queueRequestSongColor: '#703050' }, 'classic');
  assert.equal(dom.rootVars.get('--overlay-song-font-size'), '40px');
  assert.equal(dom.rootVars.get('--queue-request-requester-color'), '#2468ac');
  assert.equal(dom.rootVars.get('--queue-request-song-color'), '#703050');
});

test('queue style changes are detected so the overlay can reload the authoritative queue', async () => {
  const dom = createQueueDom();
  const namespace = await loadQueueOverlay(dom, QUEUE_ENTRY);
  const state = (style) => ({ settings: { overlayQueueStyle: style } });

  assert.equal(namespace.queueStyleChanged(state('classic'), state('identity')), true);
  assert.equal(namespace.queueStyleChanged(state('festival'), state('identity')), false);
  assert.equal(namespace.queueStyleChanged(state('storybook'), state('storybook')), false);
  assert.equal(namespace.queueStyleChanged(null, state('classic')), false);
  assert.equal(namespace.normalizeQueueStyle('festival'), 'identity');
  assert.equal(namespace.normalizeQueueStyle('unknown'), 'classic');
});

test('queue preview updates orientation when switching resource packages with the same preset', async () => {
  const dom = createQueueDom();
  const documentListeners = new Map();
  const windowListeners = new Map();
  const messages = [];
  const parent = { postMessage: message => messages.push(message) };
  const location = new URL('http://127.0.0.1/queue?componentPreview=1');
  const notice = new FakeNode('div');
  notice.ownerDocument = dom.document;
  const window = {
    parent, document: dom.document, innerWidth: 900, innerHeight: 506,
    addEventListener: (name, callback) => windowListeners.set(name, callback),
    removeEventListener: name => windowListeners.delete(name),
    matchMedia: () => ({ matches: false }),
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  dom.document.defaultView = window;
  dom.document.documentElement.style.getPropertyValue = name => dom.rootVars.get(name) || '';
  dom.document.addEventListener = (name, callback) => documentListeners.set(name, callback);
  dom.document.getElementById = id => id === 'queueContent' ? dom.content : id === 'queueRequestNotice' ? notice : null;
  dom.document.createElement = tag => new FakeNode(tag);
  dom.document.head = new FakeNode('head');
  dom.panel.style.setProperty = () => {};
  dom.panel.getBoundingClientRect = () => ({ width: 430, height: 506, left: 0, top: 0 });
  let renders = 0;
  Object.defineProperty(dom.content, 'innerHTML', { set() { renders++; } });
  await loadModuleExports(QUEUE_ENTRY, {
    document: dom.document, window, location, URL, URLSearchParams,
    fetch: async () => ({ ok: true, text: async () => '' }),
    Image: class { async decode() {} },
    requestAnimationFrame() {}, clearTimeout() {},
  });
  documentListeners.get('DOMContentLoaded')();
  const resource = (id, landscape) => ({
    id, preset: 'moonlit-queue', preview: `/component-media/${id}/${'1'.repeat(64)}.webp`,
    width: landscape ? 900 : 391, height: 506,
    resources: {
      '/img/overlays/opening-moon-fan/flowers-ne.webp': `/component-media/${id}/${'2'.repeat(64)}.webp`,
      [landscape ? '/img/overlays/queue-moonlit/moon-lake-frame-hd-v4.webp'
        : '/img/overlays/queue-moonlit/vine-frame-hd-v3.webp']: `/component-media/${id}/${'3'.repeat(64)}.webp`,
    },
  });
  const portrait = resource('11111111-1111-4111-8111-111111111111', false);
  const landscape = resource('22222222-2222-4222-8222-222222222222', true);
  const receive = windowListeners.get('message');
  for (const [resourceStyle, expectedLandscape] of [[portrait, false], [landscape, true], [portrait, false]]) {
    const data = { type: 'component-preview:config', config: { overlayQueueStyle: 'identity', resourceStyle } };
    await receive({ source: parent, origin: location.origin, data });
    assert.equal(messages.at(-1).type, 'component-preview:prepared');
    assert.equal(dom.panelClasses.has('queue-moonlit-landscape'), expectedLandscape);
    const before = renders;
    await receive({ source: parent, origin: location.origin, data: structuredClone(data) });
    assert.equal(renders, before, 'identical configuration preserves the rendered queue');
  }
  windowListeners.get('pagehide')();
});

test('custom illustrated typography applies only to illustrated queue styles', async () => {
  const settings = {
    ...BASE_SETTINGS,
    illustratedQueueFontFamily: 'KaiTi',
    illustratedQueueUseCustomTextColor: 'true',
    illustratedQueueTextColor: '#123456',
  };
  for (const [style, applied] of [['neon-vinyl', true], ['classic', false]]) {
    const dom = createQueueDom();
    const namespace = await loadQueueOverlay(dom);
    namespace.applyTheme({ ...settings, overlayQueueStyle: style }, style);
    assert.equal(dom.rootVars.get('--illustrated-queue-text-color'), '#123456');
    assert.equal(dom.panelClasses.has('illustrated-custom-text-color'), applied, style);
  }
});
