'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const path = require('node:path');

const { loadModuleExports } = require('../helpers/frontend-modules');
const { createDom, createClock } = require('../helpers/toast-dom');

const ROOT_DIR = path.resolve(__dirname, '../..');
const STORAGE_KEY = 'admin.streamerWorkbench.v3';
const PREVIOUS_STORAGE_KEY = 'admin.streamerWorkbench.v2';
const LEGACY_STORAGE_KEY = 'admin.streamerPlanner.v1';

async function plannerFormFixture(t, { globals, fanProfiles, plannerReminders, plannerCloud, stored = new Map() } = {}) {
  const { documentRef: document, windowRef: window, windowListeners, container } = createDom();
  const events = new EventTarget();
  document.addEventListener = events.addEventListener.bind(events);
  document.removeEventListener = events.removeEventListener.bind(events);
  const clock = createClock();
  const create = document.createElement;
  document.createElement = tag => {
    const node = create(tag);
    Object.assign(node, { value: '', checked: false, dataset: {}, open: false });
    node.classList.toggle = (name, on) => node.classList[on ? 'add' : 'remove'](name);
    node.showModal = () => { node.open = true; };
    node.close = () => { node.open = false; };
    node.querySelectorAll = () => [];
    node.closest = () => tag === 'button' ? node : null;
    const children = new Map();
    node.querySelector = selector => {
      if (!node.className.includes('lira-confirm-backdrop')) return null;
      if (!children.has(selector)) {
        const child = document.createElement('button');
        children.set(selector, child);
        node.append(child);
      }
      return children.get(selector);
    };
    return node;
  };
  document.createElementNS = (_ns, tag) => document.createElement(tag);
  const nodes = new Map([['toast', container]]);
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, document.createElement('div'));
    return nodes.get(id);
  };
  document.getElementById = get;
  const radios = ['live', 'work', 'personal'].map(value => ({ value, checked: value === 'live' }));
  get('plannerEventForm').querySelectorAll = () => radios;
  get('plannerEventForm').querySelector = () => radios.find(radio => radio.checked);
  window.localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) };
  window.setInterval = () => 1;
  window.clearInterval = () => {};
  window.plannerReminders = plannerReminders;
  window.plannerCloud = plannerCloud;
  if (fanProfiles) {
    window.fanProfiles = fanProfiles;
    const panel = get('otherDailyTodoFeature');
    document.body.append(panel);
    panel.closest = () => null;
  }
  let nextId = 0;
  const { todo } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/admin/streamer-planner.js'), {
    document, window, ...clock, ...globals, crypto: { randomUUID: () => `event-${++nextId}` },
    MutationObserver: class { observe() {} disconnect() {} },
  });
  t.after(() => { for (const listener of windowListeners.get('pagehide') || []) listener(); });
  todo.init();
  get('plannerNoteType').value = 'idea';
  return { document, get, clock, radios, stored, todo, windowListeners };
}

const settle = () => new Promise(setImmediate);

function plannerBridge(initial = {}) {
  const updates = [];
  const listeners = new Set();
  const bridge = {
    account: { owner: 'alpha', accountName: '主播' },
    snapshot: { revision: 1, events: [], notes: [], tasks: [], ...initial },
    updates,
    listeners,
    getAccount: async () => bridge.account,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify(revision = null) {
      for (const listener of listeners) listener({ owner: bridge.account?.owner ?? null, revision });
    },
    read: async (_owner, since) => ({ ok: true, data: since === bridge.snapshot.revision
      ? { revision: since, unchanged: true } : structuredClone(bridge.snapshot) }),
    async update(owner, { baseRevision, changes }) {
      updates.push({ owner, baseRevision, changes });
      for (const { collection, id, value } of changes) {
        const items = bridge.snapshot[collection];
        const index = items.findIndex(item => item.id === id);
        if (index >= 0) items.splice(index, 1);
        if (value) items.push(value);
      }
      bridge.notify(++bridge.snapshot.revision);
      return { ok: true, data: structuredClone(bridge.snapshot) };
    },
  };
  return bridge;
}

test('unowned workbench is private until confirmed, preserves promoted links and cannot be claimed twice', async t => {
  const old = JSON.stringify({ version: 3, tasks: [{ id: 'same', title: '旧待办', done: true, createdAt: 'bad' }],
    notes: [{ id: '旧备忘', body: '待合并', promotedTaskId: 'same', pinned: true }],
    events: [{ id: 'fan:private', title: '档案投影', date: '2099-01-01', readonly: true }] });
  const stored = new Map([[STORAGE_KEY, old]]);
  const bridge = plannerBridge({ tasks: [{ id: 'same', title: '云端待办', createdAt: new Date().toISOString() }] });
  const { todo, get, document, windowListeners } = await plannerFormFixture(t, { stored, plannerCloud: bridge });
  await settle();
  assert.equal(document.body.children.some(node => node.className.includes('lira-confirm-backdrop')), false);
  assert.equal(get('plannerImport').hidden, false);
  assert.ok(get('plannerImportMessage').textContent.includes(bridge.account.accountName));
  assert.equal(todo.getState().notes.length, 0);
  assert.equal(bridge.updates.length, 0);
  await get('plannerImportConfirm').fire('click');
  await settle();
  const imported = todo.getTasks().find(task => task.done);
  const note = todo.getState().notes[0];
  assert.notEqual(imported.id, 'same');
  assert.equal(note.promotedTaskId, imported.id);
  assert.match(note.id, /^[a-zA-Z0-9_-]{1,100}$/);
  assert.equal(new Date(imported.createdAt).toISOString(), imported.createdAt);
  assert.equal(bridge.updates.length, 1);
  assert.equal(bridge.updates[0].changes.length, 2);
  assert.equal(todo.getState().events.length, 0);
  assert.equal(stored.get(STORAGE_KEY), old);
  get('plannerNoteBody').value = '未提交';
  const alpha = bridge.snapshot;
  bridge.account = { owner: 'beta', accountName: '主播' };
  bridge.snapshot = { revision: 0, tasks: [], notes: [], events: [] };
  bridge.notify();
  assert.equal(todo.getTasks().length, 0);
  assert.equal(get('plannerNoteBody').value, '');
  await settle();
  assert.equal(get('plannerImport').hidden, true);
  await get('plannerImportConfirm').fire('click');
  assert.equal(todo.getState().notes.length, 0);
  assert.equal(bridge.updates.length, 1);
  bridge.account = { owner: 'alpha', accountName: '改名后' };
  bridge.snapshot = alpha;
  bridge.notify();
  await settle();
  assert.equal(todo.getState().notes[0].id, note.id);
  assert.equal(get('plannerImport').hidden, true);
  for (const listener of windowListeners.get('pagehide')) listener();
  assert.equal(bridge.listeners.size, 0);
});

test('declining a v2 import, or changing owner while confirming, leaves the original private and available', async t => {
  const old = JSON.stringify({ version: 2, session: { title: '周年直播' }, tasks: [], notes: [] });
  const stored = new Map([[PREVIOUS_STORAGE_KEY, old]]);
  const bridge = plannerBridge();
  const { get, todo } = await plannerFormFixture(t, { stored, plannerCloud: bridge });
  await settle();
  get('plannerImportSkip').fire('click');
  assert.equal(get('plannerImport').hidden, true);
  bridge.account = null;
  bridge.notify();
  assert.equal(get('streamerPlanner').inert, true);
  bridge.account = { owner: 'beta', accountName: '另一主播' };
  bridge.notify();
  await settle();
  assert.equal(get('plannerImport').hidden, false);
  bridge.account = { owner: 'alpha', accountName: '主播' };
  await get('plannerImportConfirm').fire('click');
  await settle();
  assert.equal(todo.getState().events.length, 0);
  assert.equal(bridge.updates.length, 0);
  await get('plannerImportConfirm').fire('click');
  await settle();
  assert.equal(bridge.updates[0].owner, 'alpha');
  assert.equal(todo.getState().events[0].title, '周年直播');
  assert.equal(stored.get(PREVIOUS_STORAGE_KEY), old);
});

test('cloud edits preserve open drafts and one reminder; conflicts require a choice and fans stay local', async t => {
  const createdAt = new Date().toISOString();
  const event = { id: 'calendar', title: '晚场', date: '2099-01-01', time: '20:00', reminderTime: '20:00', createdAt };
  const bridge = plannerBridge({ events: [event], notes: [{ id: 'note', body: '原文', createdAt }] });
  const agendas = [];
  const { get, todo, document, stored } = await plannerFormFixture(t, {
    plannerCloud: bridge,
    plannerReminders: { sync: async ({ agenda }) => { agendas.push(agenda); return { ok: true, supported: true }; } },
    fanProfiles: { invoke: async () => ({ ok: true, data: [{ ...event, id: 'fan:private', readonly: true, title: '粉丝生日' }] }) },
  });
  await settle();
  const action = (key, id) => {
    const target = document.createElement('button');
    target.dataset[key] = id;
    return get('streamerPlanner').fire('click', { target });
  };
  await action('calendarDate', event.date);
  assert.match(get('plannerAgendaList').textContent, /粉丝生日/);
  await action('noteEdit', 'note');
  get('plannerNoteBody').value = '本机草稿';
  get('plannerTaskTitle').value = '待办草稿';
  await action('eventEdit', event.id);
  get('plannerEventTitle').value = '日程草稿';
  event.title = '网页日程';
  bridge.snapshot.notes[0].body = '网页备忘';
  bridge.notify(++bridge.snapshot.revision);
  await settle();
  assert.equal(get('plannerNoteBody').value, '本机草稿');
  assert.equal(get('plannerTaskTitle').value, '待办草稿');
  assert.equal(get('plannerEventTitle').value, '日程草稿');
  assert.equal(JSON.parse(agendas.at(-1)).title, '网页日程');
  assert.equal(bridge.updates.length, 0);
  await get('plannerEventForm').fire('submit', { preventDefault() {} });
  assert.equal(get('plannerConflict').hidden, false);
  assert.match(get('plannerRemoteVersion').textContent, /网页日程/);
  get('plannerKeepRemote').fire('click');
  assert.equal(todo.getState().events[0].title, '网页日程');
  const count = agendas.length;
  await get('plannerNoteForm').fire('submit', { preventDefault() {} });
  assert.equal(bridge.updates.length, 0);
  assert.match(get('plannerLocalVersion').textContent, /本机草稿/);
  get('plannerKeepLocal').fire('click');
  await settle();
  bridge.notify();
  await settle();
  assert.equal(bridge.updates.length, 1);
  assert.equal(bridge.updates[0].changes[0].value.body, '本机草稿');
  assert.equal(agendas.length, count);
  assert.ok([...stored.values(), ...agendas, JSON.stringify(bridge.updates)].every(value => !value.includes('粉丝生日')));
});

test('a second visible task starts editing against what was rendered before a web rename', async t => {
  const createdAt = new Date().toISOString();
  const bridge = plannerBridge({ tasks: [{ id: 'a', title: '准备', createdAt }, { id: 'b', title: '排练', createdAt }] });
  const { get } = await plannerFormFixture(t, { plannerCloud: bridge });
  await settle();
  const root = get('streamerPlanner');
  const [first, second] = get('plannerTaskList').children;
  const [check, target, remove] = second.children;
  target.closest = () => second;
  second.querySelector = selector => selector === '[data-task-complete]' ? check : remove;
  root.fire('focusin', { target: first.children[1] });
  bridge.snapshot.tasks[1].title = '网页排练';
  bridge.notify(++bridge.snapshot.revision);
  await settle();
  root.fire('focusout', { target: first.children[1] });
  root.fire('focusin', { target });
  target.value = '本机排练';
  root.fire('change', { target });
  await settle();
  assert.equal(bridge.updates.length, 0);
  assert.equal(get('plannerConflict').hidden, false);
  assert.match(get('plannerRemoteVersion').textContent, /网页排练/);
});

test('promoting a long note never sends a title ending in cut-off whitespace', async t => {
  const bridge = plannerBridge();
  const { todo } = await plannerFormFixture(t, { plannerCloud: bridge });
  await settle();
  const prefix = '歌'.repeat(79);
  const note = todo.addNote({ body: `${prefix} 第二段` });
  await settle();
  todo.promoteNote(note.id);
  await settle();
  assert.equal(bridge.updates.at(-1).changes.find(change => change.collection === 'tasks').value.title, prefix);
});

test('a focused task keeps its draft after a website deletion, then saves it as a conflict', async t => {
  const bridge = plannerBridge({ tasks: [{ id: 'task', title: '修改前', createdAt: new Date().toISOString() }] });
  const { get, clock, todo } = await plannerFormFixture(t, { plannerCloud: bridge });
  await settle();
  const root = get('streamerPlanner');
  const row = get('plannerTaskList').children[0];
  const [check, target, remove] = row.children;
  target.closest = () => row;
  row.querySelector = selector => selector === '[data-task-complete]' ? check : remove;
  root.fire('focusin', { target });
  target.value = '改到一半';
  bridge.snapshot.tasks = [];
  bridge.notify(++bridge.snapshot.revision);
  await settle();
  assert.equal(get('plannerTaskList').children[0], row);
  assert.equal(target.value, '改到一半');
  root.fire('change', { target });
  root.fire('focusout', { target });
  clock.tick(0);
  assert.equal(get('plannerConflict').hidden, false);
  assert.equal(todo.getTasks()[0].title, '改到一半');
  assert.equal(bridge.updates.length, 0);
  get('plannerKeepRemote').fire('click');
  assert.equal(todo.getTasks().length, 0);
});

test('date navigation reuses the calendar index until planner records or fan events change', async t => {
  const builds = [];
  let fanEvents = [];
  const { todo, get, stored, windowListeners } = await plannerFormFixture(t, {
    globals: { WeakMap: class extends WeakMap {
      set(key, value) {
        if (value?.dates && value?.months) builds.push(key);
        return super.set(key, value);
      }
    } },
    fanProfiles: { invoke: async () => ({ ok: true, data: fanEvents }) },
  });
  await new Promise(setImmediate);
  const date = '2099-11-03';
  const first = todo.addEvent({ title: '晚场', date, time: '20:00' });
  todo.addEvent({ title: '午场', date, time: '12:00' });
  builds.length = 0;
  for (const key of ['ArrowRight', 'ArrowLeft']) get('plannerCalendarGrid').fire('keydown', { key, preventDefault() {} });
  const agenda = () => get('plannerAgendaList').textContent;
  assert.match(agenda(), /午场.*晚场/);
  assert.equal(builds.length, 0);
  todo.updateEvent(first.id, { time: '10:00' });
  todo.getState().events[0].title = '外部副本';
  assert.match(agenda(), /晚场.*午场/);
  const refreshFans = async () => {
    for (const listener of windowListeners.get('fan-profiles-changed')) listener();
    await new Promise(setImmediate);
  };
  fanEvents = [{ id: 'fan-1', date, time: '11:00', readonly: true, title: '粉丝提醒', detail: '', type: 'work' }];
  await refreshFans();
  assert.match(agenda(), /晚场.*粉丝提醒.*午场/);
  assert.equal(stored.get(STORAGE_KEY).includes('粉丝提醒'), false);
  fanEvents = [];
  await refreshFans();
  assert.doesNotMatch(agenda(), /粉丝提醒|外部副本/);
  todo.removeEvent(first.id);
  assert.doesNotMatch(agenda(), /晚场/);
});

test('Today updates both the selected calendar day and the page heading after midnight', async t => {
  let time = new Date(2026, 10, 24, 23, 59).getTime();
  const { get } = await plannerFormFixture(t, { globals: { Date: class extends Date {
    constructor(...args) { super(...(args.length ? args : [time])); }
    static now() { return time; }
  } } });
  assert.match(get('plannerTodayLabel').textContent, /11月24日/);
  time += 60000;
  await get('plannerGoToday').fire('click');
  assert.match(get('plannerTodayLabel').textContent, /11月25日/);
  const selected = get('plannerCalendarGrid').children.find(day => day.getAttribute('aria-pressed') === 'true');
  assert.equal(selected.dataset.calendarDate, '2026-11-25');
});

test('cancelling a failed event submission leaves only the next unrelated task after reload', async t => {
  const { get, stored, todo } = await plannerFormFixture(t);
  const dialog = get('plannerEventDialog');
  dialog.showModal();
  get('plannerEventTitle').value = '核对彩排时间';
  get('plannerEventDate').value = '2026-11-25';
  get('plannerEventAllDay').checked = true;
  const write = t.mock.method(stored, 'set', () => { throw new Error('quota'); }, { times: 1 });
  await get('plannerEventForm').fire('submit', { preventDefault() {} });
  assert.equal(write.mock.callCount(), 1);
  assert.ok(dialog.open && !get('plannerEventError').hidden);
  dialog.close();
  todo.addTask({ title: '更换备用电池' });
  const saved = (await loadTodo(stored)).todo.getState();
  assert.equal(saved.tasks[0].title, '更换备用电池');
  assert.equal(saved.events.length, 0);
});

test('a blank event title after a quota failure gets validation feedback and a corrected retry saves once', async t => {
  const { get, stored } = await plannerFormFixture(t);
  const dialog = get('plannerEventDialog');
  const error = get('plannerEventError');
  const submit = () => get('plannerEventForm').fire('submit', { preventDefault() {} });
  dialog.showModal();
  get('plannerEventAllDay').checked = true;
  get('plannerEventDate').value = '2099-11-25';
  get('plannerEventTitle').value = '彩排';
  const writes = t.mock.method(stored, 'set', () => { throw new Error('quota'); }, { times: 1 });
  await submit();
  const storageError = error.textContent;
  get('plannerEventTitle').value = '   ';
  await submit();
  assert.ok(dialog.open && !error.hidden && error.textContent);
  assert.notEqual(error.textContent, storageError);
  assert.equal(writes.mock.callCount(), 1);
  get('plannerEventTitle').value = '补录彩排';
  await submit();
  assert.equal(dialog.open, false);
  assert.deepEqual(JSON.parse(stored.get(STORAGE_KEY)).events.map(event => event.title), ['补录彩排']);
});

test('a task checkbox skips reminder serialization after a successful sync and retries a failed sync', async t => {
  let serialized = 0;
  let calls = 0;
  let rejectSync = false;
  const { get, todo } = await plannerFormFixture(t, {
    globals: { JSON: { parse: JSON.parse, stringify(value, ...args) {
      if (value?.localAt && value.remindAt) serialized++;
      return JSON.stringify(value, ...args);
    } } },
    plannerReminders: { sync: async () => { calls++; return { ok: !rejectSync, supported: true }; } },
  });
  const task = todo.addTask({ title: '准备' });
  const toggle = done => get('streamerPlanner').fire('change', { target: { dataset: { taskComplete: task.id }, checked: done } });
  const first = todo.addEvent({ title: '晚场', date: '2099-11-03', time: '19:00', reminderTime: '19:00' });
  todo.addEvent({ title: '午场', date: '2099-11-03', time: '12:00', reminderTime: '12:00' });
  await new Promise(setImmediate);
  const before = calls;
  serialized = 0;
  toggle(true);
  assert.equal(calls, before);
  assert.equal(serialized, 0);
  rejectSync = true;
  todo.updateEvent(first.id, { time: '20:00' });
  await new Promise(setImmediate);
  rejectSync = false;
  toggle(false);
  await new Promise(setImmediate);
  assert.equal(calls, before + 2);
});

for (const [field, value] of [['Type', 'review'], ['Body', '']]) {
  test(`switching memos confirms a draft with only ${field} changed`, async t => {
    const { document, get, clock, todo } = await plannerFormFixture(t);
    const first = todo.addNote({ body: '第一条', type: 'idea' });
    const second = todo.addNote({ body: '第二条', type: 'promise' });
    const edit = note => {
      const button = document.createElement('button');
      button.dataset.noteEdit = note.id;
      return get('streamerPlanner').fire('click', { target: button });
    };
    await edit(first);
    get(`plannerNote${field}`).value = value;
    for (const accept of [false, true]) {
      const pending = edit(second);
      const dialog = document.body.children.find(node => node.className.includes('lira-confirm-backdrop'));
      assert.ok(dialog, `editor shows ${get('plannerNoteType').value} / ${get('plannerNoteBody').value}`);
      dialog.querySelector(accept ? '.lira-confirm-confirm' : '.lira-confirm-cancel').fire('click');
      clock.tick(170);
      await pending;
      if (!accept) assert.equal(get(`plannerNote${field}`).value, value);
    }
    assert.equal(get('plannerNoteBody').value, second.body);
    assert.equal(get('plannerNoteType').value, second.type);
    assert.equal(todo.getState().notes.find(note => note.id === first.id).body, first.body);
  });
}

test('cancelling event deletion preserves the draft, while confirmation deletes only the saved target', async t => {
  const { document, get, clock, radios, stored, todo } = await plannerFormFixture(t);
  const original = todo.addEvent({ title: '原日程', date: '2026-11-20', time: '20:00' });
  const other = todo.addEvent({ title: '另一日程', date: '2026-11-21', time: '21:00' });
  const edit = document.createElement('button');
  edit.dataset.eventEdit = original.id;
  get('streamerPlanner').fire('click', { target: edit });
  const draft = { Title: '未保存的新名称', Date: '2026-11-22', Time: '22:00', Detail: '未保存的备注' };
  for (const [field, value] of Object.entries(draft)) get(`plannerEvent${field}`).value = value;
  radios.forEach(radio => { radio.checked = radio.value === 'personal'; });
  async function confirmDelete(accept) {
    const pending = get('plannerEventDelete').fire('click');
    const confirmation = document.body.children.find(node => node.className.includes('lira-confirm-backdrop'));
    confirmation.querySelector(accept ? '.lira-confirm-confirm' : '.lira-confirm-cancel').fire('click');
    clock.tick(170);
    await pending;
  }
  const before = stored.get(STORAGE_KEY);
  await confirmDelete(false);
  assert.equal(get('plannerEventDialog').open, true);
  for (const [field, value] of Object.entries(draft)) assert.equal(get(`plannerEvent${field}`).value, value);
  assert.equal(radios.find(radio => radio.checked).value, 'personal');
  assert.equal(stored.get(STORAGE_KEY), before);
  await confirmDelete(true);
  assert.deepEqual(Array.from(todo.getState().events, event => event.id), [other.id]);
});

async function loadTodo(stored = new Map(), storageOverrides = {}, plannerReminders) {
  let nextId = 0;
  const globals = {
    console,
    Date: class extends Date { static now() { return Date.parse('2026-10-02T09:00'); } },
    crypto: { randomUUID: () => `item-${++nextId}` },
    document: { getElementById: () => null },
    window: {
      AdminApp: {},
      plannerReminders,
      localStorage: {
        getItem: (key) => stored.get(key) ?? null,
        setItem: (key, value) => stored.set(key, value),
        ...storageOverrides,
      },
    },
  };
  const { todo } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/admin/streamer-planner.js'), globals);
  return { todo, stored };
}

test('new workbenches contain no fictional entries', async () => {
  const { todo } = await loadTodo();
  assert.equal(todo.getState().version, 3);
  for (const name of ['events', 'tasks', 'notes']) assert.equal(todo.getState()[name].length, 0);
});

test('v2 import leaves the old key intact and does not restore a deleted event on reload', async () => {
  const old = JSON.stringify({
    version: 2,
    session: { date: '2026-08-21', title: '周年直播' },
    tasks: [],
    notes: [{ id: 'memo', body: '原有备忘' }],
  });
  const stored = new Map([[PREVIOUS_STORAGE_KEY, old]]);
  const { todo } = await loadTodo(stored);
  assert.equal(todo.getState().events[0].title, '周年直播');
  todo.removeEvent(todo.getState().events[0].id);
  assert.equal(stored.get(PREVIOUS_STORAGE_KEY), old);
  const reloaded = (await loadTodo(stored)).todo;
  assert.equal(reloaded.getState().events.length, 0);
  assert.equal(reloaded.getState().notes[0].body, '原有备忘');
});

test('v1 import retains custom task progress and leaves the old key untouched', async () => {
  const old = JSON.stringify([
    {
      id: 'starter-preflight',
      title: '开播前检查麦克风、耳返和网络',
      period: 'today',
      category: 'prep',
    },
    { id: 'personal', title: '检查我的设备', category: 'prep', progress: 100 },
    { id: 'review', title: '整理高光', category: 'review', progress: 25 },
  ]);
  const stored = new Map([[LEGACY_STORAGE_KEY, old]]);
  const { todo } = await loadTodo(stored);
  assert.equal(todo.getTasks().length, 2);
  assert.equal(todo.getTasks()[0].done, true);
  assert.equal(todo.getTasks()[1].stage, 'after');
  assert.equal(todo.getTasks()[1].done, false);
  todo.addNote({ body: '迁移后继续记录' });
  assert.equal(stored.get(LEGACY_STORAGE_KEY), old);
  assert.equal((await loadTodo(stored)).todo.getTasks()[0].id, 'personal');
});

test('existing session and task APIs remain compatible', async () => {
  const { todo, stored } = await loadTodo();
  todo.updateSession({
    date: '2026-09-05',
    time: '21:30',
    title: '周末点歌回',
    goal: '嘉宾',
  });
  assert.equal(todo.getState().session.time, '21:30');
  assert.equal(todo.addTask({ title: '   ' }), null);
  const task = todo.addTask({ title: '  整理歌单  ', stage: 'later' });
  assert.equal(task.title, '整理歌单');
  assert.equal(task.stage, 'before');
  todo.updateTask(task.id, { title: '整理新歌', done: true });
  assert.equal(todo.getTasks()[0].done, true);
  todo.updateTask(task.id, { progress: 25, stage: 'after' });
  assert.equal(todo.getTasks()[0].done, false);
  assert.equal(todo.getTasks()[0].stage, 'after');
  assert.match(stored.get(STORAGE_KEY), /整理新歌/);
  assert.equal(todo.removeTask(task.id), true);
  assert.equal(todo.removeTask(task.id), false);
  assert.equal(todo.getTasks().length, 0);
});

test('events can be created, rescheduled, made all-day, reloaded and removed', async () => {
  const { todo, stored } = await loadTodo();
  assert.equal(todo.addEvent({ title: ' ', date: '2026-09-05' }), null);
  assert.equal(todo.addEvent({ title: '无效日期', date: '2026-02-30' }), null);
  const first = todo.addEvent({
    title: '联动直播',
    date: '2026-09-05',
    time: '20:00',
    type: 'live',
    detail: '嘉宾连麦',
  });
  const second = todo.addEvent({
    title: '剪辑交付',
    date: '2026-09-05',
    type: 'work',
  });
  assert.notEqual(first.id, second.id);
  assert.equal(todo.updateEvent(first.id, { date: '2026-02-30' }), null);
  assert.equal(todo.getState().events[0].date, '2026-09-05');
  todo.updateEvent(first.id, {
    title: '联动延期',
    date: '2026-10-01',
    time: '',
    type: 'personal',
  });
  const reloaded = (await loadTodo(stored)).todo;
  assert.equal(reloaded.getState().events[0].time, '');
  assert.equal(reloaded.getState().events[0].date, '2026-10-01');
  assert.equal(reloaded.getState().events[0].detail, '嘉宾连麦');
  assert.equal(reloaded.removeEvent(first.id), true);
  assert.equal(reloaded.removeEvent(first.id), false);
  assert.equal(reloaded.getState().events.length, 1);
});

test('memos support editing and pins without changing identity or task links', async () => {
  const { todo, stored } = await loadTodo();
  assert.equal(todo.addNote({ body: '  ' }), null);
  const note = todo.addNote({ body: '观众约好听新歌', type: 'promise' });
  const task = todo.promoteNote(note.id);
  assert.equal(todo.promoteNote(note.id).id, task.id);
  assert.equal(todo.getTasks().length, 1);
  assert.equal(task.stage, 'live');
  const edited = todo.updateNote(note.id, {
    body: '周末新歌专场',
    pinned: true,
    id: 'cannot-change',
  });
  assert.equal(edited.id, note.id);
  assert.equal(edited.createdAt, note.createdAt);
  assert.equal(edited.promotedTaskId, task.id);
  assert.equal(edited.pinned, true);
  assert.equal(todo.updateNote(note.id, { body: ' ' }), null);
  const reloaded = (await loadTodo(stored)).todo;
  assert.equal(reloaded.getState().notes[0].body, '周末新歌专场');
  assert.equal(reloaded.getState().notes[0].pinned, true);
  todo.removeTask(task.id);
  assert.notEqual(todo.promoteNote(note.id).id, task.id);
  assert.equal(todo.removeNote(note.id), true);
  assert.equal(todo.getState().notes.length, 0);
});

test('promoting a memo preserves Unicode at the task title limit and keeps the original memo', async () => {
  const { todo, stored } = await loadTodo();
  for (const length of [78, 79, 80]) {
    const prefix = 'a'.repeat(length);
    const body = `${prefix}😀后续备忘`;
    const note = todo.addNote({ body });
    const task = todo.promoteNote(note.id);
    assert.equal(task.title, length === 78 ? `${prefix}😀` : prefix);
    const restored = (await loadTodo(stored)).todo.getState();
    assert.equal(restored.tasks.find((item) => item.id === task.id).title, task.title);
    assert.equal(restored.notes.find((item) => item.id === note.id).body, body);
  }
});

test('returned collections cannot mutate saved records', async () => {
  const { todo } = await loadTodo();
  todo.addEvent({ title: '直播', date: '2026-09-05' });
  todo.addNote({ body: '备忘' });
  todo.addTask({ title: '待办' });
  const snapshot = todo.getState();
  snapshot.events[0].title = 'changed';
  snapshot.notes[0].body = 'changed';
  snapshot.tasks.length = 0;
  assert.equal(todo.getState().events[0].title, '直播');
  assert.equal(todo.getState().notes[0].body, '备忘');
  assert.equal(todo.getTasks().length, 1);
});

test('failed writes keep the latest records in memory', async () => {
  const stored = new Map();
  const { todo } = await loadTodo(stored, {
    setItem() {
      throw new Error('Quota exceeded');
    },
  });
  todo.addNote({ body: '未保存的内容' });
  assert.equal(todo.getState().notes[0].body, '未保存的内容');
  assert.equal(stored.has(STORAGE_KEY), false);
});

test('successfully saved events synchronize native reminders, reschedules and cancellations without duplicate calls', async () => {
  const calls = [];
  const bridge = { sync: async ({ agenda }) => { calls.push(agenda ? agenda.split('\n').map(JSON.parse) : []); return { ok: true, supported: true }; } };
  const { todo, stored } = await loadTodo(new Map(), {}, bridge);
  const event = todo.addEvent({ title: '学歌', date: '2026-10-02', time: '20:00', reminderTime: '20:00' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].localAt, '2026-10-02T20:00');
  todo.addTask({ title: '无关待办' });
  assert.equal(calls.length, 1);
  todo.updateEvent(event.id, { time: '21:00' });
  assert.equal(calls[1][0].localAt, '2026-10-02T21:00');
  assert.equal((await loadTodo(stored)).todo.getState().events[0].reminderTime, '21:00');
  todo.updateEvent(event.id, { reminderTime: '' });
  assert.equal(calls[2].length, 0);
  todo.updateEvent(event.id, { time: '', reminderTime: '09:00' });
  assert.equal(calls[3][0].localAt, '2026-10-02T09:00');
  todo.removeEvent(event.id);
  assert.equal(calls[4].length, 0);
  await Promise.resolve();
});

test('unreadable or unwritable storage never replaces the native reminder snapshot', async () => {
  const calls = [];
  const bridge = { sync: async (value) => { calls.push(value); return { ok: true, supported: true }; } };
  for (const [stored, overrides] of [
    [new Map([[STORAGE_KEY, '{broken']]), {}],
    [new Map(), { setItem() { throw new Error('Quota exceeded'); } }],
  ]) {
    const { todo } = await loadTodo(stored, overrides, bridge);
    todo.addEvent({ title: '学歌', date: '2026-10-02', time: '20:00', reminderTime: '20:00' });
  }
  assert.equal(calls.length, 0);
});

test('explicitly retrying the event persists it before synchronizing reminders', async () => {
  const stored = new Map();
  const calls = [];
  let writable = false;
  const bridge = { sync: async ({ agenda }) => {
    const persisted = JSON.parse(stored.get(STORAGE_KEY));
    assert.equal(persisted.events[0].title, '未保存的日程');
    calls.push(JSON.parse(agenda));
    return { ok: true, supported: true };
  } };
  const { todo } = await loadTodo(stored, {
    setItem(key, value) {
      if (!writable) throw new Error('Quota exceeded');
      stored.set(key, value);
    },
  }, bridge);
  const draft = { title: '未保存的日程', date: '2026-10-02', time: '20:00', reminderTime: '20:00' };
  assert.equal(todo.addEvent(draft), null);
  assert.equal(calls.length, 0);
  writable = true;
  todo.addEvent(draft);
  assert.equal(todo.getState().events.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].title, '未保存的日程');
  await Promise.resolve();
});
