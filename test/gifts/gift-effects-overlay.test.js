'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { invokeBodyRoute, invokeQueryRoute } = require('../helpers/route-invoke');
const { loadModuleExports } = require('../helpers/frontend-modules');

const ROOT_DIR = path.join(__dirname, '../..');

test('gift effects can read the avatar proxy without gaining other overlay or admin routes', () => {
  const { getOverlayScope, isOverlayRequestAllowed } = require('../../src/server/access-policy');
  assert.equal(getOverlayScope('/gift-effects'), 'gift-effects');
  assert.equal(isOverlayRequestAllowed('gift-effects', 'GET', '/api/bilibili/avatar'), true);
  for (const [method, pathname] of [['POST', '/api/bilibili/avatar'], ['GET', '/api/gifts/history'],
    ['GET', '/api/bilibili/auth/state'], ['POST', '/api/settings']]) {
    assert.equal(isOverlayRequestAllowed('gift-effects', method, pathname), false);
  }
});

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT_DIR, relativePath), 'utf8');
}

function readOverlayModules() {
  return [read('public/js/overlays/gift-effects.js'), read('public/js/overlays/gift-effects-frame.js')].join('\n');
}

test('gift effect preview resolves the gift and broadcasts to the fixed overlay url', async () => {
  const { routes } = require('../../src/server/routes/gift-routes');
  const handler = routes['POST /api/gifts/effects/preview'];
  const broadcasts = [];
  const context = {
    gifts: {
      async resolveEffect(giftId) {
        return giftId === 33909
          ? {
              effectId: 1466,
              mp4Url: 'https://i0.hdslb.com/bfs/live/effect.mp4',
            }
          : null;
      },
      previewEffect(payload) {
        broadcasts.push(payload);
      },
    },
  };

  const found = await invokeBodyRoute(handler, context, { giftId: '33909' });
  assert.equal(found.status, 200);
  assert.deepEqual(broadcasts, [
    {
      type: 'gift:effect',
      eventId: 0,
      giftId: 33909,
      effect: {
        effectId: 1466,
        mp4Url: 'https://i0.hdslb.com/bfs/live/effect.mp4',
      },
      preview: true,
    },
  ]);

  const invalid = await invokeBodyRoute(handler, context, { giftId: 'abc' });
  assert.equal(invalid.status, 400);
  assert.equal(broadcasts.length, 1);
});

test('gift effect lookup validates ids and returns only resolved effect data', async () => {
  const { routes } = require('../../src/server/routes/gift-routes');
  const handler = routes['GET /api/gifts/effects/resolve'];
  const calls = [];
  const context = {
    gifts: {
      async resolveEffect(giftId) {
        calls.push(giftId);
        return giftId === 31645
          ? {
              effectId: 584,
              mp4Url: 'https://i0.hdslb.com/bfs/live/effect.mp4',
            }
          : null;
      },
    },
  };

  const invalid = await invokeQueryRoute(handler, context, { giftId: 'abc' });
  assert.equal(invalid.status, 400);
  assert.deepEqual(calls, []);

  const found = await invokeQueryRoute(handler, context, { giftId: '31645' });
  assert.equal(found.status, 200);
  assert.deepEqual(found.body.data, {
    giftId: 31645,
    effect: {
      effectId: 584,
      mp4Url: 'https://i0.hdslb.com/bfs/live/effect.mp4',
    },
  });

  const missing = await invokeQueryRoute(handler, context, { giftId: '31643' });
  assert.equal(missing.status, 404);
});

test('gift effects overlay never renders untrusted text with innerHTML', () => {
  assert.doesNotMatch(readOverlayModules(), /innerHTML/);
});

test('toolbox gift effect controls copy the source URL and open its preview', async () => {
  const nodes = new Map([
    'giftEffectLookupForm', 'giftEffectGiftId', 'giftEffectOverlayUrl', 'giftEffectLookupState',
    'giftEffectMatchSummary', 'giftEffectDanmakuEnabled', 'giftEffectOpenBtn',
  ].map((id) => [id, {
    handlers: {},
    classList: { add() {} },
    addEventListener(type, handler) { this.handlers[type] = handler; },
  }]));
  const copied = [];
  const opened = [];
  const { giftEffects } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/admin/gift-effects.js'), {
    document: { getElementById: (id) => nodes.get(id) || null },
    location: { protocol: 'http:', port: '3000' },
    navigator: { clipboard: { writeText: async (text) => { copied.push(text); } } },
    window: { addEventListener() {}, open: (...args) => opened.push(args) },
  });
  giftEffects.init();
  await nodes.get('giftEffectOverlayUrl').handlers.click();
  nodes.get('giftEffectOpenBtn').handlers.click();
  assert.equal(nodes.get('giftEffectOverlayUrl').textContent, 'http://127.0.0.1:3000/gift-effects');
  assert.deepEqual(copied, ['http://127.0.0.1:3000/gift-effects']);
  assert.deepEqual(opened, [['http://127.0.0.1:3000/gift-effects?preview=1', 'liraGiftEffectPreview']]);
});

test('clearing or replacing the gift effect lookup ignores late successes and errors', async () => {
  const document = require('../helpers/parameter-dom').createParameterDocument();
  const field = id => document.getElementById(id);
  const requests = [];
  const { giftEffects } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/admin/gift-effects.js'), {
    document, location: { protocol: 'http:', port: '3000' }, window: { addEventListener() {} },
    fetch: () => { const gate = Promise.withResolvers(); requests.push(gate); return gate.promise; },
  });
  giftEffects.init();
  const input = field('giftEffectGiftId');
  const state = field('giftEffectLookupState');
  const summary = field('giftEffectMatchSummary');
  const submit = () => field('giftEffectLookupForm').listeners.submit({ preventDefault() {} });
  const edit = text => { input.value = text; input.listeners.input(); };
  const success = { ok: true, text: async () => JSON.stringify({ ok: true, data: { effect: { effectId: 7 } } }) };
  edit('101');
  const first = submit();
  edit('');
  assert.equal(state.dataset.state, 'idle');
  requests[0].resolve(success);
  await first;
  assert.deepEqual([state.textContent, summary.textContent], ['待播放', '']);
  edit('101');
  const second = submit();
  edit('202');
  const third = submit();
  requests[2].resolve(success);
  await third;
  requests[1].reject(new Error('older failure'));
  await second;
  assert.equal(state.dataset.state, 'success');
  assert.match(summary.textContent, /202 → 特效 7/);
});

test('standalone motion links filter other gift effects while the combined source keeps all effects', async () => {
  for (const style of ['gift-drop', 'gift-swing', '']) {
    const played = [];
    let receive;
    const modules = new Map(Object.entries({
      'gift-effects-component.js': { mountGiftEffectComponent: () => false },
      'gift-frame-player.js': { createGiftFramePlayer: () => ({}) },
      'gift-frame-queue.js': { createGiftFrameQueue: () => ({ enqueue: event => played.push(event.eventId) }) },
      'gift-effect-player.js': { createGiftEffectPlayer: () => ({
        enqueue: event => played.push(event.eventId), setEnabled() {},
      }) },
      'gift-effects-guard.js': { createGuardThanksQueue: () => ({ enqueue: event => played.push(event.eventId) }) },
      'gift-motion-player.js': { createGiftMotionPlayer: () => ({ enqueue(event) {
        if (!['gift-drop', 'gift-swing'].includes(event.themeId)) return false;
        played.push(event.eventId); return true;
      } }) },
      'socket-client.js': { ...require('../../public/js/overlays/socket-client.js'), createOverlaySocket: options => {
        receive = options.onMessage; return { start() {} };
      } },
    }).map(([file, exports]) => [path.join(ROOT_DIR, 'public/js/overlays', file), exports]));
    await loadModuleExports(path.join(ROOT_DIR, 'public/js/overlays/gift-effects.js'), {
      URLSearchParams, location: { search: style ? `?giftStyle=${style}` : '' },
      document: { readyState: 'complete', getElementById: () => ({}), addEventListener() {} },
      window: { addEventListener() {} },
    }, { moduleFixtures: modules });
    receive({ type: 'snapshot', state: { settings: { giftEffectDanmakuEnabled: 'true' } } });
    for (const themeId of ['gift-drop', 'gift-swing', 'woodland-bloom']) {
      receive({ type: 'gift:frame', themeId, eventId: themeId });
    }
    receive({ type: 'gift:effect', eventId: 'official' });
    receive({ type: 'gift:guard-thanks', eventId: 'guard' });
    assert.deepEqual(played, style ? [style] : ['gift-drop', 'gift-swing', 'woodland-bloom', 'official', 'guard']);
  }
});

test('gift effects overlay keeps its own reconnect policy and stops the connection on pagehide', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  function createOverlayNode(id = '') {
    const node = {
      id,
      hidden: false,
      textContent: '',
      dataset: {},
      attributes: {},
      style: { setProperty() {}, removeProperty() {} },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener() {},
      removeEventListener() {},
      append() {},
      replaceChildren() {},
      remove() {},
      setAttribute(name, value) { node.attributes[name] = value; },
      getAttribute(name) { return node.attributes[name] ?? null; },
      removeAttribute(name) {
        delete node.attributes[name];
        if (name === 'src') node.src = '';
      },
      querySelector: (selector) => createOverlayNode(selector),
      querySelectorAll: () => [],
      load() {},
      pause() {},
      play: () => Promise.resolve(),
    };
    return node;
  }

  const sockets = [];
  const timers = new Set();
  const windowListeners = new Map();
  const elements = new Map();
  class Socket {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      this.closed = false;
      sockets.push(this);
    }

    addEventListener(name, handler) {
      this.listeners[name] = handler;
    }

    emit(name, value = { type: name, timeStamp: Date.now() }) {
      this.listeners[name]?.(value);
    }

    close() {
      this.closed = true;
    }
  }
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, createOverlayNode(id));
    return elements.get(id);
  };
  const windowRef = {
    __API_TOKEN__: 'overlay token',
    innerWidth: 1920,
    innerHeight: 1080,
    addEventListener(name, handler) { windowListeners.set(name, handler); },
    removeEventListener(name) { windowListeners.delete(name); },
    matchMedia: () => ({ matches: false }),
  };
  const setTimeoutFn = (callback, delay) => {
    const id = setTimeout(() => {
      timers.delete(id);
      callback();
    }, delay);
    timers.add(id);
    return id;
  };
  const clearTimeoutFn = (id) => {
    clearTimeout(id);
    timers.delete(id);
  };
  await loadModuleExports(path.join(ROOT_DIR, 'public/js/overlays/gift-effects.js'), {
    document: {
      defaultView: windowRef,
      body: element('body'),
      documentElement: element('html'),
      readyState: 'complete',
      getElementById: element,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => element(tag),
      createDocumentFragment: () => element('fragment'),
      addEventListener() {},
      removeEventListener() {},
    },
    window: windowRef,
    location: { search: '', protocol: 'http:', host: '127.0.0.1:3000' },
    URL,
    URLSearchParams,
    WebSocket: Socket,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} disconnect() {} },
  });

  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, 'ws://127.0.0.1:3000/ws?token=overlay%20token');
  sockets[0].emit('open');

  const effect = {
    type: 'gift:effect', source: 'danmaku', eventId: 'synthetic-effect',
    effect: { mp4Url: 'https://i0.hdslb.com/synthetic.mp4',
      layout: { videoWidth: 4, videoHeight: 2, rgbFrame: [0, 0, 2, 2], alphaFrame: [2, 0, 2, 2] } },
  };
  const message = (payload) => sockets[0].emit('message', { data: JSON.stringify(payload) });
  message(effect);
  assert.equal(elements.has('video'), false, 'disabled command effects do not create media');
  message({ type: 'snapshot', state: { settings: { giftEffectDanmakuEnabled: 'true' } } });
  message(effect);
  assert.equal(element('video').src, effect.effect.mp4Url, 'socket events reach the real effect player');
  for (const expected of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    sockets.at(-1).emit('close');
    assert.equal(element('video').src, '', 'disconnect stops command playback');
    const count = sockets.length;
    t.mock.timers.tick(expected - 1);
    assert.equal(sockets.length, count);
    t.mock.timers.tick(1);
    assert.equal(sockets.length, count + 1);
  }
  assert.equal(sockets.length, 8, 'every reconnect opens exactly one socket');

  windowListeners.get('pagehide')();
  assert.equal(sockets.at(-1).closed, true, 'pagehide closes the live socket');
  sockets.at(-1).emit('close');
  assert.equal(timers.size, 0, 'pagehide stops further reconnect attempts');
});
