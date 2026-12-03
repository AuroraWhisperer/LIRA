'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { FakeNode, allNodes } = require('../helpers/fake-dom');

class Node {
  constructor(tagName = '') {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.datasetWrites = 0;
    this.dataset = new Proxy({}, { set: (target, key, value) => {
      this.datasetWrites += 1;
      target[key] = value;
      return true;
    } });
    this.className = '';
    this.textContent = '';
    this.clientWidth = 1280;
    this.clientHeight = 720;
    this.offsetWidth = 120;
    this.offsetHeight = 42;
    this.replacements = 0;
    this.styleWrites = 0;
    const values = new Map();
    this.style = {
      setProperty: (key, value) => {
        if (!key.startsWith('--bilibili-guard-')) this.styleWrites += 1;
        values.set(key, value);
      },
      getPropertyValue: (key) => values.get(key),
    };
    this.classList = { add() {}, toggle() {} };
  }
  append(...nodes) {
    for (const node of nodes.flatMap((item) => (item.isFragment ? item.children : [item]))) {
      node.parentNode = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.replacements += 1;
    this.children.forEach((node) => {
      node.parentNode = null;
    });
    this.children = [];
    this.append(...nodes);
  }
  removeChild(node) {
    this.children = this.children.filter((child) => child !== node);
    node.parentNode = null;
  }
  remove() { this.parentNode?.removeChild(this); }
  addEventListener() {}
  setAttribute() {}
}

async function fixture({ scene = false } = {}) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, new Node('section'));
    return elements.get(id);
  };
  const frames = new Map();
  const timers = new Map();
  const sockets = [];
  let sequence = 0;
  let now = 10000;
  let ready;
  class Socket {
    constructor() {
      this.listeners = {};
      sockets.push(this);
    }
    addEventListener(name, callback) {
      this.listeners[name] = callback;
    }
    emit(name, value = { type: name, timeStamp: now }) {
      this.listeners[name]?.(value);
    }
  }
  const listeners = new Map();
  const body = new Node('body');
  const documentElement = new Node('html');
  const stage = new FakeNode('section');
  const location = { search: scene ? '?preview=1&componentPreview=1&sceneComponent=1' : '',
    pathname: '/danmaku', href: 'http://127.0.0.1:3000/danmaku', protocol: 'http:', host: '127.0.0.1:3000' };
  const window = { innerWidth: 1280, __API_TOKEN__: 'synthetic-token', parent: { postMessage() {} },
    addEventListener: (name, callback) => listeners.set(name, callback), removeEventListener: name => listeners.delete(name),
    dispatchEvent() {}, Event: class {} };
  const sendScene = (data) => listeners.get('message')({ source: window.parent, origin: 'http://127.0.0.1:3000', data });
  await loadModuleExports(path.resolve(__dirname, '../../public/js/overlays/danmaku.js'), {
    document: {
      defaultView: window,
      head: new Node('head'),
      body,
      documentElement,
      getElementById: element,
      addEventListener: (_, callback) => {
        ready = callback;
      },
      createElement: (tag) => new Node(tag),
      createDocumentFragment: () => Object.assign(new Node(), { isFragment: true }),
      querySelector: (selector) => selector === '.danmaku-signal-stage' ? stage : null,
      querySelectorAll: () => [],
    },
    window,
    location,
    URL,
    URLSearchParams,
    WebSocket: Socket,
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    requestAnimationFrame(callback) {
      const id = ++sequence;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
    setTimeout(callback, delay) {
      const id = ++sequence;
      timers.set(id, { callback, deadline: now + delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  });
  ready();
  if (scene) await sendScene({ type: 'component-preview:init', config: { style: 'signal', fullscreenDurationSeconds: 6 } });
  else sockets[0].emit('open');
  return {
    root: element('danmakuFeed'),
    timers,
    frames,
    sockets,
    configurationWrites: () => body.datasetWrites + documentElement.datasetWrites + documentElement.styleWrites,
    sceneSnapshot(data) { return sendScene({ type: 'component-preview:data', data }); },
    sceneConfiguration(config) { return sendScene({ type: 'component-preview:config', config }); },
    snapshot(items, style = 'signal', duration = 6) {
      sockets.at(-1).emit('message', {
        data: JSON.stringify({
          type: 'snapshot',
          state: {
            danmakuFeed: items,
            settings: { danmakuOverlayStyle: style, danmakuFullscreenDurationSeconds: duration },
            liveStatus: { enabled: true, roomId: '1', connected: true },
          },
        }),
      });
    },
    append(item) {
      sockets.at(-1).emit('message', { data: JSON.stringify({ type: 'danmaku:message', item }) });
    },
    deleteSuperChats(messageIds) {
      sockets.at(-1).emit('message', { data: JSON.stringify({ type: 'danmaku:superchat-delete', messageIds }) });
    },
    flush() {
      while (frames.size) {
        const callbacks = [...frames.values()];
        frames.clear();
        callbacks.forEach((callback) => callback());
      }
    },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.deadline <= now) {
          timers.delete(id);
          timer.callback();
        }
      }
    },
  };
}

const message = (id, extra = {}) => ({ id, name: '合成观众', message: `消息 ${id}`, timestamp: 10000, ...extra });

test('published scene motion edits retain visible messages and their deadlines', async () => {
  const f = await fixture({ scene: true });
  await f.sceneConfiguration({ style: 'outline', fullscreenDurationSeconds: 6, styleOptions: {} });
  f.sceneSnapshot({ status: 'connected', epoch: 'one', state: { liveStatus: 1, liveSessionId: 'live' },
    events: [{ type: 'danmaku', liveSessionId: 'live', name: '合成观众', message: '保存前的弹幕' }] });
  f.flush();
  const node = f.root.children[0];
  const timers = [...f.timers.keys()];
  f.advance(5999);
  await f.sceneConfiguration({ style: 'outline', fullscreenDurationSeconds: 6,
    styleOptions: { outline: { durationSeconds: 12, exitAnimation: 'none' } } });
  f.flush();
  assert.equal(f.root.children[0], node);
  assert.deepEqual([...f.timers.keys()], timers);
  f.advance(1);
  assert.equal(f.root.children.length, 0, 'saving keeps the original expiry');
});

test('Harbor threshold edits filter visible and queued gifts without replaying chat or SC', async () => {
  const f = await fixture({ scene: true });
  const configure = (fontSize, minGiftAmount) => f.sceneConfiguration({ style: 'harbor',
    styleOptions: { harbor: { fontSize, minGiftAmount } } });
  const deliver = (...events) => f.sceneSnapshot({ status: 'connected', epoch: 'one', state: { liveStatus: 1, liveSessionId: 'live', confirmationMessage: '开播' },
    events: events.map(event => ({ liveSessionId: 'live', name: '观众', ...event })) });
  const chat = message => ({ type: 'danmaku', message });
  const gift = (giftName, giftTotalPrice) => ({ type: 'gift', giftName, giftCount: 1, giftTotalPrice });
  const visible = () => allNodes(f.root).map(node => node.textContent).filter(text => text.startsWith('@'));
  await configure(31, 0);
  f.root.clientHeight = 42; // One card fits. The first chat leaves the viewport but remains in recent history.
  await deliver(chat('@历史聊天'), chat('@聊天甲'));
  f.flush();
  assert.deepEqual(visible(), ['@聊天甲']);
  f.root.clientHeight = 720;
  await deliver({ type: 'superchat', message: '@醒目留言', price: 30 }, gift('@达标礼物', 10), gift('@低价礼物', 9.99));
  f.flush();
  const kept = ['@聊天甲', '@醒目留言', '@达标礼物'];
  const originalCards = f.root.children.slice(0, 3);
  await configure(32, 0);
  f.flush();
  assert.deepEqual(visible(), [...kept, '@低价礼物'], 'changing only the font keeps the feed');

  await deliver(chat('@待绘制聊天'), gift('@待绘制低价礼物', 9.99));
  await configure(32, 10); // Before the pending delivery frame.
  f.flush();
  const afterRaising = visible();
  await deliver(gift('@新低价礼物', 9.99), gift('@新达标礼物', 10), chat('@新聊天'));
  f.flush();
  assert.deepEqual(visible().filter(text => text.startsWith('@新')), ['@新达标礼物', '@新聊天']);
  await deliver(chat('@连改待绘制聊天'), gift('@连改待绘制低价礼物', 1));
  await configure(32, 9); // This still excludes the queued gift. Lower again before its delivery frame.
  await configure(32, 0);
  f.flush();
  const survivors = [...kept, '@待绘制聊天'];
  assert.deepEqual({ afterRaising, afterLowering: visible() }, {
    afterRaising: survivors, afterLowering: [...survivors, '@新达标礼物', '@新聊天', '@连改待绘制聊天'],
  });
  assert.ok(originalCards.every(card => f.root.children.includes(card)), 'surviving cards must not re-enter');
});

test('unchanged snapshots preserve actual nodes and timers for fixed and random feeds', async () => {
  for (const style of ['signal', 'outline']) {
    const f = await fixture();
    const items = [message('one')];
    f.snapshot(items, style);
    f.flush();
    const node = f.root.children[0];
    const replacements = f.root.replacements;
    const timerIds = [...f.timers.keys()];
    f.advance(1000);
    f.snapshot(items, style);
    f.flush();
    assert.equal(f.root.children[0], node, style);
    assert.equal(f.root.replacements, replacements, style);
    assert.deepEqual([...f.timers.keys()], timerIds, style);
    if (style === 'outline') {
      f.advance(5000);
      assert.equal(f.root.children.length, 0);
      f.snapshot(items, style);
      f.flush();
      assert.equal(f.root.children.length, 0, 'expired items must stay expired');
    }
  }
});

test('legacy tail snapshots append without rebuilding nodes, restarting timers or rewriting appearance', async () => {
  const f = await fixture();
  const first = message('one');
  const second = message('two', { timestamp: 11000 });
  f.snapshot([first], 'outline');
  f.flush();
  const retained = f.root.children[0];
  const replacements = f.root.replacements;
  const firstTimer = [...f.timers.keys()][0];
  const writes = f.configurationWrites();
  f.advance(1000);
  f.snapshot([first, second], 'outline');
  f.append(second);
  f.flush();
  assert.equal(f.root.children[0], retained);
  assert.equal(f.root.children.length, 2);
  assert.equal(f.root.replacements, replacements);
  assert.equal(f.configurationWrites(), writes);
  assert.ok(f.timers.has(firstTimer));
  f.advance(5000);
  assert.equal(f.root.children.length, 1, 'the first card retains its original expiration');
});

test('local SC deletion removes rendered and queued cards without rebuilding adjacent messages', async () => {
  const f = await fixture();
  const first = message('chat');
  const retracted = message('sc-one', { kind: 'superchat', messageId: 'sc-1', price: 30 });
  const queued = message('sc-two', { kind: 'superchat', messageId: 'sc-2', price: 50 });
  f.snapshot([first, retracted]);
  f.flush();
  const retained = f.root.children[0];
  const replacements = f.root.replacements;
  f.append(queued);
  f.deleteSuperChats(['sc-1', 'sc-2']);
  f.deleteSuperChats(['sc-1']);
  f.flush();
  assert.deepEqual(f.root.children, [retained]);
  assert.equal(f.root.replacements, replacements);
  f.append(queued);
  f.flush();
  assert.equal(f.root.children.length, 2, 'a removed queued ID can be delivered again');
});

test('cloud SC deletion removes rendered and queued cards without rebuilding adjacent messages', async () => {
  const f = await fixture({ scene: true });
  const firstId = 'a'.repeat(64);
  const queuedId = 'b'.repeat(64);
  const snapshot = { status: 'connected', epoch: 'one', state: { liveStatus: 1, liveSessionId: 'live', confirmationMessage: '开播' } };
  const sc = (messageId) => ({ type: 'superchat', liveSessionId: 'live', name: '留言人', message: '合成留言', price: 30, messageId });
  await f.sceneSnapshot({ ...snapshot, events: [
    { type: 'danmaku', liveSessionId: 'live', message: '保留聊天' }, sc(firstId),
  ] });
  f.flush();
  const retained = f.root.children.slice(0, 2);
  const replacements = f.root.replacements;
  assert.equal(f.root.children.length, 3);
  await f.sceneSnapshot({ ...snapshot, events: [sc(queuedId)] });
  await f.sceneSnapshot({ ...snapshot, events: [
    { type: 'superchat-delete', liveSessionId: 'live', messageIds: [firstId, queuedId] },
    { type: 'superchat-delete', liveSessionId: 'live', messageIds: [firstId] },
  ] });
  f.flush();
  assert.deepEqual(f.root.children, retained);
  assert.equal(f.root.replacements, replacements);
});

test('matching snapshot preserves queued incremental append and does not duplicate it', async () => {
  const f = await fixture();
  const first = message('one');
  const second = message('two');
  f.snapshot([first]);
  f.flush();
  const retained = f.root.children[0];
  f.append(second);
  const pending = [...f.frames.keys()];
  f.snapshot([first, second]);
  assert.deepEqual([...f.frames.keys()], pending);
  assert.equal(f.root.children[0], retained);
  f.flush();
  assert.equal(f.root.children.length, 2);
  f.append(second);
  f.flush();
  assert.equal(f.root.children.length, 2);
});

test('first empty snapshot, content corrections, clear and feed configuration changes still render', async () => {
  const f = await fixture();
  f.snapshot([]);
  f.flush();
  const placeholder = f.root.children[0].textContent;
  assert.ok(placeholder);
  const first = message('one');
  f.snapshot([first]);
  f.flush();
  let node = f.root.children[0];
  f.snapshot([message('one', { message: '更正正文' })]);
  f.flush();
  assert.notEqual(f.root.children[0], node);
  f.snapshot([first], 'outline');
  f.flush();
  node = f.root.children[0];
  f.snapshot([first], 'outline', 8);
  f.flush();
  assert.equal(f.root.children[0], node, 'timing edits preserve messages already on screen');
  assert.equal([...f.timers.values()][0].deadline, 16000);
  f.append(message('later', { timestamp: 10001 }));
  f.flush();
  assert.equal([...f.timers.values()].at(-1).deadline, 18001, 'the next message uses the edited lifetime');
  f.snapshot([], 'outline', 8);
  f.flush();
  assert.equal(f.root.children[0].textContent, placeholder);
  assert.equal(f.timers.size, 0);
});

test('reconnect restores new snapshot contents, and the message window remains bounded and deduplicated', async () => {
  const f = await fixture();
  const first = message('one');
  f.snapshot([first]);
  f.flush();
  f.sockets[0].emit('close');
  f.advance(800);
  assert.equal(f.sockets.length, 2);
  f.sockets.at(-1).emit('open');
  f.snapshot([first, message('two')]);
  f.flush();
  assert.equal(f.root.children.length, 2);
  f.root.clientHeight = 10000;
  const items = Array.from({ length: 55 }, (_, index) => message(index + 1));
  f.snapshot([...items, items[0]]);
  f.flush();
  assert.equal(f.root.children.length, 50);
  const retained = f.root.children.at(-1);
  f.snapshot(items);
  f.flush();
  assert.equal(f.root.children.at(-1), retained);
  f.append(items[0]);
  f.append(items[0]);
  f.flush();
  assert.equal(f.root.children.length, 50);
  assert.equal(f.root.children.at(-2), retained, 'eviction releases the ID for one new delivery');
});
