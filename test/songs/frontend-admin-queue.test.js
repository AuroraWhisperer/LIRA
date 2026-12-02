'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { loadModuleExports } = require('../helpers/frontend-modules');
const { createDom, createClock } = require('../helpers/toast-dom');
const { allNodes, findByClass } = require('../helpers/fake-dom');

const ROOT_DIR = path.join(__dirname, '../..');
const MESSAGE = '测试 "SC" & <留言>\n继续加油 ⚡🥵';

async function createQueueRuntime({ clipboardMode = 'native', fallbackOk = true, fetch } = {}) {
  const dom = createDom();
  const clock = createClock();
  const copied = [];
  const messages = [];
  const inputs = new Set();
  let selectedText = '';
  function createViewNode(tag) {
    const node = dom.documentRef.createElement(tag);
    node.dataset = {};
    node.insertBefore = node.moveBefore = (child, before) => {
      child.remove();
      child.parentNode = node;
      node.children.splice(before ? node.children.indexOf(before) : node.children.length, 0, child);
    };
    node.click = async () => {
      await node.fire('click');
      messages.push(...dom.container.children.map(toast => toast.children[0].textContent));
      clock.tick(3000);
    };
    return node;
  }
  function createList() {
    const list = createViewNode('div');
    list.closest = () => list;
    list.style.setProperty = () => {};
    list.addEventListener = (type, fn) => {
      if (!list.listeners.has(type)) list.listeners.set(type, new Set());
      list.listeners.get(type).add(fn);
    };
    list.removeEventListener = (type, fn) => list.listeners.get(type)?.delete(fn);
    for (const [key, attr] of [['buttons', 'copy'], ['actions', 'scAction'], ['queueActions', 'action']]) {
      Object.defineProperty(list, key, { get: () => allNodes(list).filter(node => Object.hasOwn(node.dataset, attr)) });
    }
    return list;
  }
  const elements = {
    superChatList: createList(),
    queueList: createList(),
    superChatSize: {},
    songCount: {},
    queueSize: {},
    liveStatus: {},
    toast: dom.container,
    ...Object.fromEntries(['superChatUndo', 'superChatUndoMessage', 'superChatUndoBtn', 'randomSongBtn', 'nextBtn', 'clearBtn']
      .map((id) => [id, dom.documentRef.createElement(id.endsWith('Btn') ? 'button' : 'div')])),
  };
  elements.superChatUndo.hidden = true;
  const globals = {
    window: dom.windowRef,
    fetch,
    Date: class extends Date { static now() { return clock.now(); } },
    navigator:
      clipboardMode === 'missing'
        ? {}
        : {
            clipboard: {
              async writeText(text) {
                if (clipboardMode === 'denied') {
                  throw new Error('Write permission denied.');
                }
                copied.push(text);
              },
            },
          },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    document: {
      ...dom.documentRef,
      getElementById: (id) => elements[id] || null,
      createElement(tag) {
        if (tag !== 'textarea') return createViewNode(tag);
        return {
          style: {},
          classList: { add() {}, remove() {} },
          setAttribute() {},
          select() {
            selectedText = this.value;
          },
          remove() {
            inputs.delete(this);
          },
        };
      },
      body: { append: (input) => inputs.add(input) },
      execCommand(command) {
        assert.equal(command, 'copy');
        if (fallbackOk) copied.push(selectedText);
        return fallbackOk;
      },
    },
  };
  const [renderer, queue, superChats] = await loadModuleExports([
    'state-renderer.js', 'queue.js', 'superchat.js',
  ].map(file => path.join(ROOT_DIR, 'public/js/admin', file)), globals);
  const render = renderer.createAdminStateRenderer({ renderGifts() {} });
  return {
    queue,
    superChats,
    renderPanels: state => render({ state }),
    elements,
    copied,
    messages,
    inputs,
    clock,
  };
}

function renderState(renderPanels, message = MESSAGE) {
  renderPanels(
    {
      queue: { current: { id: 2, song_name: '测试歌名' }, waiting: [] },
      superChats: [{ id: 1, price: 30, message }],
    },
    [],
  );
}

test('completing the queue head targets the displayed song and ignores clicks while pending', async () => {
  const requests = [];
  const pending = Promise.withResolvers();
  const { queue, elements } = await createQueueRuntime({ fetch: async (url, options) => {
    if (url === '/api/state') return { json: async () => ({ ok: true, data: {} }) };
    requests.push(JSON.parse(options.body));
    await pending.promise;
    return { ok: true, text: async () => JSON.stringify({ ok: true }) };
  } });
  queue.initQueueForm();
  const first = { id: 1, song_name: '正在完成的歌' };
  const priority = { id: 2, song_name: '新插队的歌' };
  queue.renderQueueState({ waiting: [first] });
  const click = elements.nextBtn.fire('click');
  queue.renderQueueState({ waiting: [priority, first] });
  const repeated = elements.nextBtn.fire('click');
  pending.resolve();
  await Promise.all([click, repeated]);
  assert.deepEqual(requests, [{ action: 'done', id: 1 }]);
  assert.equal(elements.nextBtn.disabled, false);
  await elements.nextBtn.fire('click');
  assert.deepEqual(requests[1], { action: 'done', id: 2 });
  queue.renderQueueState({ waiting: [] });
  await elements.nextBtn.fire('click');
  assert.equal(requests.length, 2, 'an empty queue cannot complete another song');
});

test('queue completion reports failure once and allows a retry', async () => {
  let calls = 0;
  const { queue, elements } = await createQueueRuntime({ fetch: async (url) => {
    if (url === '/api/state') return { json: async () => ({ ok: true, data: {} }) };
    calls += 1;
    return calls === 1
      ? { ok: false, status: 503, text: async () => JSON.stringify({ ok: false, error: '暂时无法完成，请重试' }) }
      : { ok: true, text: async () => JSON.stringify({ ok: true }) };
  } });
  queue.initQueueForm();
  queue.renderQueueState({ waiting: [{ id: 1, song_name: '待完成的歌' }] });
  await elements.nextBtn.fire('click');
  assert.equal(elements.toast.children.length, 1);
  await elements.nextBtn.fire('click');
  assert.equal(calls, 2);
});

test('only the queue head offers LIVE, its state toggles, and repeated clicks submit once', async () => {
  const requests = [];
  const pending = Promise.withResolvers();
  const { queue, elements } = await createQueueRuntime({ fetch: async (url, options) => {
    if (url === '/api/state') return { json: async () => ({ ok: true, data: {} }) };
    assert.equal(url, '/api/queue/action');
    requests.push(JSON.parse(options.body));
    await pending.promise;
    return { ok: true, text: async () => JSON.stringify({ ok: true }) };
  } });
  const items = [{ id: 1, song_name: '<歌曲>' }, { id: 2, song_name: '待唱' }];
  const render = () => queue.renderQueueState({ waiting: items });
  render();
  const originalAction = elements.queueList.queueActions.find(button => button.dataset.action === 'live');
  queue.renderQueueState({ waiting: items.map(item => ({ ...item })), requestResult: { id: 'rejected', accepted: false } });
  let actions = elements.queueList.queueActions.filter((button) => button.dataset.action === 'live');
  assert.equal(actions[0], originalAction, 'request feedback preserves existing queue controls');
  assert.equal(actions.length, 1);
  assert.equal(actions[0].dataset.id, '1');
  assert.match(findByClass(elements.queueList, 'song').innerHTML, /&lt;歌曲&gt;/);
  const click = actions[0].fire('click');
  items.push({ id: 3, song_name: '新增' });
  render();
  const pendingLive = elements.queueList.queueActions.find(button => button.dataset.action === 'live');
  assert.equal(pendingLive, originalAction, 'appending a song preserves the pending head button');
  await pendingLive.fire('click');
  pending.resolve();
  await click;
  assert.deepEqual(requests, [{ action: 'live', id: '1' }]);
  elements.queueList.hidden = true;
  items[0].is_live = true;
  render();
  elements.queueList.hidden = false;
  actions = elements.queueList.queueActions.filter((button) => button.dataset.action === 'unlive');
  assert.equal(actions.length, 1);
  await actions[0].fire('click');
  assert.deepEqual(requests[1], { action: 'unlive', id: '1' });
});

test('changing the queue head reorders retained rows and removes replaced songs', async () => {
  const { queue, elements } = await createQueueRuntime();
  const songs = [1, 2, 3, 4].map(id => ({ id, song_name: `Song ${id}` }));
  queue.renderQueueState({ waiting: songs.slice(0, 3) });
  const [removed, second, third] = elements.queueList.children;
  queue.renderQueueState({ waiting: [songs[2], songs[3], songs[1]] });
  assert.equal(elements.queueList.children.length, 3);
  assert.equal(elements.queueList.children[0], third);
  assert.equal(elements.queueList.children[2], second);
  assert.equal(removed.parentNode, null);
  assert.equal(elements.queueList.queueActions.find(button => button.dataset.action === 'live').dataset.id, '3');
});

test('request feedback preserves an empty queue while receiving settings still update its hint', async () => {
  const { queue, elements } = await createQueueRuntime();
  const settings = { paused: 'false', danmakuMonitoringEnabled: 'true' };
  queue.renderQueueState({ waiting: [] }, settings);
  const receiving = elements.queueList.innerHTML;
  const empty = Object.getOwnPropertyDescriptor(elements.queueList, 'innerHTML');
  let rewrites = 0;
  Object.defineProperty(elements.queueList, 'innerHTML', { ...empty, set(value) { rewrites++; empty.set.call(this, value); } });
  queue.renderQueueState({ waiting: [], requestResult: { id: 'rejected', accepted: false } }, settings);
  assert.equal(rewrites, 0);
  queue.renderQueueState({ waiting: [] }, { ...settings, paused: 'true' });
  assert.notEqual(elements.queueList.innerHTML, receiving);
  const paused = elements.queueList.innerHTML;
  queue.renderQueueState({ waiting: [] }, { ...settings, paused: 'true', danmakuMonitoringEnabled: 'false' });
  assert.notEqual(elements.queueList.innerHTML, paused);
  queue.renderQueueState({ waiting: [] }, settings);
  assert.equal(elements.queueList.innerHTML, receiving);
});

test('SC and song copy buttons copy their own text once after state refresh', async () => {
  const { renderPanels, elements, copied } = await createQueueRuntime();
  renderState(renderPanels);
  await elements.superChatList.buttons[0].click();
  await elements.queueList.buttons[0].click();
  renderState(renderPanels, '更新后的 SC');
  await elements.superChatList.buttons[0].click();

  assert.deepEqual(copied, [MESSAGE, '测试歌名', '更新后的 SC']);
});

test('SC copy remains bound after the SC queue renders independently', async () => {
  const { superChats, renderPanels, elements, copied } = await createQueueRuntime();
  renderState(renderPanels);
  superChats.renderSuperChatQueue([{ id: 3, price: 2, message: MESSAGE }]);
  await elements.superChatList.buttons[0].click();

  assert.deepEqual(copied, [MESSAGE]);
});

test('SC status and reorder retain the focused action and send the current operation for its record', async () => {
  const requests = [];
  const { superChats, elements } = await createQueueRuntime({ fetch: async (url, options) => {
    if (url === '/api/state') return { json: async () => ({ ok: true, data: {} }) };
    requests.push(JSON.parse(options.body));
    return { ok: true, text: async () => JSON.stringify({ ok: true }) };
  } });
  const items = [{ id: 1, price: 30 }, { id: 2, price: 30 }];
  superChats.renderSuperChatQueue(items);
  const action = elements.superChatList.actions.find(button => button.dataset.id === '2' && button.dataset.scAction === 'assist');
  action.focus();
  superChats.renderSuperChatQueue([{ ...items[1], status: 'assisted' }, items[0]]);
  assert.equal(elements.superChatList.actions[0], action);
  assert.equal(action.ownerDocument.activeElement, action);
  await action.fire('click');
  assert.deepEqual(requests, [{ action: 'unassist', id: '2' }]);
});

test('SC copy falls back when the clipboard API is denied', async () => {
  const { renderPanels, elements, copied, messages, inputs } = await createQueueRuntime({ clipboardMode: 'denied' });
  renderState(renderPanels);
  await elements.superChatList.buttons[0].click();

  assert.deepEqual(copied, [MESSAGE]);
  assert.equal(inputs.size, 0);
  const failed = await createQueueRuntime({ clipboardMode: 'denied', fallbackOk: false });
  renderState(failed.renderPanels);
  await failed.elements.superChatList.buttons[0].click();
  assert.deepEqual(failed.copied, []);
  assert.equal(failed.messages.length, 1);
  assert.notEqual(failed.messages[0], messages[0], 'failure notice differs from success notice');
});

for (const scenario of ['response-after-expiry', 'delete-during-fade', 'explicit-clear']) {
  test(`SC undo keeps the correct batch after ${scenario}`, async () => {
    let pending;
    let requestCount = 0;
    const response = (undo) => ({ ok: true, text: async () => JSON.stringify({ ok: true, undo }) });
    const { superChats, elements, clock } = await createQueueRuntime({ fetch: async (url) => {
      if (url === '/api/state') return { json: async () => ({ ok: true, data: {} }) };
      assert.equal(url, '/api/superchats/delete');
      requestCount++;
      if (requestCount === 1) return response({ token: 'first', count: 1, expiresAt: 10000 });
      pending = Promise.withResolvers();
      return pending.promise;
    } });
    superChats.initSuperChatForm();
    superChats.renderSuperChatQueue([{ id: 1, price: 30 }, { id: 2, price: 30 }]);
    const deletes = elements.superChatList.actions.filter((button) => button.dataset.scAction === 'delete');
    await deletes[0].fire('click');
    assert.equal(elements.superChatUndo.hidden, false);
    assert.equal(elements.superChatUndoBtn.disabled, false);

    clock.tick(scenario === 'delete-during-fade' ? 10500 : 9990);
    const second = deletes[1].fire('click');
    await Promise.resolve();
    if (scenario === 'explicit-clear') superChats.clearSuperChatUndo();
    else if (scenario === 'response-after-expiry') clock.tick(20);
    pending.resolve(response({ token: 'new-batch', count: 2, expiresAt: clock.now() + 10000 }));
    await second;

    if (scenario === 'explicit-clear') {
      assert.equal(elements.superChatUndoBtn.disabled, true, 'clear rejects a late delete response');
      clock.tick(1000);
      assert.equal(elements.superChatUndo.hidden, true);
    } else {
      assert.equal(elements.superChatUndoBtn.disabled, false, 'the valid new batch remains undoable');
      clock.tick(1000);
      assert.equal(elements.superChatUndo.hidden, false, 'the previous hide timer is cancelled');
      clock.tick(9000);
      assert.equal(elements.superChatUndoBtn.disabled, true);
      clock.tick(1000);
      assert.equal(elements.superChatUndo.hidden, true);
    }
  });
}

test('queue random click stays disabled while pending and recovers after success or failure', async () => {
  const dom = createDom();
  const clock = createClock();
  const elements = Object.fromEntries(
    ['randomSongBtn', 'nextBtn', 'clearBtn'].map((id) => [id, dom.documentRef.createElement('button')]),
  );
  const calls = [];
  let pending = Promise.withResolvers();
  const globals = {
    window: { ...dom.windowRef, __API_TOKEN__: 'test-token' },
    document: {
      ...dom.documentRef,
      getElementById: (id) => elements[id] || dom.documentRef.getElementById(id),
    },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (url === '/api/state') {
        return { json: async () => ({ ok: true, data: {} }) };
      }
      return pending.promise;
    },
  };
  const queue = await loadModuleExports(path.resolve(__dirname, '../../public/js/admin/queue.js'), globals);
  queue.initQueueForm();
  const button = elements.randomSongBtn;
  const click = button.fire('click');
  assert.equal(button.disabled, true);
  await button.fire('click');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/queue/random');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-token');
  assert.deepEqual(JSON.parse(calls[0].options.body), {});
  pending.resolve({
    ok: true,
    text: async () => JSON.stringify({ ok: true, data: { song_name: '测试歌' } }),
  });
  await click;
  assert.equal(button.disabled, false);
  assert.equal(calls[1].url, '/api/state');

  pending = Promise.withResolvers();
  const failedClick = button.fire('click');
  pending.resolve({
    ok: false,
    status: 400,
    text: async () => JSON.stringify({ ok: false, error: '当前已暂停接收点歌。' }),
  });
  await failedClick;
  assert.equal(button.disabled, false);
  assert.equal(calls.length, 3);
});

test('disposing SC cancels queued work and keeps late responses out of a remounted view', async () => {
  const pending = Promise.withResolvers();
  const requests = [];
  let reloads = 0;
  const response = undo => ({ ok: true, text: async () => JSON.stringify({ ok: true, undo }) });
  const { superChats, elements, clock } = await createQueueRuntime({ fetch: async (url, options) => {
    if (url === '/api/state') { reloads++; return { json: async () => ({ ok: true, data: {} }) }; }
    requests.push({ url, body: JSON.parse(options.body) });
    if (requests.length === 1) return pending.promise;
    return response({ token: 'current-view', count: 3, expiresAt: 10000 });
  } });
  superChats.initSuperChatForm();
  superChats.initSuperChatForm();
  assert.equal(elements.superChatList.listeners.get('wheel').size, 1);
  superChats.renderSuperChatQueue([{ id: 1, price: 30 }, { id: 2, price: 30 }]);
  const deletes = elements.superChatList.actions.filter(button => button.dataset.scAction === 'delete');
  const first = deletes[0].fire('click');
  const queued = deletes[1].fire('click');
  await Promise.resolve();
  superChats.disposeSuperChats();
  superChats.disposeSuperChats();
  assert.equal(elements.superChatList.listeners.get('wheel').size, 0);
  assert.equal(elements.superChatUndoBtn.listeners.has('click'), false);
  assert.equal(elements.superChatUndo.hidden, true);

  superChats.initSuperChatForm();
  superChats.renderSuperChatQueue([{ id: 3, price: 30 }]);
  await elements.superChatList.actions.find(button => button.dataset.scAction === 'delete').fire('click');
  pending.resolve(response({ token: 'previous-view', count: 1, expiresAt: 100 }));
  await Promise.all([first, queued]);
  assert.deepEqual(requests.map(request => request.body.id), ['1', '3'], 'the disposed queue must never send its second deletion');
  assert.equal(reloads, 1, 'a late response cannot reload the remounted view');
  clock.tick(1100);
  assert.equal(elements.superChatUndo.hidden, false, 'the old response cannot replace the current undo timer');
  await elements.superChatUndoBtn.fire('click');
  assert.equal(requests.at(-1).url, '/api/superchats/undo');
  assert.equal(requests.at(-1).body.token, 'current-view');
  superChats.disposeSuperChats();
  clock.tick(10000);
  assert.equal(elements.superChatUndo.hidden, true);
  assert.equal(elements.superChatList.listeners.get('wheel').size, 0);
});
