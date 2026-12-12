'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { createClock } = require('../helpers/toast-dom');

const settle = () => new Promise(setImmediate);
const createdAt = '2026-12-12T04:00:00.000Z';
const task = (id, title) => ({ id, title, stage: 'before', done: false, createdAt });
const snapshot = (revision, tasks, notes = []) => ({ ok: true, data: { revision, tasks, notes, events: [] } });
const note = promotedTaskId => ({ id: 'memo', body: '约歌', type: 'promise', promotedTaskId, pinned: false, createdAt });
const promotion = id => ({ ...task(id, note('').body), stage: 'live' });

async function start(t, stored, { read, update, getAccount = async () => ({ owner: 'a', accountName: '甲' }) }) {
  const clock = createClock();
  const { createPlannerSync } = await loadModuleExports(
    path.join(__dirname, '../../public/js/admin/streamer-planner-sync.js'), clock,
  );
  let notify;
  const writes = [];
  const view = { clock, writes, notify: (revision = null, owner = 'a') => notify({ owner, revision }) };
  const sync = createPlannerSync({
    getStorage: () => ({ getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) }),
    bridge: {
      onChange(listener) { notify = listener; return () => { notify = null; }; },
      getAccount, read,
      update(owner, body) {
        writes.push({ owner, ...body });
        return update?.(body) ?? { ok: false, error: 'OFFLINE' };
      },
    },
    onStatus() {},
    onPlanner(planner) { view.planner = planner; },
  });
  view.sync = sync;
  view.edit = (tasks, notes = view.planner.notes) => {
    const planner = { ...view.planner, tasks, notes };
    if (sync.write(planner)) view.planner = planner;
  };
  t.after(sync.dispose);
  sync.start();
  await settle();
  return view;
}

test('restart reconciles offline updates and deletions with a disjoint website change, respecting retryAfterMs', async t => {
  const stored = new Map();
  const old = task('old', '原待办');
  const done = { ...old, done: true };
  const removed = task('remove', '待删除');
  const web = task('web', '新增');
  const first = await start(t, stored, { read: () => snapshot(4, [old, removed]) });
  first.edit([done]);
  await settle();
  first.sync.dispose();
  const reads = [];
  const next = await start(t, stored, {
    read(_owner, since) {
      reads.push(since);
      return reads.length === 1 ? { ok: false, error: 'UNAVAILABLE', retryAfterMs: 7500 } : snapshot(5, [old, removed, web]);
    },
    update: () => snapshot(6, [done, web]),
  });
  assert.equal(next.planner.tasks[0].done, true);
  assert.equal(next.planner.tasks.length, 1);
  next.notify();
  next.clock.tick(7499);
  assert.equal(reads.length, 1);
  next.clock.tick(1);
  await settle();
  assert.equal(reads[1], 4);
  assert.equal(next.writes.length, 1);
  const [request] = next.writes;
  assert.equal(request.baseRevision, 5);
  assert.equal(request.changes.length, 2);
  assert.equal(request.changes.find(change => change.id === old.id).value.done, true);
  assert.equal(request.changes.find(change => change.id === removed.id).value, null);
  assert.equal(next.planner.tasks.find(item => item.id === web.id).title, web.title);
});

test('409 rereads without clobbering the same item, sends unrelated edits and preserves the choice across restart', async t => {
  const stored = new Map();
  const original = task('shared', '原待办');
  const remote = task('shared', '网页修改');
  const extra = task('extra', '本机新增');
  let reads = 0;
  const session = await start(t, stored, {
    read: () => ++reads === 1 ? snapshot(2, [original]) : snapshot(3, [remote]),
    update: ({ baseRevision }) => baseRevision === 2 ? { ok: false, error: 'PLANNER_CONFLICT' } : snapshot(4, [remote, extra]),
  });
  session.edit([extra]);
  await settle();
  assert.equal(reads, 2);
  assert.equal(session.writes.length, 2);
  assert.equal(session.writes[1].changes.length, 1);
  assert.equal(session.writes[1].changes[0].id, extra.id);
  session.sync.dispose();
  const restored = await start(t, stored, {
    read: () => ({ ok: true, data: { revision: 4, unchanged: true } }),
    update: () => snapshot(5, [extra]),
  });
  const { conflict } = restored.sync.getStatus();
  assert.equal(conflict.local, undefined);
  assert.equal(conflict.remote.title, remote.title);
  assert.equal(restored.writes.length, 0);
  restored.sync.resolve(false);
  await settle();
  assert.equal(restored.writes.length, 1);
  assert.equal(restored.writes[0].changes[0].value, null);
  assert.equal(restored.writes[0].baseRevision, 4);
});

test('a lost reply does not erase an undo made in flight or echo the accepted edit after restart', async t => {
  const stored = new Map();
  const before = task('task', '最初');
  const sent = task('task', '第一次修改');
  const extra = task('other', '同时新增');
  const first = await start(t, stored, { read: () => snapshot(0, [before]), update: () => new Promise(() => {}) });
  first.edit([sent, extra]);
  first.edit([before, extra]);
  first.sync.dispose();
  const next = await start(t, stored, {
    read: () => snapshot(1, [sent, extra]),
    update: () => snapshot(2, [before, extra]),
  });
  assert.equal(next.writes.length, 1);
  assert.equal(next.writes[0].changes.length, 1);
  assert.equal(next.writes[0].changes[0].value.title, before.title);
  assert.equal(next.sync.getStatus().conflict, undefined);
});

test('a lost create reply followed by a website deletion cannot resurrect the item on restart', async t => {
  const stored = new Map();
  const first = await start(t, stored, { read: () => snapshot(0, []) });
  const event = { id: 'event', title: '晚场', date: '2099-01-01', time: '', reminderTime: '', type: 'live', detail: '', createdAt };
  first.sync.write({ ...first.planner, events: [event] });
  await settle();
  assert.equal(first.writes[0].baseRevision, 0);
  first.sync.dispose();

  // Revision 1 accepted the event; revision 2 deleted it. The GET has no tombstones.
  const next = await start(t, stored, { read: () => snapshot(2, []) });
  assert.equal(next.writes.length, 0);
  assert.equal(next.sync.getStatus().conflict.local.id, event.id);
  assert.equal(next.sync.getStatus().conflict.remote, undefined);
  next.sync.resolve(true);
  assert.equal(next.planner.events.length, 0);
});

test('a 409 with no visible difference stops at a conflict instead of retrying against the newer revision', async t => {
  let revision = 0;
  const session = await start(t, new Map(), {
    read: () => snapshot(revision, []),
    update: () => ({ ok: false, error: 'PLANNER_CONFLICT' }),
  });
  revision = 2;
  session.edit([task('hidden', '本机修改')]);
  await settle();
  session.clock.tick(60000);
  session.notify();
  await settle();
  assert.equal(session.writes.length, 1);
  assert.equal(session.sync.getStatus().conflict.local.id, 'hidden');
});

test('concurrent promotions reuse the website task without uploading the local duplicate', async t => {
  const stored = new Map();
  const first = await start(t, stored, { read: () => snapshot(1, [], [note('')]) });
  first.edit([promotion('desktop')], [note('desktop')]);
  await settle();
  first.sync.dispose();
  const web = { ...promotion('web'), done: true, createdAt: '2026-12-12T05:00:00.000Z' };
  const next = await start(t, stored, { read: () => snapshot(2, [web], [note(web.id)]) });
  assert.equal(next.writes.length, 0);
  assert.equal(next.sync.getStatus().conflict, undefined);
  assert.equal(next.planner.tasks.length, 1);
  assert.equal(next.planner.tasks[0].done, true);
  assert.equal(next.planner.notes[0].promotedTaskId, web.id);
});

test('different edits to concurrent promotions require choosing a task version and never create a second task', async t => {
  const desktop = { ...promotion('desktop'), title: '本机改名' };
  const web = { ...promotion('web'), title: '网页改名', createdAt: '2026-12-12T06:00:00.000Z' };
  const extra = task('extra', '独立待办');
  let revision = 1;
  const session = await start(t, new Map(), {
    read: () => revision === 1 ? snapshot(1, [], [note('')]) : snapshot(2, [web], [note(web.id)]),
    update({ baseRevision, changes }) {
      if (baseRevision === 1) return { ok: false, error: 'PLANNER_CONFLICT' };
      if (baseRevision === 2) return snapshot(3, [web, extra], [note(web.id)]);
      return snapshot(4, [changes[0].value, extra], [note(web.id)]);
    },
  });
  revision++;
  session.edit([desktop, extra], [note(desktop.id)]);
  await settle();
  assert.equal(session.writes.length, 2);
  assert.deepEqual(Array.from(session.writes[1].changes, change => change.id), [extra.id]);
  const { conflict } = session.sync.getStatus();
  assert.equal(conflict.local.title, desktop.title);
  assert.equal(conflict.remote.title, web.title);
  session.sync.resolve(false);
  await settle();
  assert.equal(session.writes.length, 3);
  const { changes } = session.writes[2];
  assert.equal(changes.length, 1);
  assert.equal(changes[0].id, web.id);
  assert.equal(changes[0].value.title, desktop.title);
  assert.equal(changes[0].value.createdAt, web.createdAt);
  assert.equal(session.planner.notes[0].promotedTaskId, web.id);
});

test('a promotion straddling the batch limit commits its new task and note together', async t => {
  const tasks = Array.from({ length: 99 }, (_, index) => task(`new-${index}`, '独立待办'));
  const session = await start(t, new Map(), {
    read: () => snapshot(1, [], [note('')]),
    update: ({ baseRevision }) => baseRevision === 1 ? snapshot(2, tasks, [note('')]) : { ok: false, error: 'OFFLINE' },
  });
  session.edit([...tasks, promotion('linked')], [note('linked')]);
  await settle();
  assert.equal(session.writes[0].changes.length, 99);
  assert.deepEqual(Array.from(session.writes[1].changes, change => change.id).sort(), ['linked', 'memo']);
});

test('successful reads between failed PUTs preserve bounded exponential backoff until a write succeeds', async t => {
  let available = false;
  const pending = task('retry', '待同步');
  const session = await start(t, new Map(), {
    read: (_owner, since) => since === null ? snapshot(0, []) : { ok: true, data: { revision: since, unchanged: true } },
    update: () => available ? snapshot(1, [pending]) : { ok: false, error: 'SERVER_ERROR' },
  });
  session.edit([pending]);
  await settle();
  async function expectRetryAfter(ms) {
    const count = session.writes.length;
    session.clock.tick(ms - 1);
    await settle();
    assert.equal(session.writes.length, count, `retried before ${ms}ms`);
    session.clock.tick(1);
    await settle();
    assert.equal(session.writes.length, count + 1);
  }
  for (const ms of [2000, 4000, 8000, 16000, 32000, 60000]) await expectRetryAfter(ms);
  available = true;
  await expectRetryAfter(60000);
  available = false;
  session.edit([]);
  await settle();
  await expectRetryAfter(2000);
});

test('legacy import batches at 100, keeps progress and stops retrying permanent errors until an edit', async t => {
  const legacy = Array.from({ length: 101 }, (_, index) => ({ title: `旧记录 ${index}`, progress: 100 }));
  const stored = new Map([['admin.streamerPlanner.v1', JSON.stringify(legacy)]]);
  let accepted = [];
  const session = await start(t, stored, {
    read: (_owner, since) => since === null ? snapshot(0, []) : { ok: true, data: { revision: since, unchanged: true } },
    update({ baseRevision, changes }) {
      if (baseRevision) return { ok: false, error: 'PLANNER_LIMIT' };
      accepted = changes.map(change => change.value);
      return snapshot(1, accepted);
    },
  });
  assert.equal(session.writes.length, 0);
  await session.sync.importLocal();
  await settle();
  assert.equal(accepted.length, 100);
  assert.ok(accepted.every(item => item.done));
  assert.equal(session.writes[1].changes.length, 1);
  assert.equal(session.planner.tasks.length, 101);
  session.notify();
  session.clock.tick(60000);
  await settle();
  assert.equal(session.writes.length, 2);
  assert.equal(session.sync.getStatus().cloudState, 'PLANNER_LIMIT');
  session.edit(accepted);
  assert.equal(session.sync.getStatus().cloudState, 'synced');
});

test('a correction made in flight is not stalled by rejection of the preceding batch', async t => {
  const response = Promise.withResolvers();
  const corrected = task('same', '改好');
  const session = await start(t, new Map(), {
    read: () => snapshot(1, []),
    update: ({ changes }) => changes[0].value.title === corrected.title ? snapshot(2, [corrected]) : response.promise,
  });
  session.edit([task('same', '修改前')]);
  session.edit([corrected]);
  response.resolve({ ok: false, error: 'INVALID_PLANNER' });
  await settle();
  assert.equal(session.writes.length, 2);
  assert.equal(session.writes[1].changes[0].value.title, corrected.title);
  assert.equal(session.sync.getStatus().cloudState, 'synced');
});

test('owner changes discard late reads and acknowledgements, including when ids match', async t => {
  let owner = 'a';
  const reading = Promise.withResolvers();
  const updating = Promise.withResolvers();
  const session = await start(t, new Map(), {
    getAccount: async () => ({ owner, accountName: '同名' }),
    read: id => id === 'a' ? reading.promise : snapshot(1, [task('same', id)]),
    update: () => updating.promise,
  });
  owner = 'b';
  session.notify(null, owner);
  await settle();
  reading.resolve(snapshot(3, [task('same', 'a')]));
  await settle();
  assert.equal(session.planner.tasks[0].title, 'b');
  session.edit([task('same', '仅乙')]);
  owner = 'c';
  session.notify(null, owner);
  await settle();
  updating.resolve(snapshot(2, [task('same', '仅乙')]));
  await settle();
  assert.equal(session.planner.tasks[0].title, 'c');
  assert.equal(session.writes.length, 1);
  assert.equal(session.writes[0].owner, 'b');
});

test('a failed second import write keeps the source reserved for retry by its confirmed owner', async t => {
  const legacyKey = 'admin.streamerPlanner.v1';
  const old = JSON.stringify([{ title: '个人待办' }]);
  const stored = new Map([[legacyKey, old]]);
  const read = () => snapshot(1, []);
  const first = await start(t, stored, { read });
  const set = stored.set.bind(stored);
  const write = t.mock.method(stored, 'set', (key, value) => {
    if (value.includes('个人待办')) throw new Error('quota');
    set(key, value);
  });
  await first.sync.importLocal();
  assert.equal(first.sync.getStatus().saveFailed, true);
  assert.equal(first.writes.length, 0);
  first.sync.dispose();
  write.mock.restore();
  const other = await start(t, stored, { read, getAccount: async () => ({ owner: 'b', accountName: '乙' }) });
  assert.equal(other.sync.getStatus().canImport, false);
  const restored = await start(t, stored, { read });
  await restored.sync.importLocal();
  assert.equal(restored.planner.tasks[0].title, '个人待办');
  assert.equal(stored.get(legacyKey), old);
});

test('loss of authorization clears the visible account before another bridge notification', async t => {
  const session = await start(t, new Map(), {
    read: () => snapshot(1, [task('private', '原记录')]),
    update: () => ({ ok: false, error: 'PLANNER_OWNER_CHANGED' }),
  });
  session.edit([task('private', '本机修改')]);
  await settle();
  assert.equal(session.sync.getStatus().locked, true);
  assert.equal(session.planner.tasks.length, 0);
});
