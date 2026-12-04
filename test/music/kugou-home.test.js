'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getMusicHomeContent } = require('../../src/music/music-catalog-service');
const { createKugouHome } = require('../../src/music/providers/kugou-home');

const guest = { state: { loggedIn: false }, cookieHeader: '' };
const alice = account('37');
const bob = account('48');
const gid = 'collection_3_76_8_0';
const directoryPath = '/v7/get_all_list';
const cloudPath = '/v4/get_list_all_file_v3';
const publicPath = '/pubsongs/v2/get_other_list_file_nofilt';

function account(id) {
  // The desktop login owner appends the two canonical fields to its validated session header.
  return { state: { loggedIn: true }, cookieHeader: `kg_mid=123; kg_dfid=device; userid=${id}; token=test+${id}=` };
}

function song(n) {
  return { hash: n.toString(16).padStart(32, '0'), name: `歌手 - 第 ${n} 首`, fileid: n, timelen: 153007, mixsongid: n + 500 };
}

function fixture(respond, initial = alice) {
  let current = initial;
  const calls = [];
  const home = createKugouHome({
    getSession: async () => current,
    fetchImpl: async (url, init) => {
      const call = {
        path: url.pathname, origin: url.origin, query: Object.fromEntries(url.searchParams),
        body: init.body && JSON.parse(init.body), headers: init.headers, method: init.method, redirect: init.redirect,
      };
      calls.push(call);
      const result = await respond(call);
      return result instanceof Response ? result : Response.json({ status: 1, error_code: 0, data: result });
    },
  });
  const registry = { get: () => ({ ...home, getSafeCookieHeader: async () => current.cookieHeader }) };
  return {
    home, calls, switchTo(session) { current = session; },
    read(action, options = {}) { return getMusicHomeContent(registry, { platform: 'kugou', action, ...options }); },
  };
}

test('catalog discovery actions read their own feeds and retain KuGou recording identity', async () => {
  const radioSong = { hash: song(2).hash, songname: '版本 (Live)', author_name: '乙', mixsongid: 1002, time_length: 200 };
  const dailySong = { ...radioSong, hash: song(3).hash, album_audio_id: 1003, album_id: '41', is_publish: 0,
    singerinfo: [{ name: '甲' }, { name: '乙' }], sizable_cover: 'http://imge.kugou.com/a/{size}.jpg' };
  const f = fixture(({ path, body }) => {
    if (path === '/v2/special_recommend') return { special_list: [{
      global_collection_id: gid, specialname: '推荐歌单', imgurl: 'http://c1.kgimg.com/custom/{size}/cover.jpg',
    }] };
    if (path === '/everyday_song_recommend') return { song_list: [radioSong, dailySong] };
    if (path === '/v2/personal_recommend' && body.action === 'play') return { song_list: [radioSong] };
    throw new Error('unexpected read');
  });
  const rec = await f.read('personalized', { page: 2, limit: 1 });
  assert.equal(rec.playlists[0].id, gid);
  assert.equal(rec.playlists[0].coverUrl, 'https://c1.kgimg.com/custom/400/cover.jpg');
  assert.equal(f.calls[0].body.page, 2);
  assert.equal(f.calls[0].body.userid, '37');
  const daily = await f.read('daily', { limit: 1, page: 2 });
  assert.equal(daily.tracks[0].id, `kugou:${dailySong.hash}`);
  assert.equal(daily.tracks[0].sourceSongId, 1003);
  assert.equal(daily.tracks[0].sourceAlbumId, '41');
  assert.equal(daily.tracks[0].playable, false);
  assert.deepEqual(daily.tracks[0].artists, ['甲', '乙']);
  assert.equal(daily.tracks[0].durationMs, 200000);
  const radio = await f.read('radio', { page: 5, limit: 1 });
  assert.equal(radio.tracks[0].sourceSongId, 1002);
  const refreshedDaily = await f.read('daily', { page: 2, limit: 100, refresh: true });
  assert.deepEqual(refreshedDaily.tracks.map(track => track.sourceTrackId), [radioSong.hash, dailySong.hash]);
  assert.deepEqual(f.calls.map(call => call.headers['x-router']), [
    'specialrec.service.kugou.com', 'everydayrec.service.kugou.com', 'persnfm.service.kugou.com',
    'everydayrec.service.kugou.com',
  ]);
  for (const call of f.calls) {
    assert.equal(call.origin, 'https://gateway.kugou.com');
    assert.equal(call.method, 'POST');
    assert.equal(call.redirect, 'error');
    assert.equal(call.query.token, 'test+37=');
    assert.equal(call.headers.Cookie, undefined);
  }
  assert.equal(f.calls[2].body.token, f.calls[2].query.token);
});

test('catalog private actions separate system likes, similarly named created lists, collections and albums', async () => {
  const heart = { listid: 87, type: 0, is_def: 2, name: '红心' };
  const imposter = { listid: 3, list_create_userid: 37, is_def: 0, name: '我喜欢' };
  const saved = { listid: 5, type: '1', list_create_userid: 76, name: '别人的歌单', list_create_gid: gid };
  const info = [{ listid: 1, type: 0, is_def: 1, name: '默认收藏' },
    { listid: 38, type: 1, is_def: 2, name: '别人的红心' }, imposter, heart, saved,
    { listid: 6, type: 1, name: '专辑', authors: [{ name: '歌手' }] }];
  const f = fixture(({ path, body, query }) => {
    if (path === directoryPath) return { userid: 37, info, list_count: 3, collect_count: 1, album_count: 1 };
    if (path === publicPath && query.global_collection_id === gid) return { begin_idx: 0, list_info: { count: 1 }, songs: [song(50)] };
    if (path === cloudPath && body.listid === '3') return { count: 1, info: [song(51)] };
    if (path === cloudPath && body.listid === '87') {
      const rows = [song(1), { fileid: 2, hash: '', name: '' }, song(3)];
      const start = (body.page - 1) * body.pagesize;
      return { count: rows.length, info: rows.slice(start, start + body.pagesize) };
    }
    throw new Error('unexpected list');
  });
  const created = await f.read('created-playlists');
  assert.deepEqual(created.playlists.map(p => p.title), ['默认收藏', '我喜欢']);
  const collected = await f.read('collected-playlists');
  assert.deepEqual(collected.playlists.map(p => p.id), [gid]);
  const createdDetail = await f.read('playlist-tracks', { playlistId: created.playlists[1].id });
  assert.equal(createdDetail.tracks[0].durationMs, 153007);
  assert.equal(createdDetail.tracks[0].playable, true);
  const collectedDetail = await f.read('playlist-tracks', { playlistId: collected.playlists[0].id });
  assert.equal(collectedDetail.tracks[0].sourceTrackId, song(50).hash.toUpperCase());
  const beforeLiked = f.calls.length;
  const options = { limit: 2, loadingSession: 'drawer' };
  const first = await f.read('liked', options);
  assert.equal(first.tracks.length, 1);
  assert.equal(first.nextOffset, 2);
  const last = await f.read('liked', { ...options, offset: first.nextOffset });
  assert.equal(last.tracks[0].title, '第 3 首');
  assert.equal(last.nextOffset, null);
  assert.deepEqual(f.calls.slice(beforeLiked).map(call => [call.path, call.body.page]), [
    [directoryPath, 1], [cloudPath, 1], [cloudPath, 2],
  ]);
  assert.equal(f.calls.at(-1).body.userid, '37');
  assert.equal(f.calls.at(-1).body.token, 'test+37=');
});

test('cloud likes accept null rows for an explicitly empty first page without using the default collection', async () => {
  const directory = { info: [
    { listid: 1, type: 0, is_def: 1, count: 1 },
    { listid: 2, type: 0, is_def: 2, count: 0 },
  ] };
  let detail = { page: 1, pagesize: 100, count: 0, info: null };
  const f = fixture(({ path, body }) => {
    if (path === directoryPath) return directory;
    assert.equal(body.listid, '2');
    return detail;
  });
  const empty = await f.read('liked');
  assert.equal(empty.tracks.length, 0);
  assert.equal(empty.nextOffset, null);

  for (const data of [
    { count: 1, info: null }, // A nonempty collection must supply its songs.
    { count: 0, info: {} }, // A malformed collection is not an empty collection.
  ]) {
    detail = data;
    await assert.rejects(f.read('liked'), { statusCode: 502 });
  }
  detail = { page: 2, count: 0, info: null };
  await assert.rejects(f.read('liked', { offset: 100 }), { statusCode: 502 });
});

test('public detail follows raw offsets through withheld rows and honors the catalog limit', async () => {
  const f = fixture(({ path, query }) => {
    assert.equal(path, publicPath);
    const start = Number(query.begin_idx);
    return { begin_idx: start, count: 140, songs: Array.from({ length: Number(query.pagesize) }, (_, i) =>
      i + start === 99 ? null : song(i + start + 1)) };
  }, guest);
  const { tracks } = await f.read('playlist-tracks', { playlistId: gid, limit: 103 });
  assert.equal(tracks.length, 102);
  assert.equal(tracks.at(-1).title, '第 103 首');
  assert.deepEqual(f.calls.map(call => [call.method, call.query.begin_idx, call.query.pagesize]), [
    ['GET', '0', '100'], ['GET', '100', '3'],
  ]);
});

test('directory honors a capped first page and finds the requested type on later pages', async () => {
  const rows = Array.from({ length: 7 }, (_, i) => ({ listid: i + 1, name: '歌单', type: i === 6 ? 0 : 1 }));
  const f = fixture(({ body }) => {
    const size = Math.min(3, body.pagesize);
    return { total: '7', info: rows.slice((body.page - 1) * size, body.page * size) };
  });
  const { playlists } = await f.read('created-playlists', { limit: 1 });
  assert.deepEqual(playlists.map(p => p.id), ['cloud:37:0:7']);
  assert.deepEqual(f.calls.map(call => call.body.pagesize), [30, 3, 3]);
});

test('directory rejects malformed totals, inconsistent totals and stalled pages at the offending response', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ listid: i + 1, type: 1, name: '收藏' }));
  for (const [first, second] of [
    [{ info: rows, total: -1 }], [{ info: rows, total: 'invalid' }], [{ info: rows, total: 1 }],
    [{ info: rows, total: 40 }, { info: [], total: 40 }],
    [{ info: rows, total: 40 }, { info: [], total: 0 }], [{ info: rows }, { info: rows }],
  ]) {
    const f = fixture(({ body }) => body.page === 1 ? first : second);
    await assert.rejects(f.read('created-playlists'), { statusCode: 502 });
    assert.equal(f.calls.length, second ? 2 : 1);
  }
});

test('even a directory that always returns new nonmatching rows has a fixed read budget', async () => {
  for (const total of [undefined, Number.MAX_SAFE_INTEGER]) {
    const f = fixture(({ body }) => {
      if (body.page > 167) throw new Error('exceeded read budget');
      const info = Array.from({ length: 30 }, (_, i) => ({ listid: body.page * 30 + i, type: 0, name: '自建' }));
      return { total, info };
    });
    await assert.rejects(f.read('collected-playlists', { limit: 1 }), { statusCode: 502 });
    assert.equal(f.calls.length, 167);
  }
});

test('logout and account switches fence private list IDs, loading sessions and cached recommendation reads', async () => {
  const f = fixture(({ path }) => path === directoryPath
    ? { info: [{ listid: 54, type: 0, is_def: 2, name: '系统红心' }] }
    : { info: [song(1)], count: 2 });
  await f.read('liked', { limit: 1, loadingSession: 'load' });
  const readCount = f.calls.length;
  f.switchTo(guest);
  for (const action of ['liked', 'created-playlists', 'collected-playlists']) {
    await assert.rejects(f.read(action), { statusCode: 401 });
  }
  f.switchTo(bob);
  await assert.rejects(f.read('playlist-tracks', { playlistId: 'cloud:37:0:54' }), { statusCode: 409 });
  await assert.rejects(f.home.getPersonalizedPlaylists({ expectedCookie: alice.cookieHeader }), { statusCode: 409 });
  f.switchTo(alice);
  await assert.rejects(f.read('liked', { limit: 1, offset: 1, loadingSession: 'load' }), { statusCode: 409 });
  assert.equal(f.calls.length, readCount);
});

test('a logout observed during a private detail read invalidates it even after the same account returns', async () => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const f = fixture(async ({ path }) => {
    if (path === cloudPath) {
      entered.resolve();
      await finish.promise;
      return { count: 102, info: Array.from({ length: 100 }, (_, i) => song(i + 1)) };
    }
    return { song_list: [] };
  });
  const pending = f.read('playlist-tracks', { playlistId: 'cloud:37:0:3', limit: 102 });
  await entered.promise;
  f.switchTo(guest);
  await f.read('daily');
  assert.equal(f.calls.at(-1).query.token, undefined);
  f.switchTo(alice);
  finish.resolve();
  await assert.rejects(pending, { statusCode: 409 });
  assert.equal(f.calls.filter(call => call.path === cloudPath).length, 1);
});

test('account mismatch, permission denial and verification stop a private read', async () => {
  for (const [data, statusCode] of [
    [{ userid: '48', info: [] }, 409],
    [Response.json({ status: 0, error_code: 20010 }), 403],
    [Response.json({ status: 1, error_code: 0, data: { info: [] } }, { headers: { 'ssa-code': 'required' } }), 403],
    [{ info: {} }, 502],
  ]) {
    const f = fixture(() => data);
    await assert.rejects(f.read('liked'), { statusCode });
    assert.equal(f.calls.length, 1);
  }
});

test('rejected web login opens the current account’s public likes and created playlists without forwarding credentials', async () => {
  const heartId = 'collection_3_37_8_0';
  const createdId = 'collection_3_37_17_0';
  const defaultId = 'collection_3_37_1_0';
  const lists = [
    { name: '红心', def: 2, globalCollectionId: heartId },
    { name: '默认收藏', def: 1, globalCollectionId: defaultId },
    { name: '我喜欢', def: 0, globalCollectionId: createdId },
  ].map(row => ({ ...row, listCreateGid: row.globalCollectionId, listCreateUserId: 37, visible: false }));
  const f = fixture(({ path, query, headers }) => {
    if (path === directoryPath) return Response.json({ status: 0, error_code: 20017 });
    assert.equal(query.token, undefined);
    assert.equal(headers?.Cookie, undefined);
    if (path.endsWith('/getMyUserPageTabInfo/')) return Response.json({ status: 1, data: { userId: 71 } });
    if (path.endsWith('/getUserStatus')) return Response.json({ code: 0, data: { accountStatus: 0, roomStatus: 0 } });
    if (path.endsWith('/checkCanAcess')) return Response.json({ code: 0, data: true });
    if (path.endsWith('/works/list')) return Response.json({ code: 0, data: { list: lists, total: lists.length } });
    assert.equal(path, publicPath);
    assert.equal(query.userid, undefined);
    const liked = query.global_collection_id === heartId;
    return { count: liked ? 2 : 1, begin_idx: Number(query.begin_idx), list_info: {
      global_collection_id: query.global_collection_id, list_create_userid: 37, is_def: lists.find(row => row.globalCollectionId === query.global_collection_id).def, is_pri: 0,
    }, songs: [song(liked ? 1 + Number(query.begin_idx) : 21)] };
  });
  const options = { limit: 1, loadingSession: 'public-likes' };
  const first = await f.read('liked', options);
  assert.equal(first.libraryScope, 'public-profile');
  const last = await f.read('liked', { ...options, offset: first.nextOffset });
  assert.equal(last.tracks[0].sourceSongId, 502);
  assert.equal(last.nextOffset, null);
  assert.equal(f.calls.filter(c => c.path.endsWith('/works/list')).length, 1);
  const created = await f.read('created-playlists');
  assert.equal(created.libraryScope, 'public-profile');
  assert.deepEqual(created.playlists.map(p => p.title), ['默认收藏', '我喜欢']);
  const playlistId = created.playlists[0].id;
  const detail = await f.read('playlist-tracks', { playlistId });
  assert.equal(detail.tracks[0].sourceSongId, 521);
  lists.shift(); // Empty or hidden hearts are omitted by the public directory, even when a default collection exists.
  const missingHeart = await f.read('liked', { loadingSession: 'reopened' });
  assert.equal(missingHeart.libraryScope, 'public-profile');
  assert.equal(missingHeart.tracks.length, 0);
  assert.equal(missingHeart.nextOffset, null);
  assert.ok(f.calls.at(-1).path.endsWith('/works/list'));
  f.switchTo(bob);
  const before = f.calls.length;
  await assert.rejects(f.read('playlist-tracks', { playlistId }), { statusCode: 409 });
  await assert.rejects(f.read('liked', { ...options, offset: 1 }), { statusCode: 409 });
  assert.equal(f.calls.length, before);
});

test('a rejected private library does not turn an inaccessible profile or a private detail into an empty collection', async () => {
  const id = 'collection_3_37_8_0';
  let allowed = false;
  const f = fixture(({ path }) => {
    if (path === directoryPath) return Response.json({ status: 0, error_code: 20018 });
    if (path.endsWith('/getMyUserPageTabInfo/')) return Response.json({ status: 1, data: { userId: 71 } });
    if (path.endsWith('/getUserStatus')) return Response.json({ code: 0, data: { accountStatus: 0, roomStatus: 0 } });
    if (path.endsWith('/checkCanAcess')) return Response.json({ code: 0, data: allowed });
    if (path.endsWith('/works/list')) return Response.json({ code: 0, data: { total: 1, list: [{
      listCreateUserId: 37, globalCollectionId: id, listCreateGid: id, name: '心动', visible: false, def: 2,
    }] } });
    return { songs: [], count: 0, list_info: { global_collection_id: id, list_create_userid: 37, is_def: 2, is_pri: 1 } };
  });
  await assert.rejects(f.read('created-playlists'), { statusCode: 403 });
  assert.ok(!f.calls.some(c => c.path.endsWith('/works/list')));
  allowed = true;
  await assert.rejects(f.read('liked'), { statusCode: 403 });
  await assert.rejects(f.read('collected-playlists'), { statusCode: 401 });
  assert.equal(f.calls.at(-1).path, directoryPath);
});

test('capped private pages retain raw positions and detect repeated likes without another directory request', async () => {
  const rows = [song(1), song(2), song(3), song(4), song(5)];
  const f = fixture(({ path, body }) => {
    if (path === directoryPath) return { info: [{ listid: 8, type: 0, is_def: 2 }] };
    const size = Math.min(2, body.pagesize);
    const start = (body.page - 1) * size;
    return { page: body.page, songs: rows.slice(start, start + size) };
  });
  const details = await f.read('playlist-tracks', { playlistId: 'cloud:37:0:8', limit: 101 });
  assert.deepEqual(details.tracks.map(track => track.sourceSongId), [501, 502, 503, 504, 505]);
  assert.deepEqual(f.calls.map(call => call.body.pagesize), [100, 2, 2]);

  const repeated = fixture(({ path }) => path === directoryPath
    ? { info: [{ listid: 8, type: 0, is_def: 2 }] }
    : { info: rows.slice(0, 2), count: 5 });
  const options = { loadingSession: 'liked-pages', limit: 100 };
  const first = await repeated.read('liked', options);
  assert.equal(first.nextOffset, 2);
  await assert.rejects(repeated.read('liked', { ...options, offset: 2 }), { statusCode: 502 });
  assert.deepEqual(repeated.calls.map(call => call.path), [directoryPath, cloudPath, cloudPath]);
});

test('a reported login with an incomplete identity stops before a recommendation can become a guest read', async () => {
  const f = fixture(() => ({}), { state: { loggedIn: true }, cookieHeader: 'userid=37' });
  await assert.rejects(f.read('radio'), { statusCode: 401 });
  assert.equal(f.calls.length, 0);
});
