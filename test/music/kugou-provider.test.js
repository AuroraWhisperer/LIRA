'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMusicProviderRegistry } = require('../../src/music/provider-registry');
const { resolveMusicStream } = require('../../src/music/stream-resolver');
const { matchMusicTrackCandidates } = require('../../src/music/song-matcher');
const { searchMusicTracks, getMusicHomeContent, writeMusicPlaylistTracks } = require('../../src/music/music-catalog-service');
const { getMusicTrackLyrics } = require('../../src/music/lyrics-service');
const { createScratchDirectory } = require('../helpers/scratch-directory');

const HASH = 'AB'.repeat(16);
const TRACK = { source: 'kugou', sourceTrackId: HASH, title: 'Test recording', artists: ['Test artist'],
  sourceAlbumId: '481', sourceSongId: 555, sourceMediaId: '930', durationMs: 194000 };
const FILE = 'https://fsandroid.kugou.com/fixture.mp3';
const FULL = { status: 1, hash: HASH, priv_status: 1, is_full_audio: 1, url: [FILE], hash_offset: { file_type: 1 } };
const ACCOUNT = { state: { platform: 'kugou', loggedIn: true },
  cookieHeader: 'KuGoo=opaque-fixture; userid=123; token=fixture+t==; kg_mid=local-mid; kg_dfid=local-dfid' };
const CLIENT_ACCOUNT = { state: { platform: 'kugou', loggedIn: true, authKind: 'client' },
  cookieHeader: 'userid=123; token=fixture+t==; kg_mid=123456789; kg_dfid=client-dfid' };

test('public search preserves the distinct recording, release, audio and album IDs through stream resolution', async () => {
  const urls = [];
  const available = { FileHash: HASH.toLowerCase(), SongName: TRACK.title, SingerName: TRACK.artists[0],
    Duration: 194, Publish: 1, Privilege: 8, MixSongID: '555', Audioid: 930, AlbumID: '481' };
  const unavailable = { ...available, Privilege: 5, MixSongID: '554', Audioid: 929, AlbumID: '480' };
  const conflicting = { ...available, SongName: `${TRACK.title} (Live)`, MixSongID: '553' };
  const releases = [unavailable, conflicting, available];
  const registry = createMusicProviderRegistry({ fetchImpl(url, options) {
    urls.push(url);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    if (url.hostname === 'songsearch.kugou.com') {
      return Response.json({ status: 1, error_code: 0, data: { lists: [{ ...releases[0], Grp: releases.slice(1) }] } });
    }
    assert.equal(url.hostname, 'gateway.kugou.com');
    assert.equal(options.headers['x-router'], 'trackercdn.kugou.com');
    assert.equal(url.searchParams.has('token'), false);
    assert.equal(url.searchParams.get('IsFreePart'), '1');
    return Response.json(FULL);
  } });
  const search = () => searchMusicTracks(registry, { platform: 'kugou', keyword: 'test' });
  const { tracks } = await search();
  const [match] = matchMusicTrackCandidates({ title: TRACK.title, artist: TRACK.artists[0],
    durationMs: TRACK.durationMs, candidates: tracks }).results;
  assert.equal(tracks.length, 1);
  assert.equal(match.autoAccept, true);
  const track = match.track;
  assert.equal(track.sourceTrackId, HASH);
  assert.equal(track.id, `kugou:${HASH}`);
  assert.equal(track.sourceMediaId, '930');
  assert.equal(track.durationMs, 194000);
  assert.equal(track.playable, true);
  const stream = await resolveMusicStream(registry, track, { quality: 'lossless' });
  assert.equal(stream.source, 'kugou');
  assert.equal(stream.trial, false);
  assert.equal(stream.quality, 'standard');
  assert.equal(stream.url, FILE);
  assert.equal(urls.length, 2);
  assert.equal(urls[1].searchParams.get('album_audio_id'), '555');
  assert.equal(urls[1].searchParams.get('album_id'), '481');
  assert.equal(urls[1].searchParams.get('hash'), HASH.toLowerCase());
  releases.reverse();
  assert.equal((await search()).tracks[0].sourceSongId, 555);
});

test('the guest tracker returns only its granted clip or full file, and never follows denial or an unrelated media URL', async () => {
  let reply;
  let reads = 0;
  const registry = createMusicProviderRegistry({ fetchImpl() { reads++; return Response.json(reply); } });
  reply = { status: 1, hash: HASH, url: [FILE.replace('https:', 'http:')], priv_status: 0,
    hash_offset: { file_type: 0, start_ms: 80700, end_ms: 140700 } };
  const clip = await resolveMusicStream(registry, TRACK);
  assert.equal(clip.url, FILE);
  assert.equal(clip.trial, true);
  assert.equal(clip.trialStartMs, 80700);
  assert.equal(clip.trialEndMs, 140700);
  for (const [payload, statusCode] of [
    [{ status: 3, priv_status: 0, backupUrl: [FILE] }, 501],
    [{ ...FULL, hash: 'FF'.repeat(16) }, 502],
    [{ ...FULL, priv_status: 0, hash_offset: { file_type: 0 } }, 502],
    [{ ...FULL, url: ['https://fsandroid.kugou.com.example.test/file.mp3'] }, 502],
  ]) {
    reply = payload;
    const before = reads;
    await assert.rejects(resolveMusicStream(registry, TRACK), { statusCode });
    assert.equal(reads, before + 1);
  }
});

test('account playback uses the normalized workspace pair verbatim and respects the permission on the exact release', async () => {
  let data = { hash: HASH, has_privilege: false, store_type: 'audio', play_url: FILE,
    is_free_part: 1, trans_param: { hash_offset: { start_ms: 12000, end_ms: 72000 } } };
  const calls = [];
  const registry = createMusicProviderRegistry({
    getRequestSession(source) { assert.equal(source, 'kugou'); return ACCOUNT; },
    fetchImpl(url, options) {
      calls.push(url);
      assert.equal(url.origin + url.pathname, 'https://wwwapi.kugou.com/play/songinfo');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers?.Cookie, undefined);
      return Response.json({ status: 1, err_code: 0, data });
    },
  });
  const clip = await resolveMusicStream(registry, TRACK);
  const params = calls[0].searchParams;
  assert.equal(params.get('userid'), '123');
  assert.equal(params.get('token'), 'fixture+t==');
  assert.equal(params.get('mid'), 'local-mid');
  assert.equal(params.get('dfid'), 'local-dfid');
  assert.equal(params.get('album_audio_id'), '555');
  assert.equal(clip.trialStartMs, 12000);
  assert.equal(clip.trialEndMs, 72000);
  assert.doesNotMatch(JSON.stringify(clip), /fixture\+t|opaque-fixture/);
  const invalidOffsets = [undefined, { end_ms: 5000 }, { start_ms: 5000, end_ms: 4999 },
    { start_ms: -1, end_ms: 5000 }, { start_ms: 0, end_ms: 0.5 }];
  for (const offset of invalidOffsets) {
    data.trans_param = { hash_offset: offset };
    await assert.rejects(resolveMusicStream(registry, TRACK), { statusCode: 502 });
  }
  data.trans_param = {};
  data = { ...data, store_type: 'album' };
  await assert.rejects(resolveMusicStream(registry, TRACK), { statusCode: 501 });
  data = { ...data, is_free_part: 0, has_privilege: true };
  assert.equal((await resolveMusicStream(registry, TRACK)).trial, false);
  assert.equal(calls.length, 3 + invalidOffsets.length);
});

test('client login uses its own tracker authorization rather than the web player session', async () => {
  const calls = [];
  const registry = createMusicProviderRegistry({
    getRequestSession: () => CLIENT_ACCOUNT,
    fetchImpl(url, options) {
      calls.push(url);
      assert.equal(url.origin + url.pathname, 'https://gateway.kugou.com/v5/url');
      assert.equal(options.headers['x-router'], 'trackercdn.kugou.com');
      assert.equal(options.headers.mid, '123456789');
      assert.equal(options.headers.dfid, 'client-dfid');
      assert.equal(options.headers.Cookie, undefined);
      return Response.json(FULL);
    },
  });
  const stream = await resolveMusicStream(registry, TRACK);
  assert.equal(stream.url, FILE);
  const params = calls[0].searchParams;
  assert.equal(params.get('appid'), '1005');
  assert.equal(params.get('userid'), '123');
  assert.equal(params.get('token'), 'fixture+t==');
  assert.equal(params.get('mid'), '123456789');
  assert.equal(params.get('dfid'), 'client-dfid');
  assert.equal(params.get('key'), '5f600568a40c5b4c1ea97bc205a24aed');
  assert.equal(params.get('album_audio_id'), '555');
  assert.equal(params.get('album_id'), '481');
  assert.doesNotMatch(JSON.stringify(stream), /fixture\+t|client-dfid/);
  assert.equal(calls.length, 1);
});

test('client playback stops on tracker denial or verification and discards a stream after logout', async () => {
  let session = CLIENT_ACCOUNT;
  let reply = () => Response.json({ status: 3, priv_status: 0, backupUrl: [FILE] });
  let calls = 0;
  const registry = createMusicProviderRegistry({
    getRequestSession: () => session,
    fetchImpl() { calls++; return reply(); },
  });
  await assert.rejects(resolveMusicStream(registry, TRACK), { statusCode: 501 });
  assert.equal(calls, 1);
  reply = () => Response.json(FULL, { headers: { 'ssa-code': 'challenge' } });
  await assert.rejects(resolveMusicStream(registry, TRACK), { statusCode: 501 });
  assert.equal(calls, 2);
  reply = () => {
    session = { state: { loggedIn: false }, cookieHeader: '' };
    return Response.json(FULL);
  };
  await assert.rejects(resolveMusicStream(registry, TRACK), { statusCode: 409 });
  assert.equal(calls, 3);
});

test('an account change or verification challenge cannot retry anonymously or publish the previous account stream', async () => {
  let session = ACCOUNT;
  let reply;
  let calls = 0;
  const registry = createMusicProviderRegistry({
    getRequestSession: () => session,
    fetchImpl(url) { calls++; return reply(url); },
  });
  reply = () => Response.json({ status: 0, err_code: 30020, data: [] });
  await assert.rejects(resolveMusicStream(registry, TRACK), { statusCode: 501 });
  reply = url => { throw new Error(`failed to fetch ${url}`); };
  await assert.rejects(resolveMusicStream(registry, TRACK), err =>
    err.statusCode === 502 && !/token|signature|fixture/.test(err.message));
  reply = () => {
    session = { state: { loggedIn: false }, cookieHeader: '' };
    return Response.json({ status: 1, err_code: 0, data: { hash: HASH, play_url: FILE, is_free_part: 0 } });
  };
  await assert.rejects(resolveMusicStream(registry, TRACK), { statusCode: 409 });
  session = { state: { loggedIn: true }, cookieHeader: 'KuGoo=KugooID=123&t=raw-only' };
  await assert.rejects(resolveMusicStream(registry, TRACK), { statusCode: 501 });
  assert.equal(calls, 3);
});

test('public recording-specific lyrics stay independent of login and do not reuse a cached conflicting match', async t => {
  const dir = createScratchDirectory('kugou-provider-lyrics-', t);
  const search = { status: 200, errcode: 200, candidates: [
    { id: 7, accesskey: 'fixture', hash: HASH, song: TRACK.title, singer: TRACK.artists[0], duration: TRACK.durationMs },
  ] };
  const registry = createMusicProviderRegistry({
    getRequestSession: () => assert.fail('public lyrics need no accounts'),
    fetchImpl(url) {
      return Response.json(url.pathname === '/search' ? search : { status: 200, error_code: 0, id: 7,
        fmt: 'lrc', content: Buffer.from('[00:01]fixture').toString('base64') });
    },
  });
  const result = await getMusicTrackLyrics(registry, { track: TRACK }, dir);
  assert.equal(result.source, TRACK.source);
  assert.equal(result.lines[0].startMs, 1000);
  const different = await getMusicTrackLyrics(registry, { track: { ...TRACK, title: 'Different live version' } }, dir);
  assert.equal(different.lines.length, 0);
});

test('unreadable workspace sessions fail closed and health never publishes the adapter exception', async () => {
  let reads = 0;
  const registry = createMusicProviderRegistry({
    getRequestSession() { throw new Error('fixture-private-adapter-detail'); },
    fetchImpl() { reads++; },
  });
  const provider = registry.get('kugou');
  await assert.rejects(provider.resolvePlayableUrl(TRACK), err =>
    err.statusCode === 503 && err.message === err.publicMessage && !err.message.includes('fixture-private'));
  const health = await provider.healthCheck();
  assert.equal(health.ok, false);
  assert.equal(health.source, 'kugou');
  assert.doesNotMatch(JSON.stringify(health), /fixture-private/);
  assert.equal(reads, 0);
});

test('fallback health probes only the other legacy source, even if KuGou would respond successfully', async t => {
  const registry = createMusicProviderRegistry();
  let available = true;
  const probes = [];
  for (const provider of registry.list()) {
    t.mock.method(provider, 'healthCheck', () => {
      probes.push(provider.source);
      return { source: provider.source, ok: provider.source === 'kugou' || available };
    });
  }
  assert.equal((await registry.getHealthyFallback('netease')).source, 'qq');
  available = false;
  assert.equal(await registry.getHealthyFallback('qq'), null);
  assert.equal(await registry.getHealthyFallback('kugou'), null);
  assert.deepEqual(probes, ['qq', 'netease']);
});

test('catalog uses the injected home adapter, and local history and read-only playlists have explicit boundaries', async () => {
  const reads = [];
  const registry = createMusicProviderRegistry({
    getRequestSession(source) { assert.equal(source, 'kugou'); return { state: { loggedIn: false }, cookieHeader: '' }; },
    fetchImpl(url) {
      reads.push(url.pathname);
      return Response.json({ status: 1, error_code: 0, data: { song_list: [] } });
    },
  });
  const body = { platform: 'kugou', action: 'daily' };
  assert.equal((await getMusicHomeContent(registry, body)).source, 'kugou');
  await assert.rejects(getMusicHomeContent(registry, { ...body, action: 'recent' }), { statusCode: 501 });
  await assert.rejects(writeMusicPlaylistTracks(registry, { ...body, tracks: [TRACK] }, 'add'), { statusCode: 501 });
  assert.equal(reads.length, 1);
});
