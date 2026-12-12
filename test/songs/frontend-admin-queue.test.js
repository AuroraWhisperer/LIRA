'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { loadModuleExports } = require('../helpers/frontend-modules');
const { createDom, createClock } = require('../helpers/toast-dom');
const { allNodes, findByClass } = require('../helpers/fake-dom');

const ROOT_DIR = path.join(__dirname, '../..');
const MESSAGE = '测试 "SC" & <留言>\n继续加油 ⚡🥵';
const LIVE_MODE_URL = '/api/settings?return=minimal';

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
    list.getElementsByClassName = name => allNodes(list).filter(node => node.classList.contains(name));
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
    queueLiveModeDialog: dom.documentRef.createElement('dialog'),
    superChatSize: {},
    songCount: {},
    queueSize: {},
    liveStatus: {},
    toast: dom.container,
    ...Object.fromEntries(['superChatUndo', 'superChatUndoMessage', 'superChatUndoBtn', 'randomSongBtn', 'clearBtn']
      .map((id) => [id, dom.documentRef.createElement(id.endsWith('Btn') ? 'button' : 'div')])),
  };
  const dialog = elements.queueLiveModeDialog;
  dialog.open = false;
  dialog.showModal = () => { assert.equal(dialog.open, false); dialog.open = true; };
  dialog.close = value => {
    assert.equal(dialog.open, true);
    dialog.open = false;
    if (value !== undefined) dialog.returnValue = value;
    dialog.fire('close');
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
    renderPanels: (state, changedKeys) => render({ state, changedKeys }),
    elements,
    copied,
    messages,
    inputs,
    clock,
  };
}

function renderState(renderPanels, message = MESSAGE) {
  renderPanels({
    queue: { current: { id: 2, song_name: '测试歌名' }, waiting: [] },
    superChats: [{ id: 1, price: 30, message }],
  });
}

function recordQueueRequests(statusFor = () => 200) {
  const requests = [];
  async function fetch(url, options) {
    const body = options.body && JSON.parse(options.body);
    requests.push({ url, body });
    const status = await statusFor(url, body);
    const ok = status === 200;
    return { ok, status, text: async () => JSON.stringify({ ok }), json: async () => ({ ok, data: {} }) };
  }
  return { requests, fetch };
}

function rowAction(list, id, action) {
  return list.queueActions.find(button => button.dataset.id === String(id) && button.dataset.action === action);
}

test('removing a song targets its row once even if the queue reorders', async () => {
  const pending = Promise.withResolvers();
  const { requests, fetch } = recordQueueRequests(() => pending.promise);
  const { queue, elements: { queueList } } = await createQueueRuntime({ fetch });
  const first = { id: 1, song_name: '队首歌曲' };
  const selected = { id: 2, song_name: '要移除的歌' };
  queue.renderQueueState({ waiting: [first, selected] });
  const click = rowAction(queueList, selected.id, 'delete').fire('click');
  queue.renderQueueState({ waiting: [selected, first] });
  const repeated = rowAction(queueList, selected.id, 'delete').fire('click');
  pending.resolve(200);
  await Promise.all([click, repeated]);
  assert.deepEqual(requests.filter(r => r.body).map(r => r.body), [{ action: 'delete', id: '2' }]);
});

test('row removal reports failure once and allows a retry', async () => {
  const { requests, fetch } = recordQueueRequests(() => requests.length === 1 ? 503 : 200);
  const { queue, elements } = await createQueueRuntime({ fetch });
  queue.renderQueueState({ waiting: [{ id: 1, song_name: '待移除的歌' }] });
  const remove = rowAction(elements.queueList, 1, 'delete');
  await remove.fire('click');
  assert.equal(elements.toast.children.length, 1);
  await remove.fire('click');
  assert.equal(requests.filter(r => r.url === '/api/queue/action').length, 2);
});

test('every row offers LIVE and cross-row clicks wait for the pending action and snapshot', async () => {
  const reloading = Promise.withResolvers();
  const finishReload = Promise.withResolvers();
  const { requests, fetch } = recordQueueRequests(async url => {
    if (url === '/api/state') {
      reloading.resolve();
      await finishReload.promise;
    }
    return 200;
  });
  const { queue, elements } = await createQueueRuntime({ fetch });
  const items = [{ id: 1, song_name: '<歌曲>' }, { id: 2, song_name: '待唱' }];
  const render = () => queue.renderQueueState({ waiting: items });
  render();
  const originalAction = elements.queueList.queueActions.find(button => button.dataset.action === 'live');
  queue.renderQueueState({ waiting: items.map(item => ({ ...item })), requestResult: { id: 'rejected', accepted: false } });
  const actions = elements.queueList.queueActions.filter(button => button.dataset.action === 'live');
  assert.equal(actions[0], originalAction, 'request feedback preserves existing queue controls');
  assert.deepEqual(actions.map(button => button.dataset.id), ['1', '2']);
  assert.match(findByClass(elements.queueList, 'song').innerHTML, /&lt;歌曲&gt;/);
  const click = actions[0].fire('click');
  assert.equal(elements.queueLiveModeDialog.open, false, 'the head works before a mode has been chosen');
  await actions[1].fire('click');
  items.push({ id: 3, song_name: '新增' });
  render();
  assert.equal(rowAction(elements.queueList, 1, 'live'), originalAction);
  await reloading.promise;
  await rowAction(elements.queueList, 3, 'live').fire('click');
  await originalAction.fire('click');
  finishReload.resolve();
  await click;
  assert.deepEqual(requests.map(request => request.url), ['/api/queue/action', '/api/state']);
  assert.deepEqual(requests[0].body, { action: 'live', id: '1' });
  elements.queueList.hidden = true;
  items[0].is_live = true;
  render();
  elements.queueList.hidden = false;
  assert.equal(rowAction(elements.queueList, 1, 'unlive'), originalAction);
  await originalAction.fire('click');
  assert.deepEqual(requests[2].body, { action: 'unlive', id: '1' });
});

test('the first non-head LIVE saves the chosen mode before acting on the clicked song', async () => {
  const saving = Promise.withResolvers();
  const saved = Promise.withResolvers();
  const { requests, fetch } = recordQueueRequests(async url => {
    if (url === LIVE_MODE_URL) {
      saving.resolve();
      await saved.promise;
    }
    return 200;
  });
  const { renderPanels, elements: { queueList, queueLiveModeDialog: dialog } } = await createQueueRuntime({ fetch });
  const items = [1, 2, 3].map(id => ({ id, song_name: `Song ${id}` }));
  const state = { queue: { waiting: items }, settings: { queueLivePinMode: 'pin', queueLivePinModeConfigured: 'false' } };
  renderPanels(state);
  const target = rowAction(queueList, 2, 'live');
  const click = target.fire('click');
  assert.equal(dialog.open, true);
  await rowAction(queueList, 3, 'live').fire('click');
  dialog.close('keep');
  await saving.promise;
  await rowAction(queueList, 1, 'live').fire('click');
  assert.deepEqual(requests, [{ url: LIVE_MODE_URL, body: { queueLivePinMode: 'keep', queueLivePinModeConfigured: 'true' } }]);

  // A remote mark arrives while saving. Keep the original intent and ID.
  state.queue = { waiting: [items[2], { ...items[1], is_live: true }, items[0]] };
  renderPanels(state, ['queue']);
  saved.resolve();
  await click;
  assert.deepEqual(requests.map(request => request.url), [LIVE_MODE_URL, '/api/queue/action', '/api/state']);
  assert.deepEqual(requests[1].body, { action: 'live', id: '2' });

  const next = rowAction(queueList, 1, 'live');
  state.settings = { queueLivePinMode: 'keep', queueLivePinModeConfigured: 'true' };
  renderPanels(state, ['settings']);
  assert.equal(rowAction(queueList, 2, 'unlive'), target);
  assert.equal(target.getAttribute('aria-pressed'), 'true');
  await next.fire('click');
  assert.deepEqual(requests.slice(3).map(request => request.url), ['/api/queue/action', '/api/state']);
  assert.deepEqual(requests[3].body, { action: 'live', id: '1' });
});

test('cancelling or failing the first mode save leaves LIVE untouched and allows retry', async () => {
  const { requests, fetch } = recordQueueRequests(() => 503);
  const { queue, elements: { queueList, queueLiveModeDialog: dialog, toast } } = await createQueueRuntime({ fetch });
  queue.renderQueueState({ waiting: [{ id: 1 }, { id: 2 }] });
  const target = rowAction(queueList, 2, 'live');
  const cancelled = target.fire('click');
  dialog.close('');
  await cancelled;
  assert.equal(requests.length, 0);
  const failedSave = target.fire('click');
  dialog.close('pin');
  await failedSave;
  assert.equal(toast.children.length, 1);
  const retry = target.fire('click');
  dialog.close(); // Escape closes a native dialog without setting a new returnValue.
  await retry;
  assert.deepEqual(requests.map(request => request.url), [LIVE_MODE_URL]);
  assert.equal(target.getAttribute('aria-pressed'), 'false');
});

test('a 409 refreshes the queue once and releases LIVE for the remaining song', async () => {
  const { requests, fetch } = recordQueueRequests((_url, body) => body?.id === '2' ? 409 : 200);
  const { queue, elements: { queueList } } = await createQueueRuntime({ fetch });
  const current = { id: 1, is_live: true };
  const settings = { queueLivePinModeConfigured: 'true' };
  queue.renderQueueState({ current, waiting: [{ id: 2 }] }, settings);
  await rowAction(queueList, 2, 'live').fire('click');
  assert.deepEqual(requests.map(request => request.url), ['/api/queue/action', '/api/state']);
  queue.renderQueueState({ current }, settings);
  await rowAction(queueList, 1, 'unlive').fire('click');
  assert.deepEqual(requests[2].body, { action: 'unlive', id: '1' });
});

test('changing the head reuses rows and keeps manual pinning independent of LIVE', async () => {
  const { requests, fetch } = recordQueueRequests();
  const { queue, elements } = await createQueueRuntime({ fetch });
  const songs = [1, 2, 3, 4].map(id => ({ id, song_name: `Song ${id}` }));
  queue.renderQueueState({ waiting: songs.slice(0, 3) });
  const [removed, second, third] = elements.queueList.children;
  const live = rowAction(elements.queueList, 3, 'live');
  live.focus();
  queue.renderQueueState({ waiting: [{ ...songs[2], is_live: true }, songs[3], songs[1]] });
  assert.equal(elements.queueList.children.length, 3);
  assert.equal(elements.queueList.children[0], third);
  assert.equal(elements.queueList.children[2], second);
  assert.equal(removed.parentNode, null);
  assert.equal(rowAction(elements.queueList, 3, 'unlive'), live);
  assert.equal(live.ownerDocument.activeElement, live);
  assert.equal(rowAction(elements.queueList, 3, 'pin'), undefined);
  assert.equal(rowAction(elements.queueList, 3, 'unpin'), undefined);
  await rowAction(elements.queueList, 4, 'pin').fire('click');
  queue.renderQueueState({ waiting: [{ ...songs[3], is_pinned: true, is_live: true }, songs[2], songs[1]] });
  await rowAction(elements.queueList, 4, 'unpin').fire('click');
  assert.deepEqual(requests.filter(r => r.body).map(r => r.body), [{ action: 'pin', id: '4' }, { action: 'unpin', id: '4' }]);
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
    ['randomSongBtn', 'clearBtn'].map((id) => [id, dom.documentRef.createElement('button')]),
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
