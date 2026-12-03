'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readKugouProfileDirectory } = require('../../src/music/providers/kugou-profile-library');

const navPath = '/UServices/UserService/UserService/getMyUserPageTabInfo/';
const accessPath = '/fxservice/userspace/checkCanAcess';
const statePath = '/mfx-user/cdn/user/getUserStatus';
const listPath = '/fx/songsheet/link/works/list';
const tab = { status: 1, data: { userId: 51 } };
const noLiveId = { status: 0, errorcode: '参数验证 —— 0 不是合法的正整数' };
const allowed = { code: 0, data: true };
const active = { code: 0, data: { accountStatus: 0, roomStatus: 0 } };
const accessible = [tab, allowed, allowed, active];

function playlist(n, fields = {}) {
  const gid = `collection_3_37_${n}_0`;
  return { globalCollectionId: gid, listCreateGid: gid, listCreateUserId: '37', name: `歌单 ${n}`,
    def: 0, visible: false, pic: '', playNum: '0', ...fields };
}

function page(total, list) {
  return { code: 0, data: { total, list } };
}

function fixture(...responses) {
  const calls = [];
  const read = (userid = '37') => readKugouProfileDirectory(userid, async (url, init) => {
    const result = responses[calls.length];
    calls.push({ url, init });
    assert.notEqual(result, undefined, 'unexpected request');
    return result instanceof Response ? result : Response.json(result);
  });
  return { read, calls };
}

test('the anonymous visitor checks the mapped uid, then reads only the music account’s own public playlists in order', async () => {
  const heart = playlist(2, { def: 2, name: '喜欢  的音乐', playNum: '72', pic: 'http://c1.kgimg.com/a/{size}/cover.jpg' });
  const ordinary = playlist(3, { name: '我喜欢' });
  const otherSystemList = playlist(9, { def: 1 });
  const foreignId = 'collection_3_370_7_0';
  const f = fixture(...accessible,
    page(8, [heart, playlist(4, { visible: true }), playlist(5, { listCreateGid: 'collection_3_38_5_0' })]),
    page(8, [playlist(6, { listCreateUserId: '38' }), playlist(7, { globalCollectionId: foreignId, listCreateGid: foreignId }), ordinary]),
    page(8, [playlist(8, { visible: undefined }), otherSystemList]));
  const lists = await f.read();
  assert.deepEqual(lists.map(({ id, title, def }) => [id, title, def]), [heart, ordinary, otherSystemList]
    .map(row => [row.globalCollectionId, row.name, row.def]));
  assert.equal(lists[0].coverUrl, 'https://c1.kgimg.com/a/400/cover.jpg');
  assert.equal(lists[0].playCount, 72);
  assert.deepEqual(f.calls.map(({ url }) => url.pathname), [navPath, accessPath, accessPath, statePath, listPath, listPath, listPath]);
  assert.equal(f.calls[0].url.origin, 'https://fanxing.kugou.com');
  assert.deepEqual(Object.fromEntries(f.calls[0].url.searchParams), { args: '[37]' });
  assert.deepEqual(Object.fromEntries(f.calls[1].url.searchParams), { kgId: '37', userKgId: '0' });
  const check = Object.fromEntries(f.calls[2].url.searchParams);
  assert.match(check._, /^\d+$/);
  assert.deepEqual(check, { kgId: '51', userKgId: '', _: check._ });
  assert.deepEqual(Object.fromEntries(f.calls[3].url.searchParams), { kugouId: '37' });
  assert.deepEqual(f.calls.slice(4).map(({ url }) => Object.fromEntries(url.searchParams)), [1, 2, 3]
    .map(n => ({ appid: '1010', page: String(n), pageSize: n === 1 ? '30' : '3', kugouId: '37' })));
  for (const { url } of f.calls.slice(1)) assert.equal(url.origin, 'https://fx.service.kugou.com');
  for (const { init } of f.calls) {
    assert.equal(init.method, 'GET');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.deepEqual([...new Headers(init.headers)], []);
  }
});

test('music shares without a separate live uid check the supplied music ID and keep its public default collection', async () => {
  const original = playlist(1, { name: '默认收藏', def: 1 });
  for (const nav of [noLiveId, { status: 1, data: { userId: 37 } }]) {
    const f = fixture(nav, allowed, active, page(1, [original]));
    const lists = await f.read();
    assert.deepEqual(lists.map(row => [row.id, row.def, row.title]), [[original.globalCollectionId, 1, '默认收藏']]);
    assert.deepEqual(f.calls.map(({ url }) => url.pathname), [navPath, accessPath, statePath, listPath]);
    assert.equal(f.calls[1].url.searchParams.get('kgId'), '37');
    assert.equal(f.calls[1].url.searchParams.get('userKgId'), '');
    assert.equal(f.calls[2].url.searchParams.get('kugouId'), '37');
    assert.equal(f.calls[3].url.searchParams.get('kugouId'), '37');
  }
});

test('missing identity, denial, verification, and an unconfirmed decision all stop before the directory', async () => {
  for (const [replies, statusCode] of [
    [[{ status: 0, errorcode: 'unknown navigation error' }], 502], [[{ status: 1, data: {} }], 502],
    [[noLiveId, { code: 0, data: false }], 403],
    [[tab, { code: 0, data: false }], 403], [[tab, { code: 10007, data: false }], 403],
    [[tab, { code: 0, data: 'true' }], 502], [[tab, { code: '0', data: true }], 502],
    [[tab, { code: 12345, data: true }], 502], [[tab, new Response(null, { status: 403 })], 403],
    [[tab, allowed, { code: 0, data: false }], 403],
    [[tab, Response.json(allowed, { headers: { 'ssa-code': 'required' } })], 403],
    [[tab, allowed, allowed, { code: 0, data: { accountStatus: 0, roomStatus: 1 } }], 403],
    [[tab, allowed, allowed, { code: 0, data: { accountStatus: 1, roomStatus: 0 } }], 403],
    [[tab, allowed, allowed, { code: 0, data: {} }], 502],
  ]) {
    const f = fixture(...replies);
    await assert.rejects(f.read(), { statusCode });
    assert.equal(f.calls.length, replies.length);
    assert.ok(!f.calls.some(({ url }) => url.pathname === listPath));
  }
});

test('an allowed empty directory succeeds; a rejected, incomplete, or oversized directory fails', async () => {
  assert.deepEqual(await fixture(...accessible, page(0, [])).read(), []);
  for (const [pages, statusCode] of [
    [[{ code: 10006, data: { total: 0, list: [] } }], 403],
    [[{ code: 0, data: { list: [] } }], 502], [[page(1, [])], 502],
    [[page(2, [playlist(1)]), page(2, [playlist(1)])], 502],
    [[page(2, [playlist(1)]), page(3, [playlist(2)])], 502],
    [[page(168, [playlist(1)])], 502], [[page(5001, [playlist(1)])], 502],
  ]) {
    const f = fixture(...accessible, ...pages);
    await assert.rejects(f.read(), { statusCode });
    assert.equal(f.calls.length, accessible.length + pages.length);
  }
});

test('an invalid target is rejected locally and a response above the byte limit stops the visitor flow', async () => {
  const oversized = Response.json(tab, { headers: { 'content-length': String(4 * 1024 * 1024 + 1) } });
  const f = fixture(oversized);
  await assert.rejects(f.read('37&userKgId=99'), { statusCode: 400 });
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.read(), { statusCode: 502 });
  assert.equal(f.calls.length, 1);
});
