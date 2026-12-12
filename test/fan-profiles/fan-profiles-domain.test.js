'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fanFixture, interval, SCOPE, IDENTITY, NOW } = require('../helpers/fan-profile-fixture');

test('saving validates the final name after unbinding or replacing a platform identity', t => {
  const f = fanFixture(t);
  const p = f.create();
  f.consume([{ name: '平台名字' }]);
  const named = f.run('save', { id: p.id, revision: f.detail(p.id).revision, alias: '' });
  for (const identity of [null, { ...IDENTITY, value: '900000002' }]) {
    assert.throws(() => f.run('save', { id: p.id, revision: named.revision, alias: '', identity }));
    assert.equal(f.detail(p.id).platformName, '平台名字');
  }
  const draft = f.run('save', { id: p.id, revision: named.revision, identity: null, alias: '手动称呼' });
  assert.equal(draft.platformName, '');
  assert.throws(() => f.run('save', { id: p.id, revision: draft.revision, alias: '' }));
  assert.equal(f.run('save', { id: p.id, revision: draft.revision, favorite: true }).alias, '手动称呼');
});

test('short reminder windows match the full prediction while avoiding distant membership summaries', (t) => {
  const { buildReminders } = require('../../src/fans/reminders');
  const { prepareMembership } = require('../../src/fans/membership');
  const f = fanFixture(t);
  const p = f.create({ birthday: { monthDay: '09-20' } });
  f.record(p.id, 'membership', interval('2026-08-21', '2027-09-30'));
  const records = f.store.records.list(SCOPE, p.id);
  const full = buildReminders(p, records, [], Date.parse(NOW));
  assert.ok(full.some(item => item.group === 'later'));
  const summarize = prepareMembership(records);
  let summaries = 0;
  const counted = Object.assign(at => { summaries++; return summarize(at); }, summarize);
  counted.milestoneAt = (date, at) => { summaries++; return summarize.milestoneAt(date, at); };
  const short = buildReminders(p, records, [], Date.parse(NOW), {}, {
    daysAhead: 7, summarize: counted,
  });
  assert.deepEqual(short, full.filter(item => item.group !== 'later'));
  assert.equal(summaries, 3, 'one current membership plus the candidate and its preceding covered day');
  assert.deepEqual(f.run('reminders'), short);
  assert.deepEqual(f.run('list').profiles[0].nextReminder, short.find(item => ['today', 'week'].includes(item.group)));
  assert.ok(f.run('calendar').every(item => item.date <= '2026-09-21'));
  const future = full.find(item => item.metric === 'total' && item.threshold === 100);
  const states = [{ ...future, status: 'handled' }];
  assert.deepEqual(
    buildReminders(p, records, states, Date.parse(NOW), {}, { daysAhead: 7 }),
    buildReminders(p, records, states, Date.parse(NOW)).filter(item => item.group !== 'later'),
    'handled future milestones retain their re-resolved history',
  );
});

test('resolved reminder history checks each key without rescanning the growing output', () => {
  const { buildReminders } = require('../../src/fans/reminders');
  let keyReads = 0;
  const states = Array.from({ length: 1000 }, (_, index) => ({
    get key() { keyReads++; return `anniversary:old-${index}`; },
    date: '2020-01-01', status: index % 2 ? 'ignored' : 'handled',
  }));
  const reminders = buildReminders({ id: 'profile', alias: '观众' }, [], states, Date.parse(NOW));
  assert.equal(reminders.length, states.length);
  assert.ok(reminders.every(item => item.group === 'history' && !item.actionable));
  assert.ok(keyReads < states.length * 10, `history key reads grew to ${keyReads}`);
});

test('former names retain distinct history, support edits and survive restart and restore', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  const observe = (name, day) => f.consume([{ name, observedAt: `2026-09-${day}T04:00:00Z` }]);
  for (const [index, name] of ['a', 'b', 'c', 'd', 'e', 'e'].entries()) observe(name, 10 + index);
  assert.deepEqual(f.detail(p.id).formerNames, ['d', 'c', 'b', 'a']);
  observe('c', 16);
  assert.deepEqual(f.detail(p.id).formerNames, ['e', 'd', 'b', 'a']);
  observe('stale', 11);
  assert.equal(f.detail(p.id).platformName, 'c');
  const before = f.detail(p.id);
  const saved = f.run('save', { id: p.id, revision: before.revision, formerNames: ['手动昵称', 'c', '手动昵称'] });
  assert.deepEqual(saved.formerNames, ['手动昵称']);
  assert.equal(f.run('list', { query: '手动昵称' }).profiles[0].id, p.id);
  observe('f', 17);
  assert.deepEqual(f.detail(p.id).formerNames, ['c', '手动昵称']);
  assert.equal(f.detail(p.id).alias, '小海');
  f.restart();
  assert.deepEqual(f.detail(p.id).formerNames, ['c', '手动昵称']);
  const backup = f.run('backup');
  const current = f.detail(p.id);
  f.run('save', { id: p.id, revision: current.revision, formerNames: [] });
  assert.deepEqual(f.detail(p.id).formerNames, []);
  const preview = f.run('preview-restore', { backup });
  f.run('restore', { backup, ...preview, conflicts: 'replace' });
  assert.deepEqual(f.detail(p.id).formerNames, ['c', '手动昵称']);
  const revision = f.detail(p.id).revision;
  for (const formerNames of [[123], ['x'.repeat(201)], 'wrong']) {
    assert.throws(() => f.run('save', { id: p.id, revision, formerNames }), { statusCode: 400 });
  }
  assert.equal(f.detail(p.id).revision, revision);
});

test('old backups with long name history retain all distinct former names', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  const backup = f.run('backup');
  backup.profiles[0].platformName = 'e';
  backup.profiles[0].nameHistory = ['a', 'b', 'c', 'b', 'd', 'e'].map((name) => ({ name, observedAt: NOW }));
  const preview = f.run('preview-restore', { backup });
  f.run('restore', { backup, ...preview, conflicts: 'replace' });
  assert.deepEqual(f.detail(p.id).formerNames, ['d', 'b', 'c', 'a']);
  assert.equal(f.detail(p.id).nameHistory.length, 6);
});

test('former-name summary follows room entries independently of later profiles and preserves a manual choice', (t) => {
  const f = fanFixture(t);
  const p = f.create({ formerNames: ['接口中的旧名'] });
  assert.equal(p.formerName, '');
  f.consume([{ name: '进房时的名字', source: 'INTERACT_WORD_V2' }]);
  f.consume([{ name: '后来弹幕的名字', source: 'DANMU_MSG', observedAt: '2026-09-20T04:00:00Z' }]);
  assert.equal(f.detail(p.id).formerName, '进房时的名字');
  f.consume([{ name: '迟到的新进房名', source: 'INTERACT_WORD', observedAt: '2026-09-19T04:00:00Z' }]);
  assert.equal(f.detail(p.id).platformName, '后来弹幕的名字');
  assert.equal(f.detail(p.id).formerName, '迟到的新进房名');
  let current = f.detail(p.id);
  f.run('save', { id: p.id, revision: current.revision, preferredFormerName: '手动选中的名字' });
  f.consume([{ name: '再次进房的名字', source: 'ENTRY_EFFECT', observedAt: '2026-09-21T04:00:00Z' }]);
  f.restart();
  assert.equal(f.detail(p.id).formerName, '手动选中的名字');
  const backup = f.run('backup');
  backup.profiles[0].lastEntry.observedAt = '2026-09-21T12:00:00+08:00';
  current = f.detail(p.id);
  f.run('save', { id: p.id, revision: current.revision, preferredFormerName: '' });
  assert.equal(f.detail(p.id).formerName, '再次进房的名字');
  f.run('restore', { backup, ...f.run('preview-restore', { backup }), conflicts: 'replace' });
  assert.equal(f.detail(p.id).formerName, '手动选中的名字');
  assert.equal(f.detail(p.id).lastEntry.observedAt, '2026-09-21T04:00:00.000Z');
});

test('supplement merges many names without replacing local choices or resurrecting manually removed names', (t) => {
  const f = fanFixture(t);
  const p = f.create({ formerNames: ['本机旧名'], preferredFormerName: '我的选择' });
  f.consume([{ name: '现在的名字' }]);
  const names = Array.from({ length: 40 }, (_, index) => `旧名${index}`);
  const supplement = (values = names, identity = IDENTITY) => f.service.supplementFormerNames(SCOPE, { id: p.id, identity, names: values });
  const first = supplement([...names, names[0], '现在的名字']);
  assert.equal(first.added, 40);
  assert.equal(first.profile.formerNames.length, 41);
  assert.equal(first.profile.formerName, '我的选择');
  assert.equal(supplement().added, 0);
  const current = f.detail(p.id);
  f.run('save', { id: p.id, revision: current.revision, formerNames: current.formerNames.filter(name => name !== names[0]) });
  assert.equal(supplement().added, 0);
  f.restart();
  assert.ok(!f.detail(p.id).formerNames.includes(names[0]));
  assert.throws(() => supplement(['不应写入'], { ...IDENTITY, value: '900000002' }));
  assert.ok(!f.detail(p.id).formerNames.includes('不应写入'));
});

test('a new baseline does not invent dates for smaller historical milestones', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  f.record(p.id, 'membership', interval('2026-09-01', '2026-09-30'));
  f.record(p.id, 'membership', { type: 'baseline', asOf: '2026-09-18', totalDays: 120, continuousDays: 95 });
  const reminders = f.detail(p.id).reminders.filter((r) => r.metric);
  assert.equal(
    reminders.some((r) => r.date === '2026-09-18'),
    false,
  );
  assert.ok(reminders.some((r) => r.metric === 'continuous' && r.threshold === 100 && r.date === '2026-09-23'));
});

test('A01-A03: complete newer names preserve private fields and reject stale or truncated observations', (t) => {
  const f = fanFixture(t);
  const p = f.create({ notes: '只在本地保存', tags: ['吉他'], birthday: { monthDay: '09-19' } });
  const oldAvatar = 'https://i0.hdslb.com/bfs/face/old.jpg';
  const avatar = 'https://i0.hdslb.com/bfs/garb/current.png';
  f.consume([{ name: '旧昵称', avatar: oldAvatar, observedAt: '2026-09-17T04:00:00Z' }]);
  f.consume([{ name: '新昵称', avatar }]);
  f.consume([{ name: '迟到旧昵称', avatar: oldAvatar, observedAt: '2026-09-16T04:00:00Z' }]);
  for (const name of ['观众', '用户', '新…', '新***', '新...']) {
    f.service.observeIdentity(SCOPE, {
      identity: IDENTITY,
      name,
      nameComplete: false,
      observedAt: '2026-09-19T04:00:00Z',
    });
  }
  const actual = f.detail(p.id);
  assert.equal(actual.platformName, '新昵称');
  assert.equal(actual.avatar, avatar);
  assert.equal(actual.alias, '小海');
  assert.equal(actual.notes, '只在本地保存');
  assert.deepEqual(actual.tags, ['吉他']);
  assert.equal(actual.birthday.monthDay, '09-19');
  assert.deepEqual(
    actual.nameHistory.map((item) => item.name),
    ['旧昵称'],
  );
  assert.equal(actual.records.length, 0, 'identity observations do not flood interaction history');
});

test('A02/A03/A15: identical nicknames and UID-shaped open IDs never merge or bind drafts', (t) => {
  const f = fanFixture(t);
  const uid = f.create();
  const openId = f.create({ identity: { ...IDENTITY, type: 'open_id' } });
  const second = f.create({ identity: { ...IDENTITY, value: '900000002' } });
  const draft = f.create({ identity: null });
  for (const identity of [IDENTITY, { ...IDENTITY, type: 'open_id' }, { ...IDENTITY, value: '900000002' }]) {
    f.consume([{ identity, name: '同一个昵称' }]);
  }
  assert.equal(new Set([uid.id, openId.id, second.id, draft.id]).size, 4);
  assert.equal(f.detail(draft.id).identity, null);
  assert.equal(f.detail(draft.id).platformName, '');
  assert.equal(f.run('find', { identity: IDENTITY }).id, uid.id);
  assert.equal(f.run('find', { identity: { ...IDENTITY, type: 'open_id' } }).id, openId.id);
  assert.equal(f.run('list', { query: '同一个昵称' }).profiles.length, 3);
  assert.throws(
    () => f.run('save', { id: draft.id, revision: draft.revision, identity: IDENTITY }),
    { statusCode: 400, existingId: uid.id },
  );
});

test('A14: profile CRUD and remote facts remain isolated by server and streamer', (t) => {
  const f = fanFixture(t);
  const secondScope = JSON.stringify(['https://lira.example', 'streamer-b']);
  const otherServer = JSON.stringify(['https://other.example', 'streamer-a']);
  const a = f.create({ notes: '甲的备注' });
  const b = f.create({ notes: '乙的备注' }, secondScope);
  const c = f.create({ notes: '另一个服务器' }, otherServer);
  assert.equal(f.run('find', { identity: IDENTITY }, secondScope).id, b.id);
  assert.equal(f.run('find', { identity: IDENTITY }, otherServer).id, c.id);
  assert.throws(() => f.detail(a.id, secondScope), /不属于当前账号/);
  assert.throws(() => f.run('save', { id: a.id, revision: a.revision, notes: '越界' }, secondScope), /不属于当前账号/);
  assert.throws(
    () => f.consume([{ name: '迟到的甲账号事件' }], { streamerId: 'streamer-a' }, secondScope),
    /账号不匹配/,
  );
  assert.equal(f.detail(b.id, secondScope).notes, '乙的备注');
  assert.equal(f.detail(b.id, secondScope).platformName, '');
});

test('remote fact page and cursor roll back atomically on invalid evidence and survive replay', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  assert.throws(
    () =>
      f.consume([{ name: '不得提前保存' }, { kind: 'membership', membership: interval('2026-09-01', '2026-09-30') }]),
    /缺少已核实证据/,
  );
  assert.equal(f.detail(p.id).platformName, '');
  assert.equal(f.detail(p.id).records.length, 0);
  assert.equal(f.run('settings').cursor, 0);
  const membership = { type: 'observation', level: 3, observedAt: NOW };
  f.consume([{ id: 'same-membership', kind: 'membership', membership }]);
  f.consume([{ id: 'same-membership', kind: 'membership', membership }]);
  assert.equal(f.detail(p.id).records.length, 1);
  assert.equal(f.run('settings').cursor, 2);
  f.restart();
  assert.equal(f.run('settings').cursor, 2);
  assert.equal(f.detail(p.id).records.length, 1);
});

test('A09: an old guard observation neither proves active status nor an expiry date', (t) => {
  const f = fanFixture(t);
  f.consume([
    {
      kind: 'membership',
      observedAt: '2026-06-18T04:00:00Z',
      membership: { type: 'observation', level: 3, observedAt: '2026-06-18T04:00:00Z' },
    },
  ]);
  const p = f.run('find', { identity: IDENTITY });
  assert.equal(p.membership.status, 'unknown');
  assert.equal(p.membership.observedAt, '2026-06-18T04:00:00.000Z');
  assert.equal(p.membership.expiry, null);
  assert.equal(p.membership.totalDays, null);
  assert.equal(f.run('list', { filters: ['active'] }).profiles.length, 0);
  assert.equal(f.run('list', { filters: ['unknown'] }).profiles.length, 1);
  assert.equal(p.reminders.length, 0);
});

test('past membership requires positive evidence that has already taken effect', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  const past = () => f.run('list', { filters: ['past'] }).profiles.map(profile => profile.id);
  f.record(p.id, 'membership', { type: 'observation', status: 'inactive', level: 3, observedAt: NOW });
  assert.equal(f.detail(p.id).membership.observedLevel, null);
  f.record(p.id, 'membership', { type: 'baseline', totalDays: 0, asOf: '2026-09-17' });
  f.record(p.id, 'membership', interval('2026-09-19', '2026-09-30'));
  assert.deepEqual(past(), []);
  f.record(p.id, 'membership', { type: 'observation', level: 2, observedAt: '2026-09-16T04:00:00Z' });
  assert.deepEqual(past(), [p.id]);
});

test('a later zero baseline preserves past membership only while the positive baseline is adopted', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  const baseline = (continuousDays, asOf) => f.record(p.id, 'membership', { type: 'baseline', continuousDays, asOf });
  baseline(12, '2026-09-03');
  baseline(0, '2026-09-17');
  const past = () => f.run('list', { filters: ['past'] }).profiles;
  assert.equal(past()[0]?.membership.continuousDays, 0);
  baseline(0, '2026-09-03');
  assert.equal(past().length, 0);
});

test('moving an adopted baseline to an occupied date supersedes that date even for zero days', t => {
  const f = fanFixture(t);
  f.setNow('2026-11-30T04:00:00Z');
  const p = f.create();
  const original = f.record(p.id, 'membership', { type: 'baseline', asOf: '2026-11-30', totalDays: 10 });
  f.setNow('2026-12-01T04:00:00Z');
  const other = f.record(p.id, 'membership', { type: 'baseline', asOf: '2026-12-01', totalDays: 12 });
  f.record(p.id, 'membership', { ...original.data, asOf: '2026-12-01', totalDays: 0 },
    { id: original.id, revision: original.revision });
  const updated = f.detail(p.id);
  assert.equal(updated.records.find(record => record.id === other.id).data.decision, 'superseded');
  assert.equal(updated.records.find(record => record.id === original.id).data.decision, 'adopted');
  assert.equal(updated.membership.totalDays, 0);
  assert.equal(updated.membership.hasHistory, false);
});

test('editing the reason for a superseded total cannot put the fan back in the past-members list', t => {
  const f = fanFixture(t);
  const p = f.create();
  const baseline = { type: 'baseline', asOf: '2026-09-18' };
  const positive = f.record(p.id, 'membership', { ...baseline, totalDays: 12 });
  f.record(p.id, 'membership', { ...baseline, totalDays: 0 });
  const old = f.detail(p.id).records.find(record => record.id === positive.id);
  const revision = f.record(p.id, 'membership', { ...old.data, reason: '只改说明' }, { id: old.id, revision: old.revision });
  assert.equal(revision.data.reason, '只改说明');
  assert.equal(revision.data.decision, 'superseded');
  assert.equal(f.detail(p.id).membership.totalDays, 0);
  assert.equal(f.run('list', { filters: ['past'] }).profiles.length, 0);
});

test('a cumulative baseline must cover the union of elapsed Shanghai days, in either entry order', t => {
  const f = fanFixture(t);
  const p = f.create();
  const add = (id, data) => f.record(id, 'membership', data);
  const first = interval('2026-08-01', '2026-08-10');
  const second = interval('2026-09-01', '2026-09-10');
  const baseline = { type: 'baseline', asOf: '2026-09-18', totalDays: 12 };
  const ids = [add(p.id, first).id, add(p.id, second).id];
  const future = add(p.id, interval('2026-10-01', '2026-10-10'));
  const pending = add(p.id, baseline);
  assert.equal(pending.data.decision, 'pending');
  assert.deepEqual(new Set(pending.data.conflicts), new Set(ids));
  assert.equal(f.detail(p.id).membership.totalDays, 20);
  f.run('resolve-membership', { profileId: p.id, id: pending.id, choice: 'keep' });
  add(p.id, interval('2026-09-05', '2026-09-09'));
  assert.equal(add(p.id, { ...baseline, totalDays: 20 }).data.decision, 'adopted');
  assert.equal(f.detail(p.id).records.find(record => record.id === future.id).data.decision, 'adopted');
  const draft = f.create({ identity: null });
  const base = add(draft.id, baseline);
  add(draft.id, first);
  assert.deepEqual(add(draft.id, second).data.conflicts, [base.id]);
});

test('adopting a day-count correction preserves compatible evidence for level and expiry', t => {
  const f = fanFixture(t);
  for (const spans of [
    [interval('2026-09-01', '2026-09-10')],
    [interval('2026-09-01', '2026-09-05'), interval('2026-09-06', '2026-09-10')],
    [interval('2026-09-01', '2026-09-22'), interval('2026-09-03', '2026-09-25')],
  ]) {
    for (const metric of ['totalDays', 'continuousDays']) {
      const p = f.create({ identity: null });
      const record = data => f.record(p.id, 'membership', data);
      const conflictingIds = spans.map(span => record(span).id);
      const ongoing = record(interval('2026-09-10', '2026-09-30', { level: 2 }));
      const correction = record({ type: 'baseline', asOf: '2026-09-10', [metric]: 5 });
      assert.deepEqual(new Set(correction.data.conflicts), new Set(conflictingIds), metric);
      const { membership } = f.run('resolve-membership', { profileId: p.id, id: correction.id, choice: 'adopt' });
      assert.equal(membership.level, 2);
      assert.equal(membership.expiry?.date, '2026-09-30');
      assert.equal(membership.expiry?.recordId, ongoing.id);
      assert.equal(membership[metric], 13);
    }
  }
});

test('a total correction keeps ongoing intervals that fit together and their compatible history', t => {
  const f = fanFixture(t);
  f.setNow('2026-11-12T04:00:00Z');
  const p = f.create();
  const add = data => f.record(p.id, 'membership', data);
  const long = add(interval('2026-10-01', '2026-10-06'));
  const history = add(interval('2026-11-01', '2026-11-04'));
  const extraDay = add(interval('2026-11-05', '2026-11-05'));
  const ongoing = interval('2026-11-07', '2026-11-20');
  add(ongoing);
  const renewal = add(interval('2026-11-10', '2026-11-30', { level: 2 }));
  const count = { type: 'baseline', asOf: '2026-11-10', totalDays: 5 };
  const correction = add(count);
  assert.deepEqual(new Set(correction.data.conflicts), new Set([long.id, history.id]));
  const { membership, records } = f.run('resolve-membership', { profileId: p.id, id: correction.id, choice: 'adopt' });
  assert.equal(records.find(r => r.id === extraDay.id).data.decision, 'adopted');
  assert.equal(membership.level, 2);
  assert.equal(membership.expiry?.recordId, renewal.id);
  assert.equal(membership.totalDays, 7);

  const other = f.create({ identity: null });
  const baseline = f.record(other.id, 'membership', count);
  f.record(other.id, 'membership', interval('2026-11-01', '2026-11-04'));
  assert.deepEqual(f.record(other.id, 'membership', ongoing).data.conflicts, [baseline.id]);
});

test('adopting a total that conflicts with two finished periods preserves a compatible recorded day', t => {
  const f = fanFixture(t);
  f.setNow('2026-11-12T04:00:00Z');
  const p = f.create();
  const add = (start, end) => f.record(p.id, 'membership', interval(start, end));
  const first = add('2026-11-01', '2026-11-04');
  const second = add('2026-11-06', '2026-11-09');
  const last = add('2026-11-10', '2026-11-10');
  const correction = f.record(p.id, 'membership', { type: 'baseline', asOf: '2026-11-10', totalDays: 5 });
  assert.deepEqual(new Set(correction.data.conflicts), new Set([first.id, second.id]));
  const { membership } = f.run('resolve-membership', { profileId: p.id, id: correction.id, choice: 'adopt' });
  assert.equal(membership.expiry?.recordId, last.id);
  assert.equal(membership.recordedDays, 1);
});

test('a continuous baseline conflicts with intervals that only exceed it together, in either entry order', t => {
  const f = fanFixture(t);
  f.setNow('2026-11-25T04:00:00Z');
  const history = interval('2026-11-01', '2026-11-05');
  const ongoing = interval('2026-11-06', '2026-11-30', { level: 2 });
  const count = { type: 'baseline', asOf: '2026-11-10', continuousDays: 5 };
  const add = (id, data) => f.record(id, 'membership', data);
  const p = f.create();
  const ids = [add(p.id, history).id, add(p.id, ongoing).id];
  assert.deepEqual(new Set(add(p.id, count).data.conflicts), new Set(ids));

  const other = f.create({ identity: null });
  const base = add(other.id, count);
  add(other.id, history);
  assert.deepEqual(add(other.id, ongoing).data.conflicts, [base.id]);
});

test('A21: confirmed future validity counts only elapsed Shanghai days and predicts future milestones', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  f.record(p.id, 'membership', interval('2026-09-01', '2026-12-31'));
  const actual = f.detail(p.id);
  assert.equal(actual.membership.totalDays, 18);
  assert.equal(actual.membership.continuousDays, 18);
  assert.equal(actual.membership.status, 'active');
  assert.equal(actual.membership.expiry.date, '2026-12-31');
  const hundred = actual.reminders.find((item) => item.key === 'total:100');
  assert.equal(hundred.date, '2026-12-09');
  assert.equal(hundred.predicted, true);
  assert.equal(hundred.actionable, false);
});

test('inactive observations inside a validity interval require review in either entry order', (t) => {
  const f = fanFixture(t);
  const span = interval('2026-11-01', '2026-11-30');
  const observation = { type: 'observation', observedAt: '2026-11-09T04:00:00Z', level: 3, status: 'inactive' };
  for (const [first, second] of [[span, observation], [observation, span]]) {
    const p = f.create({ identity: null });
    const existing = f.record(p.id, 'membership', first);
    const incoming = f.record(p.id, 'membership', second);
    assert.deepEqual([existing.data.decision, incoming.data.decision, incoming.data.conflicts],
      ['adopted', 'pending', [existing.id]]);
    f.run('resolve-membership', { profileId: p.id, id: incoming.id, choice: 'keep' });
    assert.equal(f.detail(p.id).records.find(r => r.id === existing.id).data.decision, 'adopted');
  }
  for (const extra of [{ observedAt: '2026-12-01T00:00:00+08:00' }, { status: 'observed' }]) {
    const p = f.create({ identity: null });
    f.record(p.id, 'membership', { ...observation, ...extra });
    assert.equal(f.record(p.id, 'membership', span).data.decision, 'adopted');
  }
  const p = f.create();
  const nov = f.record(p.id, 'membership', span);
  const inactive = f.record(p.id, 'membership', { ...observation, observedAt: '2026-09-01T00:00:00+08:00' });
  f.consume([{ kind: 'membership', membership: { ...interval('2026-09-01', '2026-09-30'), evidenceVerified: true } }]);
  const pending = f.detail(p.id).records.find(r => r.data.decision === 'pending');
  assert.deepEqual(pending.data.conflicts, [inactive.id]);
  const resolved = f.run('resolve-membership', { profileId: p.id, id: pending.id, choice: 'adopt' });
  assert.equal(resolved.cycleId, nov.data.cycleId);
});

test('adopting a pending interval shows changed observations before superseding their evidence', t => {
  const f = fanFixture(t);
  const p = f.create();
  const observe = at => f.record(p.id, 'membership', { type: 'observation', level: 3, status: 'inactive', observedAt: at });
  const first = observe('2026-09-10T04:00:00Z');
  const pending = f.record(p.id, 'membership', interval('2026-09-01', '2026-09-30'));
  const second = observe('2026-09-20T04:00:00Z');
  f.record(p.id, 'membership', { ...first.data, observedAt: '2026-10-01T04:00:00Z' }, { id: first.id, revision: first.revision });
  const adopt = () => f.run('resolve-membership', { profileId: p.id, id: pending.id, choice: 'adopt' }).records;
  const reviewed = adopt().find(record => record.id === pending.id);
  assert.deepEqual([reviewed.data.decision, reviewed.data.conflicts], ['pending', [second.id]]);
  const decisions = new Map(adopt().map(record => [record.id, record.data.decision]));
  assert.deepEqual([decisions.get(first.id), decisions.get(second.id), decisions.get(pending.id)], ['adopted', 'superseded', 'adopted']);
});

test('a backfilled interval awaiting adoption cannot claim a later disjoint cycle', t => {
  const f = fanFixture(t);
  const p = f.create();
  f.record(p.id, 'membership', { type: 'observation', level: 3, status: 'inactive', observedAt: '2026-09-10T04:00:00Z' });
  const sep = f.record(p.id, 'membership', interval('2026-09-01', '2026-09-30'));
  const nov = f.record(p.id, 'membership', interval('2026-11-01', '2026-11-30'));
  f.run('resolve-membership', { profileId: p.id, id: sep.id, choice: 'adopt' });
  const milestone = date => {
    f.setNow(`${date}T04:00:00Z`);
    return f.detail(p.id).reminders.find(r => r.date === date && r.metric === 'continuous' && r.threshold === 30);
  };
  f.run('reminder-state', { profileId: p.id, key: milestone('2026-09-30').key, status: 'handled' });
  assert.equal(milestone('2026-11-30').actionable, true);
  assert.equal(f.detail(p.id).cycleId, nov.data.cycleId);
});

test('backfilled disjoint intervals keep separate continuous reminder states and the latest cycle', (t) => {
  const f = fanFixture(t);
  f.setNow('2026-09-30T04:00:00Z');
  const p = f.create();
  const record = (start, end) => f.record(p.id, 'membership', interval(start, end));
  const nov = record('2026-11-01', '2026-11-30');
  const sep = record('2026-09-01', '2026-09-30');
  const milestone = () => f.detail(p.id).reminders.find(r => r.metric === 'continuous' && r.threshold === 30 && r.group !== 'history');
  const first = milestone();
  f.run('reminder-state', { profileId: p.id, key: first.key, status: 'handled' });
  f.setNow('2026-11-30T04:00:00Z');
  const second = f.detail(p.id).reminders.find(r => r.date === '2026-11-30' && r.metric === 'continuous' && r.threshold === 30);
  assert.deepEqual([nov.data.cycleId === sep.data.cycleId, second?.status, second?.actionable], [false, 'pending', true]);
  assert.equal(record('2026-08-31', '2026-08-31').data.cycleId, sep.data.cycleId);
  assert.equal(f.detail(p.id).cycleId, nov.data.cycleId);
  assert.equal(record('2026-12-01', '2026-12-02').data.cycleId, nov.data.cycleId);
});

test('a same-day baseline keeps a handled backfilled milestone in its own cycle', t => {
  const f = fanFixture(t);
  f.setNow('2026-10-03T04:00:00Z');
  const p = f.create();
  const oct = f.record(p.id, 'membership', interval('2026-10-02', '2026-10-31'));
  const sep = f.record(p.id, 'membership', interval('2026-09-01', '2026-09-30'));
  const handledKey = `continuous:${sep.data.cycleId}:30`;
  f.run('reminder-state', { profileId: p.id, key: handledKey, status: 'handled' });

  const baseline = f.record(p.id, 'membership', { type: 'baseline', asOf: '2026-09-30', continuousDays: 30 });
  const detail = f.detail(p.id);
  const september = detail.reminders.filter(r => r.date === '2026-09-30' && r.metric === 'continuous');
  assert.deepEqual(september.map(r => [r.key, r.status, r.actionable]), [[handledKey, 'handled', false]]);
  assert.equal(baseline.data.cycleId, sep.data.cycleId);
  assert.equal(detail.cycleId, oct.data.cycleId);

  f.setNow('2026-10-31T04:00:00Z');
  const next = f.detail(p.id).reminders.find(r => r.key === `continuous:${oct.data.cycleId}:30`);
  assert.deepEqual([next.date, next.status, next.actionable], ['2026-10-31', 'pending', true]);
});

test('adopting a pending baseline uses the interval covering its cutoff at confirmation', t => {
  const f = fanFixture(t);
  const p = f.create();
  const record = data => f.record(p.id, 'membership', data);
  const oct = record(interval('2026-10-02', '2026-10-31'));
  const aug = record(interval('2026-08-01', '2026-08-31'));
  const pending = record({ type: 'baseline', asOf: '2026-09-30', totalDays: 30, continuousDays: 30 });
  assert.deepEqual(pending.data.conflicts, [aug.id]);

  const sep = record(interval('2026-09-02', '2026-09-30'));
  const detail = f.run('resolve-membership', { profileId: p.id, id: pending.id, choice: 'adopt' });
  const adopted = detail.records.find(r => r.id === pending.id);
  assert.deepEqual([adopted.data.decision, adopted.data.cycleId], ['adopted', sep.data.cycleId]);
  assert.equal(detail.cycleId, oct.data.cycleId);
});

test('A10: interval union deduplicates overlap, retains lower ranks, and resets after confirmed gap', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  f.record(p.id, 'membership', interval('2026-09-01', '2026-09-30'));
  f.record(p.id, 'membership', interval('2026-09-10', '2026-09-20', { level: 1 }));
  const firstCycle = f.detail(p.id).membership.cycleId;
  assert.equal(f.detail(p.id).membership.totalDays, 18);
  assert.equal(f.detail(p.id).membership.level, 1);
  f.setNow('2026-09-21T04:00:00Z');
  assert.equal(f.detail(p.id).membership.level, 3);
  f.record(p.id, 'membership', interval('2026-10-01', '2026-10-31'));
  f.setNow('2026-10-10T04:00:00Z');
  assert.equal(f.detail(p.id).membership.continuousDays, 40);
  assert.equal(f.detail(p.id).membership.cycleId, firstCycle);
  f.record(p.id, 'membership', interval('2026-11-05', '2026-12-31'));
  f.setNow('2026-11-05T04:00:00Z');
  assert.equal(f.detail(p.id).membership.continuousDays, 1);
  assert.equal(f.detail(p.id).membership.totalDays, 62);
  assert.notEqual(f.detail(p.id).membership.cycleId, firstCycle);
});

test('half-open exact validity excludes future starts and end instants, counting each business day once', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  f.record(p.id, 'membership', {
    type: 'interval',
    precision: 'instant',
    level: 3,
    startAt: '2026-09-18T12:00:00+08:00',
    endAt: '2026-09-19T00:00:00+08:00',
  });
  f.setNow('2026-09-18T11:59:59+08:00');
  assert.equal(f.detail(p.id).membership.totalDays, 0);
  assert.equal(f.detail(p.id).membership.status, 'unknown');
  f.setNow('2026-09-18T12:00:00+08:00');
  assert.equal(f.detail(p.id).membership.totalDays, 1);
  assert.equal(f.detail(p.id).membership.status, 'active');
  f.setNow('2026-09-19T00:00:00+08:00');
  assert.equal(f.detail(p.id).membership.totalDays, 1);
  assert.equal(f.detail(p.id).membership.status, 'expired');
});

test('A08/A24: a total baseline does not invent continuous days or double-count old intervals', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  f.record(p.id, 'membership', { type: 'baseline', totalDays: 120, asOf: '2026-09-18' });
  assert.equal(f.detail(p.id).membership.totalDays, 120);
  assert.equal(f.detail(p.id).membership.continuousDays, null);
  f.record(p.id, 'membership', interval('2026-05-01', '2026-05-31'));
  assert.equal(f.detail(p.id).membership.totalDays, 120);
  f.record(p.id, 'membership', interval('2026-09-19', '2026-09-20'));
  f.setNow('2026-09-19T04:00:00Z');
  assert.equal(f.detail(p.id).membership.totalDays, 121);
  f.setNow('2026-10-01T04:00:00Z');
  assert.equal(f.detail(p.id).membership.totalDays, 122);
});

test('A24: baseline validation rejects negative, fractional, missing-date and impossible counts', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  for (const data of [
    { totalDays: -1, asOf: '2026-09-18' },
    { continuousDays: 1.5, asOf: '2026-09-18' },
    { totalDays: 120 },
    { totalDays: 90, continuousDays: 100, asOf: '2026-09-18' },
  ])
    assert.throws(() => f.record(p.id, 'membership', { type: 'baseline', ...data }));
  assert.equal(f.detail(p.id).records.length, 0);
});

test('A11: conflicting platform expiry is pending, pauses membership reminders, and replay cannot reopen resolution', (t) => {
  const f = fanFixture(t);
  const p = f.create({ expiryReminders: true, birthday: { monthDay: '09-18' } });
  const manual = f.record(p.id, 'membership', interval('2026-09-01', '2026-12-31'));
  const event = {
    id: 'conflicting-expiry',
    kind: 'membership',
    membership: interval('2026-09-01', '2026-11-30', { evidenceVerified: true }),
  };
  f.consume([event]);
  let actual = f.detail(p.id);
  assert.equal(actual.membership.status, 'pending');
  assert.equal(actual.membership.expiry.recordId, manual.id);
  assert.equal(actual.reminders.filter((item) => /^(expiry|total|continuous):/.test(item.key)).length, 0);
  assert.equal(actual.reminders.find((item) => item.key === 'birthday:2026').actionable, true);
  const pending = actual.records.find((record) => record.data.decision === 'pending');
  f.run('resolve-membership', { profileId: p.id, id: pending.id, choice: 'adopt' });
  f.consume([event]);
  actual = f.detail(p.id);
  assert.equal(actual.membership.status, 'active');
  assert.equal(actual.membership.expiry.date, '2026-11-30');
  assert.equal(actual.membership.pending.length, 0);
  assert.equal(actual.records.length, 2);
  assert.equal(actual.records.find((r) => r.id === manual.id).data.decision, 'superseded');
});

test('A12/A28: yearless leap-day birthdays use chosen solar rules and lunar dates need conversion', (t) => {
  const f = fanFixture(t);
  f.setNow('2027-02-28T04:00:00Z');
  let p = f.create({ birthday: { monthDay: '02-29' } });
  assert.equal(p.birthday.year, null);
  assert.equal(p.reminders.find((r) => r.key === 'birthday:2027').date, '2027-02-28');
  p = f.run('save', { id: p.id, revision: p.revision, birthday: { monthDay: '02-29', leapDay: 'mar01' } });
  assert.equal(p.reminders.find((r) => r.key === 'birthday:2027').date, '2027-03-01');
  p = f.run('save', { id: p.id, revision: p.revision, birthday: { monthDay: '02-29', calendar: 'lunar' } });
  assert.equal(p.zodiacHint, '');
  assert.equal(p.reminders.length, 0);
  p = f.run('save', {
    id: p.id,
    revision: p.revision,
    birthday: { monthDay: '02-29', calendar: 'lunar', thisYearDate: '2027-04-05' },
  });
  assert.equal(p.reminders[0].date, '2027-04-05');
});

test('A13/A28: advance handling, birthday edits and restarts preserve this-year state but not next-year state', (t) => {
  const f = fanFixture(t);
  let p = f.create({ birthday: { monthDay: '09-25', advance: true } });
  const early = p.reminders.find((r) => r.key === 'birthday:2026');
  assert.equal(early.actionable, true);
  f.run('reminder-state', { profileId: p.id, key: early.key, status: 'handled' });
  p = f.run('save', { id: p.id, revision: p.revision, birthday: { monthDay: '09-26', advance: true } });
  f.setNow('2026-09-26T04:00:00Z');
  f.restart();
  const today = f.detail(p.id).reminders.find((r) => r.key === 'birthday:2026');
  assert.equal(today.status, 'handled');
  assert.equal(today.actionable, false);
  f.setNow('2027-09-26T04:00:00Z');
  const nextYear = f.detail(p.id).reminders.find((r) => r.key === 'birthday:2027');
  assert.equal(nextYear.status, 'pending');
  assert.equal(nextYear.actionable, true);
});

test('A13: reopening lists only recent missed reminders and keeps handling durable', (t) => {
  const f = fanFixture(t);
  const p = f.create({ birthday: { monthDay: '09-16' } });
  const old = f.record(p.id, 'anniversary', { name: '很早以前', date: '2026-09-01' });
  const recent = f.record(p.id, 'anniversary', { name: '昨天错过', date: '2026-09-17' });
  f.restart();
  const reminders = f.detail(p.id).reminders;
  assert.equal(reminders.some(r => r.recordId === old.id), false);
  assert.equal(reminders.find(r => r.recordId === recent.id).group, 'missed');
  assert.equal(reminders.find((r) => r.key === 'birthday:2026').group, 'missed');
});

test('a snooze on the last missed day survives midnight and expires seven days after its promised date', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  const anniversary = f.record(p.id, 'anniversary', { name: '初次见面', date: '2026-09-11' });
  f.record(p.id, 'membership', { type: 'baseline', totalDays: 30, asOf: '2026-09-11' });
  const keys = [`anniversary:${anniversary.id}`, 'total:30'];
  for (const key of keys) f.run('reminder-state', { profileId: p.id, key, status: 'snoozed' });
  const due = () => f.run('reminders').filter(item => item.actionable).map(item => item.key).sort();
  assert.deepEqual(due(), []);
  f.setNow('2026-09-18T16:00:00Z');
  f.restart();
  assert.deepEqual(due(), keys);
  assert.equal(f.run('calendar').length, 0);
  f.run('reminder-state', { profileId: p.id, key: keys[0], status: 'handled' });
  f.setNow('2026-09-26T04:00:00Z');
  assert.deepEqual(due(), ['total:30']);
  f.setNow('2026-09-27T04:00:00Z');
  assert.deepEqual(due(), []);
});

test('a revised milestone outside the window can still be handled by its snoozed key', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  const data = { type: 'baseline', asOf: '2026-09-11', totalDays: 30, continuousDays: 30 };
  const base = f.record(p.id, 'membership', data);
  const handle = status => f.run('reminder-state', { profileId: p.id, key: 'total:30', status });
  handle('snoozed');
  f.setNow('2026-09-19T04:00:00Z');
  f.restart();
  f.record(p.id, 'membership', { ...data, asOf: '2026-09-10' }, { id: base.id, revision: base.revision });
  const due = f.run('reminders').filter(item => item.actionable);
  assert.deepEqual(due.map(item => [item.key, item.date, item.until]), [['total:30', '2026-09-10', '2026-09-19']]);
  handle('handled');
  assert.equal(f.run('reminders').find(item => item.key === 'total:30').group, 'history');
});

test('reminder page and profile summaries show only the next seven Beijing days across year boundaries', (t) => {
  const f = fanFixture(t);
  f.setNow('2026-12-24T15:59:59.000Z');
  const profiles = ['12-24', '12-31', '01-01', '06-15', '12-23'].map((monthDay) =>
    f.create({ identity: null, birthday: { monthDay } }),
  );
  const [today, week, eighthDay, distant, missed] = profiles;
  const reminders = f.run('reminders');
  assert.equal(reminders.length, 3);
  assert.deepEqual(new Map(reminders.map((item) => [item.profileId, item.group])), new Map([
    [today.id, 'today'], [week.id, 'week'], [missed.id, 'missed'],
  ]));
  const summaries = () => new Map(f.run('list').profiles.map((profile) => [profile.id, profile.nextReminder]));
  let next = summaries();
  assert.equal(next.get(today.id).date, '2026-12-24');
  assert.equal(next.get(week.id).date, '2026-12-31');
  for (const profile of [eighthDay, distant, missed]) assert.equal(next.get(profile.id), null);

  f.setNow('2026-12-24T16:00:00.000Z');
  const upcoming = f.run('reminders').find((item) => item.profileId === eighthDay.id);
  assert.equal(upcoming.date, '2027-01-01');
  assert.equal(upcoming.group, 'week');
  next = summaries();
  assert.equal(next.get(eighthDay.id).date, '2027-01-01');
  assert.equal(next.get(today.id), null);
  assert.equal(next.get(distant.id), null);

  f.run('reminder-state', { profileId: week.id, key: 'birthday:2026', status: 'handled' });
  f.run('save', { id: week.id, revision: week.revision, birthday: { monthDay: '06-15' } });
  assert.equal(f.run('reminders').find((item) => item.profileId === week.id).group, 'history');
  assert.equal(summaries().get(week.id), null);
});

test('expired snoozes return to the profile summary while future snoozes and handled reminders stay hidden', (t) => {
  const f = fanFixture(t);
  const p = f.create({ birthday: { monthDay: '09-19', advance: true } });
  const summary = () => f.run('list').profiles.find((profile) => profile.id === p.id).nextReminder;
  f.run('reminder-state', { profileId: p.id, key: 'birthday:2026', status: 'snoozed' });
  assert.equal(summary(), null);
  f.setNow('2026-09-19T04:00:00.000Z');
  assert.equal(summary().key, 'birthday:2026');
  assert.equal(summary().actionable, true);
  f.run('reminder-state', { profileId: p.id, key: 'birthday:2026', status: 'snoozed' });
  f.setNow('2026-09-19T16:00:00.000Z');
  assert.equal(summary()?.key, 'birthday:2026');
  f.setNow('2026-09-27T04:00:00.000Z');
  assert.equal(summary()?.until, '2026-09-20');
  f.run('reminder-state', { profileId: p.id, key: 'birthday:2026', status: 'handled' });
  assert.equal(summary(), null);
});

test('A22: editing interaction date preserves its identity, original content and revision history', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  const first = f.record(p.id, 'note', { body: '原始正文' }, { occurredAt: '2026-09-10T04:00:00Z' });
  f.record(p.id, 'note', { body: '另一条' }, { occurredAt: '2026-09-15T04:00:00Z' });
  f.record(p.id, 'note', { body: '修订正文' }, { id: first.id, revision: first.revision, occurredAt: NOW });
  const detail = f.detail(p.id);
  assert.equal(detail.records.length, 2);
  assert.equal(detail.records[0].id, first.id);
  assert.equal(detail.records[0].data.body, '修订正文');
  assert.equal(detail.records[0].original.body, '原始正文');
  assert.equal(detail.records[0].revisions.length, 1);
  assert.equal(f.run('list').profiles[0].lastInteraction, NOW);
  assert.throws(
    () => f.record(p.id, 'note', { body: '迟到覆盖' }, { id: first.id, revision: first.revision }),
    { statusCode: 400 },
  );
  assert.equal(f.detail(p.id).records[0].data.body, '修订正文');
});

test('A10: a confirmed contiguous advance renewal extends the current expiry boundary', (t) => {
  const f = fanFixture(t);
  const p = f.create({ expiryReminders: true });
  f.record(p.id, 'membership', interval('2026-09-01', '2026-09-30'));
  const renewal = f.record(p.id, 'membership', interval('2026-10-01', '2026-10-31'));
  const actual = f.detail(p.id);
  assert.equal(actual.membership.status, 'active');
  assert.equal(actual.membership.expiry.date, '2026-10-31');
  assert.equal(actual.membership.expiry.recordId, renewal.id);
  assert.equal(actual.reminders.find((r) => r.key.startsWith('expiry:')).date, '2026-10-31');
});

test('A24: independently provided baseline metrics preserve the other confirmed metric', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  f.record(p.id, 'membership', { type: 'baseline', totalDays: 120, asOf: '2026-09-18' });
  f.record(p.id, 'membership', { type: 'baseline', continuousDays: 100, asOf: '2026-09-18' });
  assert.equal(f.detail(p.id).membership.totalDays, 120);
  assert.equal(f.detail(p.id).membership.continuousDays, 100);
});

test('A24: a same-date continuous baseline cannot exceed an already confirmed total baseline', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  f.record(p.id, 'membership', { type: 'baseline', totalDays: 120, asOf: '2026-09-18' });
  assert.throws(
    () => f.record(p.id, 'membership', { type: 'baseline', continuousDays: 130, asOf: '2026-09-18' }),
    { statusCode: 400 },
  );
  assert.equal(f.detail(p.id).membership.totalDays, 120);
});

test('A25: a handled milestone stays handled after a same-cycle baseline correction and recalculation', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  f.record(p.id, 'membership', { type: 'baseline', totalDays: 200, continuousDays: 100, asOf: '2026-09-18' });
  f.record(p.id, 'membership', interval('2026-09-19', '2026-12-31'));
  const milestone = f.detail(p.id).reminders.find((r) => r.key.startsWith('continuous:') && r.threshold === 100);
  assert.equal(milestone.actionable, true);
  f.run('reminder-state', { profileId: p.id, key: milestone.key, status: 'handled' });
  f.record(p.id, 'membership', { type: 'baseline', totalDays: 200, continuousDays: 90, asOf: '2026-09-18' });
  const revised = f.detail(p.id).reminders.find((r) => r.key === milestone.key);
  assert.equal(revised.status, 'handled');
  assert.equal(revised.actionable, false);
  f.setNow('2026-09-28T04:00:00Z');
  f.restart();
  const reachedAgain = f.detail(p.id).reminders.find((r) => r.key === milestone.key);
  assert.equal(reachedAgain.status, 'handled');
  assert.equal(reachedAgain.actionable, false);
  assert.equal(
    revised.revisedBelowThreshold,
    true,
    'the retained handled occurrence identifies the downward correction',
  );
});

test('A25: a confirmed break permits the same continuous milestone in a new cycle', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  f.record(p.id, 'membership', interval('2026-06-11', '2026-09-18'));
  const first = f.detail(p.id).reminders.find((r) => r.key.startsWith('continuous:') && r.threshold === 100);
  assert.equal(first.actionable, true);
  f.run('reminder-state', { profileId: p.id, key: first.key, status: 'handled' });
  f.record(p.id, 'membership', interval('2026-10-01', '2027-01-31'));
  f.setNow('2027-01-08T04:00:00Z');
  const second = f
    .detail(p.id)
    .reminders.find((r) => r.key.startsWith('continuous:') && r.threshold === 100 && r.key !== first.key);
  assert.equal(second.status, 'pending');
  assert.equal(second.actionable, true);
  assert.equal(second.date, '2027-01-08');
});

test('A28: moving a one-time or annual anniversary retains its handled occurrence identity', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  for (const annual of [false, true]) {
    const record = f.record(p.id, 'anniversary', { name: '相识纪念', date: '2026-09-18', annual });
    const item = f.detail(p.id).reminders.find((r) => r.key.includes(record.id));
    f.run('reminder-state', { profileId: p.id, key: item.key, status: 'ignored' });
    f.record(p.id, 'anniversary', { ...record.data, date: '2026-09-19' }, { id: record.id, revision: record.revision });
    const moved = f.detail(p.id).reminders.find((r) => r.key === item.key);
    assert.equal(moved.date, '2026-09-19');
    assert.equal(moved.status, 'ignored');
    assert.equal(moved.actionable, false);
  }
});

test('membership auto-creation recovers a newer identity snapshot already consumed on an earlier page', (t) => {
  const f = fanFixture(t);
  const latest = { identity: IDENTITY, name: '当前完整昵称', nameComplete: true, observedAt: NOW,
    lastEntry: { name: '之前进房的昵称', observedAt: '2026-09-17T04:00:00.000Z' } };
  f.consume([{ ...latest, kind: 'identity' }]);
  assert.equal(f.run('find', { identity: IDENTITY }), null, 'ordinary identity observations do not auto-create fans');
  const earlier = '2026-06-18T04:00:00.000Z';
  f.consume([
    {
      kind: 'membership',
      name: '上舰时旧昵称',
      observedAt: earlier,
      membership: { type: 'observation', level: 3, observedAt: earlier },
      identitySnapshot: latest,
    },
  ]);
  const p = f.run('find', { identity: IDENTITY });
  assert.equal(p.platformName, '当前完整昵称');
  assert.equal(p.formerName, '之前进房的昵称');
  assert.equal(p.platformObservedAt, NOW);
  assert.equal(p.membership.observedAt, earlier);
  assert.equal(p.records[0].original.observedAt, earlier);
  assert.equal(p.records[0].occurredAt, earlier);
});

test('new membership facts cannot replace a later local nickname using an older attached identity snapshot', (t) => {
  const f = fanFixture(t);
  const p = f.create();
  f.consume([{ name: '本地已有最新昵称' }]);
  const earlier = '2026-06-18T04:00:00.000Z';
  f.consume([
    {
      kind: 'membership',
      name: '上舰时旧昵称',
      observedAt: earlier,
      membership: { type: 'observation', level: 3, observedAt: earlier },
      identitySnapshot: { identity: IDENTITY, name: '快照里的旧昵称', nameComplete: true, observedAt: earlier },
    },
  ]);
  assert.equal(f.detail(p.id).platformName, '本地已有最新昵称');
});

test('auto-create with auto-update disabled retains the initial membership observation and skips later changes', (t) => {
  const f = fanFixture(t);
  f.run('configure', { autoCreate: true, autoUpdate: false });
  f.consume([
    { kind: 'membership', name: '建档时的昵称', membership: { type: 'observation', level: 3, observedAt: NOW } },
  ]);
  const created = f.run('find', { identity: IDENTITY });
  assert.equal(created.platformName, '建档时的昵称');
  assert.equal(created.membership.observedLevel, 3);
  assert.equal(created.records.length, 1);
  f.consume([
    {
      kind: 'membership',
      name: '关闭自动更新后出现的昵称',
      observedAt: '2026-09-19T04:00:00Z',
      membership: { type: 'observation', level: 1, observedAt: '2026-09-19T04:00:00Z' },
    },
  ]);
  const unchanged = f.detail(created.id);
  assert.equal(unchanged.platformName, '建档时的昵称');
  assert.equal(unchanged.membership.observedLevel, 3);
  assert.equal(unchanged.records.length, 1);
  assert.equal(f.run('settings').cursor, 2);
});
