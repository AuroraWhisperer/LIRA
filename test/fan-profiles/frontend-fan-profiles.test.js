'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { fanFixture, IDENTITY, interval } = require('../helpers/fan-profile-fixture');
const { createDom, createClock } = require('../helpers/toast-dom');

const ROOT = path.join(__dirname, '../..');

async function editorUi(t) {
  const { documentRef, windowRef, container } = createDom();
  const clock = createClock();
  const nodes = new Map(['fanEditorTitle', 'fanEditorFields', 'fanEditorHint', 'fanEditorError', 'fanSaveButton']
    .map((id) => [id, documentRef.createElement('div')]));
  nodes.get('fanEditorFields').inert = false;
  documentRef.getElementById = (id) => id === 'toast' ? container : nodes.get(id);
  const editor = documentRef.createElement('dialog');
  editor.classList.toggle = (name, enabled) => editor.classList[enabled ? 'add' : 'remove'](name);
  editor.showModal = () => { editor.open = true; };
  editor.close = () => { editor.open = false; };
  const form = documentRef.createElement('form');
  const cancel = documentRef.createElement('button');
  form.querySelector = (selector) => selector === '[data-fan-action="cancel-edit"]' ? cancel : null;
  const errors = [];
  const { createFanEditor } = await loadModuleExports(path.join(ROOT, 'public/js/admin/fans/editor.js'), {
    document: documentRef,
    window: windowRef,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  const controller = createFanEditor({ editor, form, onError: (error) => errors.push(error) });
  t.after(() => controller.dispose());
  return { controller, editor, form, cancel, nodes, errors, container,
    submit: () => form.fire('submit', { preventDefault() {} }) };
}

test('fan editor prevents repeated saves and cancellation while pending, preserving input on failure', async (t) => {
  const ui = await editorUi(t);
  const pending = deferred();
  const failure = new Error('保存失败');
  let writes = 0;
  ui.controller.open({ title: '编辑档案', fields: '<textarea>未保存内容</textarea>', read: () => {
    assert.equal(ui.nodes.get('fanEditorFields').inert, false);
    return '草稿';
  } }, async (value) => {
    assert.equal(value, '草稿');
    writes++;
    await pending.promise;
    throw failure;
  });
  const saving = ui.submit();
  assert.equal(ui.nodes.get('fanEditorFields').inert, true);
  await ui.submit();
  let prevented = false;
  ui.editor.fire('cancel', { preventDefault() { prevented = true; } });
  assert.equal(writes, 1);
  assert.equal(prevented, true);
  pending.resolve();
  await saving;
  assert.equal(ui.editor.open, true);
  assert.equal(ui.nodes.get('fanEditorFields').inert, false);
  assert.match(ui.nodes.get('fanEditorFields').innerHTML, /未保存内容/);
  assert.deepEqual(ui.errors, [failure]);
  ui.controller.dispose();
  await ui.submit();
  assert.equal(writes, 1);
});

test('fan editor keeps the next confirmation step open and submits its current description', async (t) => {
  const ui = await editorUi(t);
  const preview = deferred();
  const confirmation = deferred();
  t.after(() => { preview.resolve(); confirmation.resolve(); });
  let confirmed = 0;
  ui.controller.open({ title: '预览', fields: '', read: () => 'preview' }, async () => {
    ui.controller.open({ title: '确认恢复', fields: '', saveLabel: '确认恢复', read: () => 'confirmed' }, async (value) => {
      assert.equal(value, 'confirmed');
      confirmed++;
      await confirmation.promise;
      return { message: '恢复完成' };
    });
    await preview.promise;
    return { keepOpen: true };
  });
  const previewing = ui.submit();
  assert.equal(ui.editor.open, true);
  assert.equal(ui.nodes.get('fanEditorFields').inert, false);
  const confirming = ui.submit();
  assert.equal(confirmed, 1);
  preview.resolve();
  await previewing;
  assert.equal(ui.editor.open, true);
  assert.equal(ui.nodes.get('fanEditorFields').inert, true);
  assert.equal(ui.nodes.get('fanSaveButton').disabled, true);
  confirmation.resolve();
  await confirming;
  assert.equal(ui.editor.open, false);
  assert.equal(ui.nodes.get('fanEditorFields').inert, false);
});

for (const wait of ['file', 'preview']) {
  test(`a late restore ${wait} cannot replace a newer fan editor draft`, async (t) => {
    const ui = await editorUi(t);
    const { createFanTransferUi } = await loadModuleExports(path.join(ROOT, 'public/js/admin/fans/transfer-ui.js'));
    const file = Promise.withResolvers();
    const preview = Promise.withResolvers();
    const transfer = createFanTransferUi({
      openForm: ui.controller.open,
      beginIntent: ui.controller.beginIntent,
      request: () => preview.promise,
    });
    const restoring = transfer.restoreFile({ size: 2, text: () => wait === 'file' ? file.promise : Promise.resolve('{}') });
    await new Promise(setImmediate);
    ui.controller.open({ title: '新建档案', fields: '<textarea>尚未保存的备注</textarea>' }, async () => {});
    file.resolve('{}');
    preview.resolve({ added: 1, updated: 0, digest: 'backup', currentDigest: 'current' });
    await restoring;
    assert.equal(ui.nodes.get('fanEditorTitle').textContent, '新建档案');
    assert.match(ui.nodes.get('fanEditorFields').innerHTML, /尚未保存的备注/);
  });
}

test('a current restore preview opens the existing confirmation form', async t => {
  const ui = await editorUi(t);
  const { createFanTransferUi } = await loadModuleExports(path.join(ROOT, 'public/js/admin/fans/transfer-ui.js'));
  const transfer = createFanTransferUi({
    openForm: ui.controller.open,
    beginIntent: ui.controller.beginIntent,
    request: async () => ({ added: 1, updated: 0, digest: 'backup', currentDigest: 'current' }),
  });
  await transfer.restoreFile({ size: 2, text: async () => '{}' });
  assert.equal(ui.editor.open, true);
});

test('merge preview ignores a newer editor intent, including late failures', async t => {
  const ui = await editorUi(t);
  const { createFanTransferUi } = await loadModuleExports(path.join(ROOT, 'public/js/admin/fans/transfer-ui.js'));
  let pending;
  const transfer = createFanTransferUi({
    openForm: ui.controller.open,
    beginIntent: ui.controller.beginIntent,
    request: () => pending.promise,
  });
  for (const failure of [false, true]) {
    pending = Promise.withResolvers();
    const merging = transfer.mergeDraft({ id: 'old', revision: 1 }, 'target');
    ui.controller.open({ title: '新建档案', fields: '<textarea>尚未保存的备注</textarea>' }, async () => {});
    if (failure) pending.reject(new Error('old preview failed'));
    else pending.resolve({ source: {}, target: {}, recordCount: 0 });
    await merging;
    assert.match(ui.nodes.get('fanEditorFields').innerHTML, /尚未保存的备注/);
  }
  pending = Promise.withResolvers();
  const current = transfer.mergeDraft({ id: 'current', revision: 1 }, 'target');
  pending.resolve({ source: { alias: 'source' }, target: { alias: 'target' }, recordCount: 0 });
  await current;
  assert.match(ui.nodes.get('fanEditorFields').innerHTML, /source/);
});

for (const { action, response, marker } of [
  { action: 'snapshots', response: [{ id: 'snapshot-a', createdAt: '2026-11-12T00:00:00Z', reason: 'merge' }], marker: 'snapshot-a' },
  { action: 'suppressions', response: [{ name: 'Example', identity: ['bilibili', 'uid', '12345'] }], marker: '12345' },
]) {
  test(`fan ${action} only opens while its editor intent is current`, async (t) => {
    const ui = await editorUi(t);
    const { createFanTransferUi } = await loadModuleExports(path.join(ROOT, 'public/js/admin/fans/transfer-ui.js'));
    const pending = deferred();
    const transfer = createFanTransferUi({
      openForm: ui.controller.open,
      beginIntent: ui.controller.beginIntent,
      request: () => pending.promise,
    });
    const loading = transfer[action]();
    ui.controller.open({ title: '新建档案', fields: '<textarea>尚未保存的备注</textarea>' }, async () => {});
    pending.resolve(response);
    await loading;
    assert.match(ui.nodes.get('fanEditorFields').innerHTML, /尚未保存的备注/);
    await transfer[action]();
    assert.ok(ui.nodes.get('fanEditorFields').innerHTML.includes(marker));
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function holdReply(ui, action) {
  const gate = deferred();
  ui.handlers.set(action, async input => {
    ui.handlers.delete(action);
    const reply = ui.respond(input);
    await gate.promise;
    return reply;
  });
  return gate.resolve;
}

async function archiveUi(t, storage = new Map(), moduleFixtures = new Map()) {
  const f = fanFixture(t);
  const a = f.create({ alias: '当前观众A', birthday: { monthDay: '09-18' }, notes: '保留私人资料' });
  const note = f.record(a.id, 'note', { body: '保留这份手记' });
  const b = f.create({ alias: '归档观众B', identity: { ...IDENTITY, value: '900000002' } });
  f.run('save', { id: b.id, revision: b.revision, archived: true });
  const { documentRef, windowRef, windowListeners, container } = createDom();
  windowRef.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  };
  const clock = createClock();
  const nodes = new Map([['toast', container]]);
  const markup = fs.readFileSync(path.join(ROOT, 'public/pages/admin/toolbox/fan-profiles.html'), 'utf8');
  function node(dataset = {}) {
    const item = documentRef.createElement('div');
    item.dataset = dataset;
    item.value = '';
    item.scrollTop = 0;
    item.querySelector = () => null;
    item.querySelectorAll = () => [];
    item.closest = () => null;
    item.classList.toggle = (name, enabled) => item.classList[enabled ? 'add' : 'remove'](name);
    return item;
  }
  for (const [, id] of markup.matchAll(/\bid="([^"]+)"/g)) {
    const item = node();
    nodes.set(id, item);
    documentRef.body.append(item);
  }
  const mainPage = node();
  mainPage.classList.add('active');
  nodes.set('otherAssistantPage', mainPage);
  documentRef.getElementById = (id) => nodes.get(id);
  const filters = ['', 'active', 'past', 'favorite', 'incomplete', 'unknown'].map((fanFilter) => node({ fanFilter }));
  const scopes = ['back-profiles', 'archived'].map((fanAction) => node({ fanAction }));
  const pages = ['profiles', 'reminders', 'settings'].map((fanPage) => node({ fanPage }));
  for (const item of filters) item.setAttribute('aria-pressed', String(!item.dataset.fanFilter));
  scopes.forEach((item, index) => item.setAttribute('aria-pressed', String(index === 0)));
  nodes.get('fanProfilesWorkspace').querySelectorAll = (selector) => {
    if (selector === '[data-fan-filter]') return filters;
    if (selector === '.fan-scope [data-fan-action]') return scopes;
    if (selector === '[data-fan-page][role="tab"]') return pages;
    return [];
  };
  const listeners = new Map();
  documentRef.addEventListener = (event, callback) => listeners.set(event, callback);
  documentRef.removeEventListener = (event, callback) => { if (listeners.get(event) === callback) listeners.delete(event); };
  const observers = [];
  let poll;
  const ui = {
    f,
    a,
    b,
    note,
    nodes,
    clock,
    documentRef,
    calls: [],
    handlers: new Map(),
    contextId: 'test-context',
    events: [],
  };
  windowRef.dispatchEvent = (event) => {
    ui.events.push(event.type);
    for (const listener of windowListeners.get(event.type) || []) listener(event);
    return true;
  };
  ui.respond = ({ action, payload }) => ({
    ok: true,
    contextId: ui.contextId,
    syncStatus: 'offline',
    roomId: '42',
    data: action === 'guard-expiry' ? { state: 'ready', observedAt: new Date().toISOString(), badges: [] } : f.run(action === 'open' ? 'list' : action, payload),
  });
  windowRef.fanProfiles = {
    invoke: async (input) => {
      ui.calls.push(structuredClone(input));
      try {
        return await (ui.handlers.get(input.action)?.(input) ?? ui.respond(input));
      } catch (error) {
        return { ok: false, error: error.message };
      }
    },
  };
  const mod = await loadModuleExports(path.join(ROOT, 'public/js/admin/fans/index.js'), {
    Event,
    FormData: class { constructor(form) { return Object.entries(form.fields); } },
    document: documentRef,
    window: windowRef,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: (callback) => { poll = callback; return 1; },
    clearInterval() { poll = null; },
    MutationObserver: class {
      constructor(callback) {
        observers.push(callback);
      }
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  }, { moduleFixtures });
  ui.poll = () => poll?.();
  ui.setDocumentHidden = (value) => { documentRef.hidden = value; listeners.get('visibilitychange')?.(); };
  mod.initFanProfiles();
  ui.flush = () => new Promise(setImmediate);
  ui.click = async (dataset) => {
    const target = node(dataset);
    listeners.get('click')({ target: { closest: () => target } });
    await ui.flush();
  };
  ui.search = async (value, wait = true) => {
    nodes.get('fanSearch').value = value;
    nodes.get('fanSearch').fire('input');
    if (wait) {
      clock.tick(180);
      await ui.flush();
    }
  };
  ui.listCalls = () => ui.calls.filter((call) => ['open', 'list'].includes(call.action));
  ui.people = () => nodes.get('fanPeople').innerHTML;
  ui.detail = () => nodes.get('fanDetail').innerHTML;
  ui.visibilityChanged = () => observers[0]();
  t.after(() => {
    for (const listener of windowListeners.get('pagehide') || []) listener();
  });
  observers[0]();
  await ui.flush();
  ui.calls.length = 0;
  return ui;
}

test('automatic-update preferences serialize edits and flush the latest snapshot when the dialog closes', async t => {
  const ui = await archiveUi(t);
  const form = ui.nodes.get('fanEditorForm'), editor = ui.nodes.get('fanEditor');
  const cancel = ui.documentRef.createElement('button');
  form.querySelector = selector => selector === '[data-fan-action="cancel-edit"]' ? cancel : null;
  form.checkValidity = () => true;
  form.elements = {
    autoUpdate: { checked: true }, autoCreate: { checked: true }, autoSyncGuardRoster: { checked: false },
    accompanyMilestones: { value: '100, 365' }, showAccompanyInCalendar: { checked: true },
  };
  editor.showModal = () => { editor.open = true; };
  editor.close = () => { editor.open = false; editor.fire('close'); };
  const first = deferred();
  let writes = 0;
  ui.handlers.set('configure', input => ++writes === 1 ? first.promise : ui.respond(input));
  await ui.click({ fanAction: 'settings' });
  assert.equal(ui.nodes.get('fanSaveButton').hidden, true);
  form.elements.autoUpdate.checked = false;
  form.fire('input');
  ui.clock.tick(600);
  await ui.flush();
  form.elements.autoCreate.checked = false;
  form.fire('change');
  assert.equal(writes, 1);
  editor.close();
  form.elements.autoCreate.checked = true;
  first.resolve(ui.respond(ui.calls.find(call => call.action === 'configure')));
  await ui.flush();
  await ui.flush();
  const preferences = ui.calls.filter(call => call.action === 'configure');
  assert.equal(preferences.length, 2);
  assert.equal(preferences[0].payload.autoCreate, true);
  assert.equal(preferences[1].payload.autoCreate, false);
  assert.equal(preferences[1].payload.autoUpdate, false);
});

test('stopping former-name supplementation during the interval prevents the next profile request', async t => {
  const ui = await archiveUi(t);
  const response = data => ({ ok: true, contextId: ui.contextId, syncStatus: 'offline', data });
  ui.handlers.set('former-name-targets', () => response({ ids: [ui.a.id, ui.b.id] }));
  ui.handlers.set('supplement-former-names', () => response({ added: 1 }));
  await ui.click({ fanAction: 'supplement-all-former-names' });
  assert.equal(ui.calls.filter(call => call.action === 'supplement-former-names').length, 1);
  await ui.click({ fanAction: 'stop-former-names' });
  ui.clock.tick(2000);
  await ui.flush();
  assert.equal(ui.calls.filter(call => call.action === 'supplement-former-names').length, 1);
});

test('search and filters refresh only the list while polling and explicit refresh still update reminders', async t => {
  const ui = await archiveUi(t);
  await ui.search('A', false);
  await ui.click({ fanFilter: 'favorite' });
  ui.clock.tick(180);
  await ui.flush();
  await ui.search('B');
  assert.deepEqual(ui.listCalls().map(call => [call.payload.query, call.payload.filters]), [
    ['A', ['favorite']], ['B', ['favorite']],
  ]);
  await ui.click({ fanAction: 'clear-filter' });
  assert.equal(ui.listCalls().length, 3);
  assert.equal(ui.calls.filter(call => call.action === 'reminders').length, 0);
  const expiryReads = () => ui.calls.filter(call => call.action === 'guard-expiry');
  assert.equal(expiryReads().length, 0);
  ui.poll();
  await ui.flush();
  assert.equal(ui.calls.filter(call => call.action === 'reminders').length, 1);
  await ui.click({ fanAction: 'refresh' });
  assert.equal(ui.calls.filter(call => call.action === 'reminders').length, 2);
  assert.equal(expiryReads().length, 2);
  assert.ok(expiryReads().every(call => !call.payload?.query));
  const loading = deferred();
  ui.handlers.set('open', async input => { await loading.promise; return ui.respond(input); });
  ui.poll();
  await ui.flush();
  await ui.search('B');
  assert.equal(ui.calls.filter(call => call.action === 'reminders').length, 3,
    'a search superseding the list request must retain a pending reminder refresh');
  loading.resolve();
  await ui.flush();
});

test('fan polling pauses outside its main page and refreshes immediately on return', async (t) => {
  const ui = await archiveUi(t);
  const mainPage = ui.nodes.get('otherAssistantPage');
  mainPage.classList.remove('active');
  ui.visibilityChanged();
  ui.poll();
  await ui.flush();
  assert.equal(ui.calls.length, 0);
  mainPage.classList.add('active');
  ui.visibilityChanged();
  await ui.flush();
  assert.equal(ui.listCalls().length, 1);
  ui.calls.length = 0;
  ui.setDocumentHidden(true);
  ui.poll();
  await ui.flush();
  assert.equal(ui.calls.length, 0);
  ui.setDocumentHidden(false);
  await ui.flush();
  assert.equal(ui.listCalls().length, 1);
  ui.calls.length = 0;
  ui.nodes.get('otherFanProfilesFeature').hidden = true;
  ui.visibilityChanged();
  ui.poll();
  await ui.flush();
  assert.equal(ui.calls.length, 0);
});

test('reminder polls maintain the header without reading or rendering hidden profiles, then catch up on return', async t => {
  const file = path.join(ROOT, 'public/js/admin/fans/view.js');
  const view = await loadModuleExports(file);
  const renders = { list: 0, detail: 0 };
  const ui = await archiveUi(t, new Map(), new Map([[file, { ...view,
    renderPeople(...args) { renders.list++; return view.renderPeople(...args); },
    renderDetail(...args) { renders.detail++; return view.renderDetail(...args); },
  }]]));
  await ui.click({ fanId: ui.a.id });
  const oldRead = deferred();
  ui.handlers.set('detail', async input => {
    const oldProfile = ui.respond(input);
    await oldRead.promise;
    return oldProfile;
  });
  ui.poll();
  await ui.flush();
  await ui.click({ fanPage: 'reminders' });
  ui.calls.length = 0;
  renders.list = renders.detail = 0;
  for (let i = 0; i < 3; i++) { ui.poll(); await ui.flush(); }
  const count = action => ui.calls.filter(call => call.action === action).length;
  assert.deepEqual([count('detail'), renders.detail, renders.list], [0, 0, 0]);
  assert.deepEqual([count('open'), count('guard-expiry'), count('reminders')], [3, 3, 3]);
  const profile = ui.f.detail(ui.a.id);
  ui.f.run('save', { id: profile.id, revision: profile.revision, notes: '离开档案时更新' });
  ui.handlers.delete('detail');
  await ui.click({ fanPage: 'profiles' });
  assert.equal(count('detail'), 1);
  oldRead.resolve();
  await ui.flush();
  assert.match(ui.detail(), /离开档案时更新/);
  ui.calls.length = 0;
  await ui.click({ fanPage: 'settings' });
  ui.poll();
  await ui.flush();
  assert.deepEqual([count('detail'), count('reminders')], [0, 0]);
  await ui.click({ fanPage: 'reminders' });
  assert.equal(count('reminders'), 1);
});

test('returning from a reminder action immediately shows the next upcoming item in the profile list', async t => {
  const ui = await archiveUi(t);
  for (const day of [19, 20, 21])
    ui.f.record(ui.a.id, 'anniversary', { name: `见面日 ${day}`, date: `2026-09-${day}` });
  await ui.click({ fanAction: 'refresh' });
  ui.calls.length = 0;
  for (const status of ['handled', 'ignored', 'snoozed']) {
    const next = () => ui.f.run('list').profiles[0].nextReminder;
    const previous = next();
    assert.ok(ui.people().includes(previous.title));
    await ui.click({ fanPage: 'reminders' });
    await ui.click({ fanAction: `reminder-${status}`, profileId: ui.a.id, reminderKey: previous.key });
    await ui.click({ fanPage: 'profiles' });
    assert.ok(ui.people().includes(next().title));
    assert.ok(!ui.people().includes(previous.title));
  }
  assert.equal(ui.calls.filter(call => call.action === 'guard-expiry').length, 0);
});

test('an anniversary can be handled in detail from its configured start outside the reminder list window', async t => {
  const ui = await archiveUi(t);
  ui.f.setNow('2026-12-02T04:00:00Z');
  const data = { name: '初次见面', date: '2026-12-22', annual: true, advanceDays: 7 };
  const record = ui.f.record(ui.a.id, 'anniversary', data);
  const key = `anniversary:${record.id}:2026`;
  await ui.click({ fanId: ui.a.id });
  const hasControl = () => ui.detail().includes(`data-reminder-key="${key}"`);
  assert.equal(hasControl(), false);
  const form = ui.nodes.get('fanEditorForm'), editor = ui.nodes.get('fanEditor');
  const cancel = ui.documentRef.createElement('button');
  form.querySelector = selector => selector === '[data-fan-action="cancel-edit"]' ? cancel : null;
  editor.showModal = () => { editor.open = true; };
  editor.close = () => { editor.open = false; editor.fire('close'); };
  await ui.click({ fanAction: 'edit-record', recordId: record.id });
  form.fields = { name: data.name, date: data.date, annual: 'on', advanceDays: '30', occurredAt: '2026-12-02T12:00' };
  await form.fire('submit', { preventDefault() {} });
  assert.equal(hasControl(), true);
  assert.equal(ui.f.run('reminders').some(item => item.key === key), false);
  await ui.click({ fanAction: 'reminder-snoozed', profileId: ui.a.id, reminderKey: key });
  assert.equal(hasControl(), false);
  ui.f.setNow('2026-12-03T04:00:00Z');
  await ui.click({ fanAction: 'refresh' });
  assert.equal(hasControl(), true);
  await ui.click({ fanAction: 'reminder-handled', profileId: ui.a.id, reminderKey: key });
  assert.equal(hasControl(), false);
  assert.equal(ui.f.run('reminders').find(item => item.key === key)?.status, 'handled');
});

test('handling a reminder preserves a cross-scope selection and the newer list summary', async t => {
  const ui = await archiveUi(t);
  const other = ui.f.create({ alias: '另一位观众', identity: null });
  ui.f.record(other.id, 'anniversary', { name: '见面日', date: '2026-09-18' });
  await ui.click({ fanAction: 'archived' });
  await ui.click({ fanPage: 'reminders' });
  const releaseDetail = holdReply(ui, 'detail');
  const releaseList = holdReply(ui, 'list');
  const save = deferred();
  ui.handlers.set('reminder-state', async input => { await save.promise; return ui.respond(input); });
  await ui.click({ fanAction: 'open-reminder', profileId: other.id });
  await ui.click({ fanAction: 'reminder-handled', profileId: ui.a.id, reminderKey: 'birthday:2026' });
  releaseDetail();
  await ui.flush();
  save.resolve();
  await ui.flush();
  releaseList();
  await ui.flush();
  assert.match(ui.detail(), /另一位观众/);
  assert.doesNotMatch(ui.people(), /生日/);
});

test('a failed list refresh leaves a saved reminder in history and the list can be retried', async t => {
  const ui = await archiveUi(t);
  await ui.click({ fanPage: 'reminders' });
  ui.handlers.set('list', () => { throw new Error('列表读取失败'); });
  await ui.click({ fanAction: 'reminder-handled', profileId: ui.a.id, reminderKey: 'birthday:2026' });
  const reminders = ui.nodes.get('fanRemindersPage').innerHTML;
  assert.match(reminders, /data-reminder-group="history"/);
  assert.doesNotMatch(reminders, /data-fan-action="reminder-handled"/);
  assert.equal(ui.nodes.get('fanPageError').hidden, false);
  ui.handlers.delete('list');
  await ui.click({ fanPage: 'profiles' });
  await ui.click({ fanAction: 'refresh' });
  assert.match(ui.people(), /当前观众A/);
  assert.doesNotMatch(ui.people(), /生日/);
});

test('a reminder write preserves the expiry read of a poll still waiting for open', async t => {
  const ui = await archiveUi(t);
  ui.f.record(ui.a.id, 'membership', interval('2026-09-01', '2026-09-30'));
  let days = 2;
  ui.handlers.set('guard-expiry', input => ({ ...ui.respond(input), data: {
    state: 'ready', observedAt: new Date(Date.now() - 300000).toISOString(), badges: [{ profileId: ui.a.id, level: 3, days }],
  } }));
  await ui.click({ fanAction: 'refresh' });
  assert.match(ui.people(), /剩2天/);
  await ui.click({ fanPage: 'reminders' });
  ui.calls.length = 0;
  const releaseSave = holdReply(ui, 'reminder-state');
  await ui.click({ fanAction: 'reminder-handled', profileId: ui.a.id, reminderKey: 'birthday:2026' });
  const releaseOpen = holdReply(ui, 'open');
  ui.poll();
  await ui.flush();
  releaseSave();
  await ui.flush();
  days = 1;
  releaseOpen();
  await ui.flush();
  await ui.click({ fanPage: 'profiles' });
  assert.equal(ui.calls.filter(call => call.action === 'guard-expiry').length, 1);
  assert.match(ui.people(), /剩1天/);
});

test('hiding the local reminder banner persists without changing reminders or notifying the calendar', async (t) => {
  const storage = new Map();
  const ui = await archiveUi(t, storage);
  const summary = ui.nodes.get('fanReminderSummary');
  assert.equal(summary.hidden, false);
  const reminders = ui.f.run('reminders');
  await ui.click({ fanPage: 'reminders' });
  const reminderMarkup = ui.nodes.get('fanRemindersPage').innerHTML;
  assert.ok(reminderMarkup);
  await ui.click({ fanPage: 'profiles' });
  const events = ui.events.slice();
  await ui.click({ fanAction: 'hide-reminder-summary' });
  assert.equal(summary.hidden, true);
  assert.equal(ui.calls.length, 0, 'dismissal never writes to the reminder service');
  assert.deepEqual(ui.events, events, 'dismissal does not invalidate calendar projections');
  assert.deepEqual(ui.f.run('reminders'), reminders);
  assert.equal(ui.nodes.get('fanRemindersPage').innerHTML, reminderMarkup);
  await ui.poll();
  await ui.flush();
  assert.equal(summary.hidden, true, 'polling must not restore the banner');
  const reopened = await archiveUi(t, storage);
  assert.equal(reopened.nodes.get('fanReminderSummary').hidden, true);
});

test('expiry loads after local profiles, clears renewed warnings, and ignores late reads after context changes', async (t) => {
  const ui = await archiveUi(t);
  const pending = deferred();
  ui.handlers.set('guard-expiry', () => pending.promise);
  ui.f.record(ui.a.id, 'membership', interval('2026-09-01', '2026-09-30'));
  await ui.click({ fanAction: 'refresh' });
  assert.match(ui.people(), /当前观众A/);
  assert.doesNotMatch(ui.people(), /fan-expiry-badge/);
  await ui.click({ fanPage: 'reminders' });
  await ui.click({ fanAction: 'reminder-handled', profileId: ui.a.id, reminderKey: 'birthday:2026' });
  await ui.click({ fanPage: 'profiles' });
  const response = { ok: true, contextId: ui.contextId, roomId: '42', data: {
    state: 'ready', observedAt: new Date().toISOString(), badges: [{ profileId: ui.a.id, level: 3, days: 0 }],
  } };
  const expiryReads = () => ui.calls.filter(call => call.action === 'guard-expiry').length;
  const before = expiryReads();
  await ui.search('没有匹配');
  pending.resolve(response);
  await ui.flush();
  assert.doesNotMatch(ui.people(), /fan-expiry-badge/);
  await ui.search('当前观众A');
  assert.match(ui.people(), /fan-expiry-badge/);
  assert.equal(expiryReads(), before);
  ui.handlers.delete('guard-expiry');
  await ui.click({ fanAction: 'refresh' });
  assert.doesNotMatch(ui.people(), /fan-expiry-badge/);
  const old = deferred();
  ui.handlers.set('guard-expiry', () => old.promise);
  await ui.click({ fanAction: 'refresh' });
  ui.contextId = 'other-context';
  ui.handlers.delete('guard-expiry');
  await ui.click({ fanAction: 'refresh' });
  old.resolve(response);
  await ui.flush();
  assert.doesNotMatch(ui.people(), /fan-expiry-badge/);
});

test('search refreshes expiry for a changed room and retries a failed read while sharing a pending recovery', async t => {
  const ui = await archiveUi(t);
  ui.f.record(ui.a.id, 'membership', interval('2026-09-01', '2026-09-30'));
  let roomId = '42';
  const expiryRooms = [];
  const recovery = deferred();
  ui.handlers.set('list', input => ({ ...ui.respond(input), roomId }));
  ui.handlers.set('reminders', input => ({ ...ui.respond(input), roomId }));
  ui.handlers.set('guard-expiry', async input => {
    expiryRooms.push(roomId);
    if (expiryRooms.length === 2) throw new Error('offline');
    const reply = { ...ui.respond(input), roomId };
    reply.data.badges = [{ profileId: ui.a.id, level: 3, days: roomId === '42' ? 3 : 1 }];
    if (expiryRooms.length === 3) await recovery.promise;
    return reply;
  });
  await ui.click({ fanAction: 'refresh' });
  assert.match(ui.people(), /剩3天/);
  const releasePoll = holdReply(ui, 'open');
  ui.poll();
  await ui.flush();
  const releaseOldRoom = holdReply(ui, 'list');
  await ui.search('当前');
  roomId = '99';
  ui.handlers.set('list', input => ({ ...ui.respond(input), roomId }));
  await ui.search('A');
  assert.deepEqual(expiryRooms, ['42', '99']);
  assert.doesNotMatch(ui.people(), /剩3天/);
  await ui.click({ fanFilter: 'active' });
  await ui.click({ fanAction: 'clear-filter' });
  assert.deepEqual(expiryRooms, ['42', '99', '99']);
  recovery.resolve();
  await ui.flush();
  assert.match(ui.people(), /剩1天/);
  releaseOldRoom();
  releasePoll();
  await ui.flush();
  await ui.search('A');
  assert.equal(expiryRooms.length, 3);
  assert.match(ui.people(), /剩1天/);
});

test('archive polling keeps the archive search scope and checks expiry status for that scope', async t => {
  const ui = await archiveUi(t);
  await ui.click({ fanAction: 'archived' });
  await ui.search('B');
  ui.calls.length = 0;
  await ui.poll();
  await ui.flush();
  assert.deepEqual(ui.listCalls().map(call => call.payload), [{ archived: true, query: 'B', filters: [] }]);
  assert.deepEqual(ui.calls.filter(call => call.action === 'guard-expiry').map(call => call.payload?.archived), [true]);
  assert.equal(ui.calls.filter(call => call.action === 'reminders').length, 1);
});

test('switching scope clears pending search and filters once while same-scope navigation preserves them', async (t) => {
  const ui = await archiveUi(t);
  await ui.click({ fanFilter: 'active' });
  await ui.search('找不到归档观众', false);
  await ui.click({ fanId: ui.a.id });
  await ui.click({ fanAction: 'expand' });
  ui.calls.length = 0;
  await ui.click({ fanAction: 'archived' });
  ui.clock.tick(180);
  await ui.flush();
  assert.equal(ui.listCalls().length, 1);
  assert.deepEqual(ui.listCalls()[0].payload, { query: '', filters: [], archived: true });
  assert.doesNotMatch(ui.detail(), /当前观众A/);
  assert.match(ui.people(), /归档观众B/);
  await ui.search('900000002');
  await ui.click({ fanFilter: 'incomplete' });
  const before = ui.listCalls().length;
  await ui.click({ fanAction: 'archived' });
  await ui.click({ fanPage: 'settings' });
  await ui.click({ fanPage: 'profiles' });
  assert.equal(ui.listCalls().length, before);
  assert.equal(ui.nodes.get('fanSearch').value, '900000002');
  await ui.click({ fanAction: 'refresh' });
  ui.poll();
  await ui.flush();
  assert.deepEqual(ui.listCalls().at(-1).payload, { query: '900000002', filters: ['incomplete'], archived: true });
  await ui.click({ fanFilter: '' });
  assert.deepEqual(ui.listCalls().at(-1).payload, { query: '900000002', filters: [], archived: true });
  await ui.search('没有匹配');
  await ui.click({ fanAction: 'clear-filter' });
  assert.match(ui.people(), /归档观众B/);
  assert.equal(ui.listCalls().at(-1).payload.archived, true);
});

test('blacklisting clears the selected fan and invalidates calendar only after a successful save', async (t) => {
  const ui = await archiveUi(t);
  await ui.click({ fanId: ui.a.id });
  ui.handlers.set('suppress', () => ({ ok: false, error: '保存失败' }));
  await ui.click({ fanAction: 'suppress' });
  assert.match(ui.detail(), /当前观众A/);
  assert.equal(ui.events.includes('fan-profiles-changed'), false);
  ui.handlers.delete('suppress');
  await ui.click({ fanAction: 'suppress' });
  assert.doesNotMatch(ui.people(), /当前观众A/);
  assert.doesNotMatch(ui.detail(), /当前观众A|保留私人资料/);
  assert.equal(ui.events.filter((name) => name === 'fan-profiles-changed').length, 1);
  assert.equal(ui.f.run('suppression-list').length, 1);
});

test('unblocking another fan in settings keeps the selected detail and refreshes the list and reminders', async t => {
  const ui = await archiveUi(t);
  const other = ui.f.create({
    alias: '观众乙', identity: { ...IDENTITY, value: '900000003' }, birthday: { monthDay: '09-18' },
  });
  ui.f.run('suppress', { id: other.id, revision: other.revision });
  const form = ui.nodes.get('fanEditorForm'), editor = ui.nodes.get('fanEditor');
  const cancel = ui.documentRef.createElement('button');
  form.querySelector = selector => selector === '[data-fan-action="cancel-edit"]' ? cancel : null;
  form.elements = { identity: { value: '0' }, confirm: { checked: true } };
  editor.showModal = () => { editor.open = true; };
  editor.close = () => { editor.open = false; editor.fire('close'); };

  await ui.click({ fanId: ui.a.id });
  await ui.click({ fanPage: 'settings' });
  await ui.click({ fanAction: 'suppressions' });
  await form.fire('submit', { preventDefault() {} });
  await ui.click({ fanPage: 'profiles' });
  assert.match(ui.detail(), /当前观众A/);
  assert.match(ui.people(), /观众乙/);
  await ui.click({ fanPage: 'reminders' });
  assert.match(ui.nodes.get('fanRemindersPage').innerHTML, /观众乙/);
});

test('scope loading hides old entries, ignores stale results, and failure retries in the target scope', async (t) => {
  const ui = await archiveUi(t);
  const old = deferred();
  const snapshot = ui.respond({ action: 'list', payload: { archived: false } });
  ui.handlers.set('list', async () => {
    await old.promise;
    return snapshot;
  });
  await ui.search('A');
  ui.handlers.set('list', async () => {
    throw new Error('读取测试失败');
  });
  await ui.click({ fanAction: 'archived' });
  assert.doesNotMatch(ui.people(), /data-fan-id|暂无已归档档案/);
  old.resolve();
  await ui.flush();
  assert.doesNotMatch(ui.people(), /当前观众A/);
  const loading = deferred();
  ui.handlers.set('open', async (input) => {
    await loading.promise;
    return ui.respond(input);
  });
  await ui.click({ fanAction: 'refresh' });
  assert.doesNotMatch(ui.people(), /data-fan-id|暂无已归档档案/);
  loading.resolve();
  await ui.flush();
  assert.match(ui.people(), /归档观众B/);
});

test('deleting an expanded profile returns to the remaining list and ignores a late detail reply', async t => {
  const ui = await archiveUi(t);
  ui.f.run('save', { id: ui.b.id, revision: ui.f.detail(ui.b.id).revision, archived: false });
  await ui.click({ fanId: ui.a.id });
  await ui.click({ fanAction: 'expand' });
  assert.equal(ui.nodes.get('fanSplit').classList.contains('fan-expanded'), true);
  const form = ui.nodes.get('fanEditorForm'), editor = ui.nodes.get('fanEditor');
  const cancel = ui.documentRef.createElement('button');
  form.querySelector = selector => selector === '[data-fan-action="cancel-edit"]' ? cancel : null;
  form.elements = { confirm: { checked: true }, suppress: { checked: false } };
  editor.showModal = () => { editor.open = true; };
  editor.close = () => { editor.open = false; editor.fire('close'); };
  const release = holdReply(ui, 'detail');
  await ui.click({ fanId: ui.a.id });
  await ui.click({ fanAction: 'delete' });
  await form.fire('submit', { preventDefault() {} });
  await ui.flush();
  release();
  await ui.flush();
  assert.equal(ui.nodes.get('fanSplit').classList.contains('fan-expanded'), false);
  assert.doesNotMatch(ui.detail(), /当前观众A/);
  assert.match(ui.people(), /归档观众B/);
  await ui.click({ fanId: ui.b.id });
  assert.match(ui.detail(), /归档观众B/);
});

test('archive and restore preserve identity, notes and reminder state with feedback only after save', async (t) => {
  const ui = await archiveUi(t);
  ui.f.run('reminder-state', { profileId: ui.a.id, key: 'birthday:2026', status: 'handled' });
  await ui.click({ fanId: ui.a.id });
  const saved = deferred();
  ui.handlers.set('save', async (input) => {
    await saved.promise;
    return ui.respond(input);
  });
  await ui.click({ fanAction: 'archive' });
  assert.match(ui.people(), /当前观众A/);
  assert.match(ui.detail(), /保留私人资料/);
  saved.resolve();
  await ui.flush();
  assert.doesNotMatch(ui.people(), /当前观众A/);
  assert.doesNotMatch(ui.detail(), /当前观众A/);
  assert.equal(
    ui.f.run('reminders').some((item) => item.profileId === ui.a.id),
    false,
  );
  await ui.click({ fanAction: 'archived' });
  await ui.search(IDENTITY.value);
  assert.match(ui.people(), /当前观众A/);
  await ui.click({ fanId: ui.a.id });
  ui.calls.length = 0;
  await ui.click({ fanAction: 'archive' });
  assert.equal(ui.listCalls().length, 1);
  assert.doesNotMatch(ui.people(), /data-fan-id/);
  const restored = ui.f.detail(ui.a.id);
  assert.equal(restored.archived, false);
  assert.equal(restored.notes, '保留私人资料');
  assert.ok(restored.records.some((record) => record.id === ui.note.id && record.data.body === '保留这份手记'));
  assert.equal(restored.reminders.find((item) => item.key === 'birthday:2026').status, 'handled');
  await ui.click({ fanAction: 'back-profiles' });
  assert.match(ui.people(), /当前观众A/);
  await ui.click({ fanId: ui.a.id });
  await ui.click({ fanAction: 'favorite' });
  assert.equal(ui.f.detail(ui.a.id).favorite, true);
});

test('save failure keeps the visible profile and restoring the last archive clears detail', async (t) => {
  const ui = await archiveUi(t);
  await ui.click({ fanAction: 'archived' });
  await ui.click({ fanId: ui.b.id });
  ui.handlers.set('save', async () => {
    throw new Error('保存测试失败');
  });
  await ui.click({ fanAction: 'archive' });
  assert.match(ui.people(), /归档观众B/);
  assert.match(ui.detail(), /归档观众B/);
  ui.handlers.delete('save');
  await ui.click({ fanAction: 'archive' });
  assert.doesNotMatch(ui.people(), /data-fan-id/);
  assert.doesNotMatch(ui.detail(), /归档观众B/);
});

test('successful archive followed by refresh failure stays saved and does not reopen detail', async (t) => {
  const ui = await archiveUi(t);
  await ui.click({ fanId: ui.a.id });
  ui.handlers.set('list', async () => {
    throw new Error('列表刷新失败');
  });
  await ui.click({ fanAction: 'archive' });
  assert.equal(ui.f.detail(ui.a.id).archived, true);
  assert.doesNotMatch(ui.detail(), /当前观众A/);
});

test('returning to the list invalidates an in-flight detail and still allows opening it later', async (t) => {
  const ui = await archiveUi(t);
  const pending = deferred();
  ui.handlers.set('detail', async (input) => { await pending.promise; return ui.respond(input); });
  await ui.click({ fanId: ui.a.id });
  await ui.click({ fanAction: 'back-list' });
  pending.resolve();
  await ui.flush();
  assert.doesNotMatch(ui.detail(), /保留私人资料/);
  ui.handlers.delete('detail');
  await ui.click({ fanId: ui.a.id });
  assert.match(ui.detail(), /保留私人资料/);
});

for (const navigation of ['another profile', 'pending profile', 'back to list', 'same profile again']) {
  test(`a late special-follow response preserves ${navigation}`, async (t) => {
    const ui = await archiveUi(t);
    const c = ui.f.create({ alias: '当前观众C', identity: { ...IDENTITY, value: '900000003' } });
    await ui.click({ fanId: ui.a.id });
    const saved = deferred();
    ui.handlers.set('save', async (input) => {
      const result = ui.respond(input);
      await saved.promise;
      return result;
    });
    await ui.click({ fanAction: 'favorite' });
    const selected = deferred();
    if (navigation === 'pending profile') {
      ui.handlers.set('detail', async (input) => {
        const result = ui.respond(input);
        await selected.promise;
        return result;
      });
    }
    if (navigation === 'back to list') {
      await ui.click({ fanAction: 'back-list' });
    } else {
      await ui.click({ fanId: c.id });
      if (navigation === 'same profile again') {
        const current = ui.f.detail(ui.a.id);
        ui.f.run('save', { id: current.id, revision: current.revision, notes: '重新选择时读取的新资料' });
        await ui.click({ fanId: ui.a.id });
      }
    }
    const detail = ui.detail();
    saved.resolve();
    await ui.flush();
    assert.equal(ui.detail(), detail, 'the old save must not replace the current detail or reopen the list');
    assert.equal(ui.f.detail(ui.a.id).favorite, true, 'the original profile is still saved');
    assert.equal(ui.f.detail(c.id).favorite, false, 'the newly selected profile is not modified');
    assert.equal(ui.calls.filter((call) => call.action === 'save').length, 1);
    if (navigation === 'pending profile') {
      selected.resolve();
      await ui.flush();
      assert.match(ui.detail(), /当前观众C/);
    }
  });
}

test('pending details and archive saves cannot replace a newer scope or selection', async (t) => {
  const ui = await archiveUi(t);
  const detail = deferred();
  const old = ui.respond({ action: 'detail', payload: { id: ui.a.id } });
  ui.handlers.set('detail', async () => {
    await detail.promise;
    return old;
  });
  await ui.click({ fanId: ui.a.id });
  await ui.click({ fanAction: 'archived' });
  detail.resolve();
  await ui.flush();
  assert.doesNotMatch(ui.detail(), /当前观众A/);
  ui.handlers.delete('detail');
  await ui.click({ fanAction: 'back-profiles' });
  await ui.click({ fanId: ui.a.id });
  const save = deferred();
  ui.handlers.set('save', async (input) => {
    await save.promise;
    return ui.respond(input);
  });
  await ui.click({ fanAction: 'archive' });
  await ui.click({ fanAction: 'archived' });
  await ui.click({ fanId: ui.b.id });
  save.resolve();
  await ui.flush();
  assert.match(ui.detail(), /归档观众B/);
  assert.doesNotMatch(ui.detail(), /当前观众A/);
});

for (const navigation of ['back-list', 'archived']) {
  test(`membership resolution cannot reopen a detail after ${navigation}`, async (t) => {
    const ui = await archiveUi(t);
    ui.f.record(ui.a.id, 'membership', interval('2026-09-01', '2026-12-31'));
    ui.f.consume([{ id: 'late-resolution', kind: 'membership',
      membership: interval('2026-09-01', '2026-11-30', { evidenceVerified: true }) }]);
    const record = ui.f.detail(ui.a.id).records.find(item => item.data.decision === 'pending');
    await ui.click({ fanId: ui.a.id });
    const gate = deferred();
    let submissions = 0;
    ui.handlers.set('resolve-membership', async (input) => {
      submissions++;
      const result = ui.respond(input);
      await gate.promise;
      return result;
    });
    await ui.click({ fanAction: 'resolve-adopt', recordId: record.id });
    await ui.click({ fanAction: 'resolve-adopt', recordId: record.id });
    assert.equal(submissions, 1);
    await ui.click({ fanAction: navigation });
    const detail = ui.detail();
    gate.resolve();
    await ui.flush();
    assert.equal(ui.detail(), detail);
    assert.equal(ui.f.detail(ui.a.id).membership.pending.length, 0, 'the original resolution remains committed');
  });
}

test('archive invalidates a pending refresh of the same profile without cancelling another selection', async (t) => {
  for (const sameProfile of [true, false]) {
    const ui = await archiveUi(t);
    const c = ui.f.create({ alias: '当前观众C', identity: { ...IDENTITY, value: '900000003' } });
    await ui.click({ fanAction: 'refresh' });
    await ui.click({ fanId: ui.a.id });
    const save = deferred();
    const detail = deferred();
    ui.handlers.set('save', async (input) => {
      await save.promise;
      return ui.respond(input);
    });
    ui.handlers.set('detail', async (input) => {
      const result = ui.respond(input);
      await detail.promise;
      return result;
    });
    await ui.click({ fanAction: 'archive' });
    if (sameProfile) {
      ui.poll();
      await ui.flush();
    } else {
      await ui.click({ fanId: c.id });
    }
    save.resolve();
    await ui.flush();
    assert.doesNotMatch(ui.people(), /当前观众A/);
    detail.resolve();
    await ui.flush();
    if (!sameProfile) assert.match(ui.detail(), /当前观众C/);
    assert.doesNotMatch(ui.detail(), /当前观众A/);
  }
});

test('reminder navigation aligns scope once and cannot overwrite subsequent selection', async (t) => {
  const ui = await archiveUi(t);
  await ui.click({ fanAction: 'archived' });
  await ui.search('B');
  await ui.click({ fanFilter: 'favorite' });
  await ui.click({ fanPage: 'reminders' });
  const loading = deferred();
  ui.handlers.set('list', async (input) => {
    await loading.promise;
    return ui.respond(input);
  });
  ui.calls.length = 0;
  await ui.click({ fanAction: 'open-reminder', profileId: ui.a.id });
  assert.equal(ui.nodes.get('fanSearch').value, '');
  loading.resolve();
  await ui.flush();
  assert.equal(ui.listCalls().length, 1);
  assert.deepEqual(ui.listCalls()[0].payload, { query: '', filters: [], archived: false });
  assert.match(ui.detail(), /保留私人资料/);
  await ui.search('A');
  ui.calls.length = 0;
  await ui.click({ fanAction: 'open-reminder', profileId: ui.a.id });
  assert.equal(ui.listCalls().length, 0);
  assert.equal(ui.nodes.get('fanSearch').value, 'A');
  await ui.click({ fanAction: 'archived' });
  const stale = deferred();
  ui.handlers.set('list', async (input) => {
    const response = ui.respond(input);
    await stale.promise;
    return response;
  });
  await ui.click({ fanAction: 'open-reminder', profileId: ui.a.id });
  ui.handlers.delete('list');
  await ui.click({ fanAction: 'archived' });
  await ui.click({ fanId: ui.b.id });
  stale.resolve();
  await ui.flush();
  assert.match(ui.detail(), /归档观众B/);
});

test('context changes still invalidate selected details in archive scope', async (t) => {
  const ui = await archiveUi(t);
  await ui.click({ fanAction: 'archived' });
  await ui.click({ fanId: ui.b.id });
  ui.contextId = 'new-account-context';
  await ui.click({ fanAction: 'refresh' });
  assert.doesNotMatch(ui.detail(), /归档观众B/);
});

test('a polling account switch applies a filter submitted in the previous context', async t => {
  const ui = await archiveUi(t);
  await ui.search('当前', false);
  const oldContext = ui.contextId;
  ui.contextId = 'new-account-context';
  const releaseOpen = holdReply(ui, 'open');
  ui.poll();
  await ui.flush();
  const oldList = deferred();
  ui.handlers.set('list', async input => {
    if (input.contextId === ui.contextId) return ui.respond(input);
    await oldList.promise;
    return { ok: false, error: '账号已切换' };
  });
  await ui.click({ fanFilter: 'favorite' });
  releaseOpen();
  await ui.flush();
  oldList.resolve();
  ui.clock.tick(180);
  await ui.flush();
  assert.deepEqual(ui.listCalls().filter(call => call.action === 'list').map(call => [call.contextId, call.payload.filters]), [
    [oldContext, ['favorite']], [ui.contextId, ['favorite']],
  ]);
  assert.doesNotMatch(ui.people(), /当前观众A/);
  assert.equal(ui.nodes.get('fanPageError').hidden, true);
});

test('a new account clears the old list error and reuses an open with the same filter set', async t => {
  const ui = await archiveUi(t);
  await ui.click({ fanFilter: 'favorite' });
  await ui.click({ fanFilter: 'active' });
  await ui.search('当前', false);
  ui.contextId = 'new-account-context';
  const releaseOpen = holdReply(ui, 'open');
  ui.poll();
  await ui.flush();
  ui.handlers.set('list', input => input.contextId === ui.contextId ? ui.respond(input) : { ok: false, error: '账号已切换' });
  await ui.click({ fanFilter: 'favorite' });
  await ui.click({ fanFilter: 'favorite' });
  assert.equal(ui.nodes.get('fanPageError').hidden, false);
  releaseOpen();
  await ui.flush();
  ui.clock.tick(180);
  await ui.flush();
  assert.equal(ui.nodes.get('fanPageError').hidden, true);
  assert.equal(ui.listCalls().filter(call => call.action === 'list' && call.contextId === ui.contextId).length, 0);
});

test('polling keeps content while loading and leaves unchanged DOM intact', async (t) => {
  const ui = await archiveUi(t);
  await ui.click({ fanId: ui.a.id });
  const writes = new Map();
  for (const id of ['fanPeople', 'fanDetail', 'fanReminderSummary', 'fanRemindersPage']) {
    const node = ui.nodes.get(id);
    const property = Object.getOwnPropertyDescriptor(node, 'innerHTML');
    writes.set(id, 0);
    Object.defineProperty(node, 'innerHTML', {
      get: property.get,
      set(value) {
        writes.set(id, writes.get(id) + 1);
        property.set.call(this, value);
      },
    });
  }
  const before = ui.people();
  const loading = deferred();
  ui.handlers.set('open', async (input) => {
    await loading.promise;
    return ui.respond(input);
  });
  ui.poll();
  await ui.flush();
  assert.equal(ui.people(), before);
  assert.match(ui.detail(), /保留私人资料/);
  loading.resolve();
  await ui.flush();
  assert.ok([...writes.values()].every((count) => count === 0));
  ui.handlers.delete('open');
  const profile = ui.f.detail(ui.a.id);
  ui.f.run('save', { id: profile.id, revision: profile.revision, summary: '更新后的简介', notes: '更新后的备注' });
  ui.poll();
  await ui.flush();
  assert.match(ui.people(), /更新后的简介/);
  assert.match(ui.detail(), /更新后的备注/);
  const updated = ui.people();
  ui.handlers.set('open', async () => {
    throw new Error('后台刷新测试失败');
  });
  ui.poll();
  await ui.flush();
  assert.equal(ui.people(), updated);
  assert.match(ui.detail(), /更新后的备注/);
});

test('a delayed poll cannot interrupt a newer profile selection', async (t) => {
  const ui = await archiveUi(t);
  const c = ui.f.create({ alias: '当前观众C', identity: { ...IDENTITY, value: '900000003' } });
  await ui.click({ fanAction: 'refresh' });
  await ui.click({ fanId: ui.a.id });
  const loading = deferred();
  ui.handlers.set('open', async (input) => {
    const response = ui.respond(input);
    await loading.promise;
    return response;
  });
  ui.poll();
  await ui.flush();
  const selection = deferred();
  ui.handlers.set('detail', async (input) => {
    const response = ui.respond(input);
    await selection.promise;
    return response;
  });
  await ui.click({ fanId: c.id });
  loading.resolve();
  await ui.flush();
  selection.resolve();
  await ui.flush();
  assert.match(ui.detail(), /当前观众C/);
  assert.doesNotMatch(ui.detail(), /当前观众A/);
});

test('delete-all sends nothing when the destructive confirmation is cancelled and one confirmed request otherwise', async (t) => {
  const ui = await archiveUi(t);
  const created = [];
  const dialogs = () => created.filter((element) => element.classList.contains('lira-confirm-backdrop'));
  const createElement = ui.documentRef.createElement;
  ui.documentRef.createElement = (tagName) => {
    const element = createElement(tagName);
    const parts = new Map();
    element.dataset = {};
    element.querySelector = (selector) => {
      if (!parts.has(selector)) parts.set(selector, createElement('button'));
      return parts.get(selector);
    };
    element.querySelectorAll = () => [];
    created.push(element);
    return element;
  };
  const answer = async (selector) => {
    dialogs().at(-1).querySelector(selector).fire('click');
    ui.clock.tick(1000);
    await ui.flush();
  };
  const deleteCalls = () => ui.calls.filter((call) => call.action === 'delete-all');

  await ui.click({ fanAction: 'delete-all' });
  assert.equal(dialogs().length, 1);
  await answer('.lira-confirm-cancel');
  assert.deepEqual(deleteCalls(), []);
  assert.match(ui.people(), /当前观众A/);

  await ui.click({ fanAction: 'delete-all' });
  assert.equal(dialogs().length, 2);
  await answer('.lira-confirm-confirm');
  assert.deepEqual(
    deleteCalls().map((call) => call.payload),
    [{ confirm: true }],
  );
  assert.doesNotMatch(ui.people(), /当前观众A/);
  for (const archived of [false, true]) assert.deepEqual(ui.f.run('list', { archived }).profiles, []);
});
