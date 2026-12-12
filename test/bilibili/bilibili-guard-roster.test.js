'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fetchGuardRoster } = require('../../src/bilibili/guard-roster');

function member(uid, extra = {}) {
  return {
    ruid: 99,
    rank: uid,
    uinfo: {
      uid,
      base: { name: `虚构粉丝${uid}`, face: 'https://i0.hdslb.com/bfs/face/fixture.jpg' },
      guard: { level: 3 },
    },
    ...extra,
  };
}

function fixture(pages) {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url: new URL(url), options });
    const data = url.includes('room_init')
      ? { room_id: 1234, uid: 99 }
      : pages[Number(new URL(url).searchParams.get('page')) - 1];
    return new Response(JSON.stringify({ code: 0, data }));
  };
  return { requests, fetchImpl };
}

test('guard roster resolves short room ID and owner, merges top3 and all pages without credentials', async () => {
  const f = fixture([
    { info: { num: 5 }, top3: [member(1), member(2), member(3)], list: [member(4)] },
    { info: { num: 5 }, top3: [member(1), member(2), member(3)], list: [member(5)] },
  ]);
  const result = await fetchGuardRoster('42', { fetchImpl: f.fetchImpl });
  assert.equal(result.roomId, '1234');
  assert.equal(result.ownerUid, '99');
  assert.deepEqual(
    result.members.map((m) => m.uid),
    ['1', '2', '3', '4', '5'],
  );
  assert.equal(result.members[0].level, 3);
  assert.equal(f.requests[1].url.searchParams.get('ruid'), '99');
  assert.equal(f.requests[1].url.searchParams.get('roomid'), '1234');
  assert.equal(
    f.requests.every((r) => !r.options.headers.Cookie),
    true,
  );
  assert.equal(
    f.requests.every((r) => r.options.signal instanceof AbortSignal),
    true,
  );
});

test('guard roster handles zero members and skips hidden identities', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-16T05:11:42.777Z') });
  const empty = fixture([{ info: { num: 0 }, top3: [], list: [] }]);
  assert.equal((await fetchGuardRoster('42', empty)).members.length, 0);
  const hidden = member(0, { rank: 1, uinfo: { uid: 777, base: { is_mystery: true, name: '不可公开身份' } } });
  const unsafe = member(Number.MAX_SAFE_INTEGER + 1, { rank: 3 });
  const f = fixture([{ info: { num: 3 }, top3: [hidden], list: [hidden, member(2), unsafe] }]);
  const result = await fetchGuardRoster('42', f);
  assert.equal(result.skipped, 2);
  assert.deepEqual(result.skippedDetails, [
    { rank: '1', reason: 'hidden-identity' },
    { rank: '3', reason: 'invalid-uid' },
  ]);
  assert.doesNotMatch(JSON.stringify({ members: result.members, skippedDetails: result.skippedDetails }), /777|不可公开身份/);
  assert.deepEqual(
    result.members.map((m) => m.uid),
    ['2'],
  );
});

test('guard roster reads only valid fan medal levels belonging to the room owner', async () => {
  const rows = [
    { ruid: 99, level: 32 },
    { ruid: 88, level: 60 },
    { ruid: 99, level: -1 },
    { ruid: 99, level: '40' },
    null,
  ].map((medal, index) => {
    const row = member(index + 1);
    row.uinfo.medal = medal;
    return row;
  });
  const result = await fetchGuardRoster('42', fixture([{ info: { num: rows.length }, top3: [], list: rows }]));
  assert.deepEqual(
    result.members.map((m) => m.medalLevel),
    [32, null, null, null, null],
  );
});

test('guard roster keeps the platform companion count separate from membership duration', async () => {
  const values = [113, 0, 1084, undefined, -1, '360', 1.5];
  const rows = values.map((accompany, index) => member(index + 1, { accompany }));
  const result = await fetchGuardRoster('42', fixture([{ info: { num: rows.length }, top3: [], list: rows }]));
  assert.deepEqual(result.members.map((m) => m.accompanyDays), [113, 0, 1084, undefined, undefined, undefined, undefined]);
});

test('guard roster rejects partial pages, changing totals, and another room owner', async () => {
  for (const pages of [
    [
      { info: { num: 2 }, top3: [], list: [member(1)] },
      { info: { num: 2 }, list: [] },
    ],
    [
      { info: { num: 2 }, top3: [], list: [member(1)] },
      { info: { num: 2 }, list: [member(1)] },
    ],
    [
      { info: { num: 2 }, top3: [], list: [member(1)] },
      { info: { num: 3 }, list: [member(2)] },
    ],
    [{ info: { num: 1 }, top3: [], list: [member(1, { ruid: 88 })] }],
  ]) {
    const f = fixture(pages);
    await assert.rejects(fetchGuardRoster('42', f), { name: 'Error' });
    assert.equal(f.requests.length, 1 + pages.length);
  }
});

test('guard roster rejects invalid IDs and cancellation before requesting room data', async () => {
  const f = fixture([]);
  await assert.rejects(fetchGuardRoster('https://untrusted.example', f), { name: 'Error' });
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(fetchGuardRoster('42', { ...f, signal: abort.signal }), { name: 'AbortError' });
  assert.equal(f.requests.length, 0);
});

test('guard roster stops on HTTP and upstream business errors even with valid room data', async (t) => {
  for (const [status, code] of [[412, 0], [200, -352]]) {
    const fetchImpl = t.mock.fn(async () => Response.json({ code, data: { room_id: 1234, uid: 99 } }, { status }));
    await assert.rejects(fetchGuardRoster('42', { fetchImpl }), { name: 'Error' });
    assert.equal(fetchImpl.mock.callCount(), 1);
  }
});
