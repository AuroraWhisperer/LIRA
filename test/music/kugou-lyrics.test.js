'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { deflateSync } = require('node:zlib');
const { createKugouLyricsAdapter } = require('../../src/music/providers/kugou-lyrics');
const { buildMusicRuntime } = require('../../src/server/music-runtime');

const HASH = 'AB'.repeat(16);
const OTHER = '23'.repeat(16);
const title = 'Meter Fixture (Live)';
const artists = ['North & West Fixture', 'South Fixture'];
const track = { source: 'kugou', sourceTrackId: HASH, title, artists, durationMs: 181000 };

function song(overrides) {
  return { FileHash: HASH, SongName: title, SingerName: artists.join('、'), Duration: 181, ...overrides };
}

function catalogue(...songs) {
  return { status: 1, error_code: 0, data: { lists: songs } };
}

function candidate(overrides) {
  return { song: title, singer: artists.join('、'), duration: 181981, id: '17', accesskey: 'fixture-key', ...overrides };
}

function lyricSearch(...candidates) {
  return { status: 200, errcode: 200, candidates };
}

function lrcDownload(overrides) {
  const fixture = '[00:00.00]Marker zero\n[00:02.37][00:05.125]Marker repeat';
  return { status: 200, error_code: 0, fmt: 'lrc', id: 17, content: Buffer.from(fixture).toString('base64'), ...overrides };
}

const KRC_FIXTURE = '[0,1800]<0,350,0>Marker <750,800,0>zero\n' +
  '[2370,920]<130,200,0>Marker<330,0,0> <540,250,0>repeat\n[4000,0]<0,0,0>\n[5125,300]Untimed credit';

function download(overrides, fixture = KRC_FIXTURE) {
  const mask = Buffer.from('404761775e3274475136312dced26e69', 'hex');
  const payload = deflateSync(Buffer.from(fixture)).map((byte, i) => byte ^ mask[i % mask.length]);
  const content = Buffer.concat([Buffer.from('krc1'), payload]).toString('base64');
  return { status: 200, error_code: 0, fmt: 'krc', id: 17, content, ...overrides };
}

function upstream(...replies) {
  const calls = [];
  return {
    calls,
    async fetchImpl(url, options) {
      calls.push(url);
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      assert.ok(replies.length, `Unexpected request to ${url.pathname}`);
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply instanceof Response ? reply : Response.json(reply);
    },
  };
}

async function runtimeCapture(t, fetchImpl) {
  t.mock.method(globalThis, 'fetch', fetchImpl);
  let sample;
  const runtime = buildMusicRuntime({
    dataDir: {}, settingsStore: { getSettings: () => ({}) }, webSocketHub: { broadcast() {} },
    runtimeOptions: {
      qqClientPlatform: 'linux', neteaseClientPlatform: 'linux', weSingPlatform: 'linux', kugouClientPlatform: 'win32',
      kugouClientMonitorFactory(send) { sample = send; return { start() {}, stop() {} }; },
    },
  });
  t.after(() => runtime.stop());
  runtime.setMusicRegistry({ fetchImpl });
  await runtime.start();
  const paused = { detected: true, title, artists, durationMs: track.durationMs, positionMs: 0,
    playbackStatus: 'Paused', timelineUpdatedAt: Date.now() };
  return { runtime, sample, paused };
}

test('server resolver identifies the version, checks hash-scoped credits and preserves native KRC word times', async () => {
  const { calls, fetchImpl } = upstream(
    catalogue(
      song({ FileHash: OTHER, SongName: 'Meter Fixture' }),
      song({ FileHash: '34'.repeat(16), Singers: [{ name: artists[0] }] }),
      song({ FileHash: '45'.repeat(16), Duration: 153 }),
      song({ FileHash: OTHER, Duration: 150, Grp: [
        song({ FileHash: HASH.toLowerCase(), SongName: 'Meter Fixture', Suffix: '(Live)',
          AlbumImage: 'http://imge.kugou.com/album/{size}/fixture.jpg' }), song(),
      ] }),
    ),
    lyricSearch(candidate({ id: '12', hash: OTHER }), candidate({ id: '13', song: 'Different Fixture' }),
      candidate({ id: '14', singer: artists[0] }), candidate({ id: '15', duration: 179100 }),
      candidate({ id: '16', accesskey: '' }), candidate(), candidate({ id: '18' })),
    download(),
  );
  const { resolveExternalLyrics: resolve } = createKugouLyricsAdapter({ fetchImpl });
  const result = await resolve({ title: 'meter fixture（Live）', artists: ['South Fixture / North & West Fixture'], durationMs: 181980 });
  assert.equal(result.source, 'kugou');
  assert.equal(result.sourceTrackId, HASH);
  assert.equal(result.title, title);
  assert.deepEqual(result.artists, artists);
  assert.equal(result.durationMs, 181980);
  assert.equal(result.coverUrl, 'https://imge.kugou.com/album/400/fixture.jpg');
  assert.deepEqual(result.lines.map(line => [line.startMs, line.endMs, line.words.length]), [
    [0, 1800, 2], [2370, 3290, 3], [5125, 5425, 0],
  ]);
  assert.deepEqual(result.lines[1].words, [
    { text: 'Marker', startMs: 2500, endMs: 2700 }, { text: ' ', startMs: 2700, endMs: 2700 },
    { text: 'repeat', startMs: 2910, endMs: 3160 },
  ]);
  assert.deepEqual(calls.map(url => url.origin + url.pathname), [
    'https://songsearch.kugou.com/song_search_v2', 'https://lyrics.kugou.com/search', 'https://lyrics.kugou.com/download',
  ]);
  assert.equal(calls[1].searchParams.get('hash'), HASH);
  assert.ok(!calls[1].searchParams.get('keyword'));
  const grant = calls[2].searchParams;
  assert.equal(grant.get('id'), '17');
  assert.equal(grant.get('accesskey'), 'fixture-key');
  assert.equal(grant.get('fmt'), 'krc');
});

test('hash-scoped lyric credits may omit the recording version but cannot name a different version', async () => {
  const { fetchImpl, calls } = upstream(lyricSearch(
    candidate({ id: '12', song: 'Meter Fixture (Remix)' }),
    candidate({ id: '13', song: 'Meter Fixture', hash: OTHER }),
    candidate({ song: 'Meter Fixture' }),
  ), download());
  const result = await createKugouLyricsAdapter({ fetchImpl }).getLyrics(track);
  assert.ok(result.lines.length);
  assert.equal(calls[0].searchParams.get('hash'), HASH);
  assert.equal(calls[1].searchParams.get('id'), '17');
});

test('built-in filename titles can match lyric credits without the audio extension', async () => {
  const { fetchImpl } = upstream(lyricSearch(candidate({ song: 'Meter Fixture' })), download());
  const result = await createKugouLyricsAdapter({ fetchImpl }).getLyrics({
    ...track, title: 'Meter Fixture.mp3',
  });
  assert.ok(result.lines.length, 'a filename extension must not reject lyrics for the same recording');
});

test('a temporary KRC failure falls back to native LRC anchors and allows a fresh word lookup', async () => {
  const { calls, fetchImpl } = upstream(lyricSearch(candidate()), new Response('', { status: 503 }), lrcDownload(),
    lyricSearch(candidate()), download());
  const adapter = createKugouLyricsAdapter({ fetchImpl });
  const fallback = await adapter.getLyrics(track);
  assert.equal(fallback.retryable, true);
  assert.deepEqual(fallback.lines.map(line => [line.startMs, line.endMs, line.words.length]), [
    [0, 2370, 0], [2370, 5125, 0], [5125, undefined, 0],
  ]);
  assert.ok((await adapter.getLyrics(track)).lines[1].words.length);
  assert.deepEqual(calls.filter(url => url.pathname === '/download').map(url => url.searchParams.get('fmt')), ['krc', 'lrc', 'krc']);
});

test('public catalogue bounds each search and only exposes tracks with a recording hash', async () => {
  const { fetchImpl, calls } = upstream(catalogue(
    song({ FileHash: '', ID: '123', HQFileHash: OTHER }),
    song({ FileHash: HASH.toLowerCase(), AlbumID: '41', AlbumName: 'Synthetic album' }), song(),
  ));
  const tracks = await createKugouLyricsAdapter({ fetchImpl }).searchTracks(title, { limit: 500 });
  assert.deepEqual(tracks.map(item => item.id), [`kugou:${HASH}`]);
  assert.equal(tracks[0].durationMs, 181000);
  assert.equal(tracks[0].playable, false);
  assert.equal(tracks[0].album, 'Synthetic album');
  assert.ok(Number(calls[0].searchParams.get('pagesize')) <= 30);
  assert.equal(calls.length, 1);
});

test('uncertain external identity stops before lyric lookup', async () => {
  const fillers = Array.from({ length: 21 }, (_, i) => song({ FileHash: i.toString(16).padStart(32, '0'), Duration: 150 }));
  const { fetchImpl, calls } = upstream(catalogue(song(),
    song({ FileHash: OTHER, Duration: 150, Grp: [...fillers, song({ FileHash: OTHER, Duration: 182 })] })),
    catalogue(song({ Duration: 150 }), song({ FileHash: OTHER, SongName: 'Meter Fixture (Remix)' })),
    lyricSearch(candidate()), download());
  const { resolveExternalLyrics: resolve } = createKugouLyricsAdapter({ fetchImpl });
  assert.equal(await resolve({ title, artists, durationMs: 181000 }), null);
  assert.equal(await resolve({ title, artists, durationMs: 181000 }), null);
  assert.equal(await resolve({ title }), null);
  assert.equal(await resolve({ title, artists, sourceTrackId: '123' }), null);
  assert.deepEqual(calls.map(url => url.pathname), ['/song_search_v2', '/song_search_v2']);
  const exact = await resolve({ title, artists, durationMs: 181000, sourceTrackId: HASH });
  assert.ok(exact.lines.length, 'the actual client hash resolves even when title-based catalogue matching is ambiguous');
  assert.deepEqual(calls.slice(2).map(url => url.pathname), ['/search', '/download']);
});

test('external identity requires a complete catalogue page before accepting its one matching hash', async () => {
  const full = catalogue(song(), ...Array.from({ length: 19 }, () => song({ FileHash: OTHER, Duration: 150 })));
  const short = catalogue(song());
  short.data.total = 21;
  const complete = { ...full, data: { ...full.data, total: 20 } };
  const { fetchImpl, calls } = upstream(full, short, complete, lyricSearch(candidate()), download());
  const adapter = createKugouLyricsAdapter({ fetchImpl });
  const metadata = { title, artists, durationMs: 181000 };
  assert.equal(await adapter.resolveExternalLyrics(metadata), null);
  assert.equal(await adapter.resolveExternalLyrics(metadata), null);
  assert.deepEqual(calls.map(url => url.pathname), ['/song_search_v2', '/song_search_v2']);
  assert.equal((await adapter.resolveExternalLyrics(metadata)).sourceTrackId, HASH);
});

test('the exact client hash survives preview duration and display-credit differences', async () => {
  const result = lyricSearch(candidate({ id: 'other-track', hash: OTHER }), candidate({ hash: HASH, singer: 'Canonical artist' }));
  const { fetchImpl, calls } = upstream(result, result, download());
  const adapter = createKugouLyricsAdapter({ fetchImpl });
  const lyrics = await adapter.resolveExternalLyrics({ ...track, artists: ['Display alias'], durationMs: 60000 });
  assert.ok(lyrics.lines.length);
  assert.deepEqual(calls.map(url => url.pathname), ['/search', '/search', '/download']);
  assert.ok(calls.filter(url => url.pathname === '/search').every(url => url.searchParams.get('hash') === HASH));
  assert.equal(calls.at(-1).searchParams.get('id'), '17');
});

test('external resolution completes a catalogue beyond 400 rows and checks its last recording for ambiguity', async () => {
  const rowMetadata = 'x'.repeat(3 * 1024);
  const rows = Array.from({ length: 408 }, (_, i) => song({
    FileHash: i.toString(16).padStart(32, '0'), SongName: 'Meter Fixture (Remix)', TagContent: rowMetadata,
  }));
  rows[0] = song();
  const { fetchImpl, calls } = upstream(lyricSearch(candidate()), download());
  const pages = [];
  const adapter = createKugouLyricsAdapter({ fetchImpl(url, options) {
    if (url.pathname !== '/song_search_v2') return fetchImpl(url, options);
    const pageSize = Number(url.searchParams.get('pagesize'));
    const page = Number(url.searchParams.get('page'));
    pages.push([page, pageSize]);
    const offset = (page - 1) * pageSize;
    return Response.json({ status: 1, error_code: 0, data: { total: rows.length, lists: rows.slice(offset, offset + pageSize) } });
  } });
  const resolve = () => adapter.resolveExternalLyrics({ title, artists, durationMs: 181000 });
  assert.equal((await resolve())?.sourceTrackId, HASH);
  assert.deepEqual(pages, [[1, 400], [21, 20]]);
  assert.equal((await resolve())?.sourceTrackId, HASH);
  assert.equal(calls.length, 2, 'the warm recording reuses its lyrics');
  rows[rows.length - 1] = song({ FileHash: OTHER });
  assert.equal(await resolve(), null);
  assert.equal(calls.length, 2, 'ambiguity on the last page prevents a lyric lookup');
});

test('external catalogue continuation rejects incomplete or changing totals and keeps a total byte budget', async () => {
  const first = catalogue(...Array.from({ length: 400 }, () => song()));
  first.data.total = 408;
  const last = catalogue(...Array.from({ length: 8 }, () => song()));
  last.data.total = 408;
  const oversized = { ...last, padding: 'x'.repeat(1500 * 1024) };
  const { fetchImpl, calls } = upstream(
    first, { ...last, data: { ...last.data, total: 409 } },
    first, { ...last, data: { ...last.data, lists: [song()] } },
    first, oversized, { ...first, data: { ...first.data, total: 501 } },
  );
  const adapter = createKugouLyricsAdapter({ fetchImpl });
  const resolve = () => adapter.resolveExternalLyrics({ title, artists, durationMs: 181000 });
  assert.equal(await resolve(), null);
  assert.equal(await resolve(), null);
  await assert.rejects(resolve(), { code: 'MUSIC_RESPONSE_TOO_LARGE' });
  assert.equal(await resolve(), null);
  assert.equal(calls.length, 7, 'a catalogue above the row budget does not continue');
});

test('cancelling a catalogue continuation prevents further pages or lyrics and permits a clean retry', async () => {
  const owner = new AbortController();
  const first = { ...catalogue(), data: { total: 408, lists: Array.from({ length: 400 }, () => song()) } };
  const calls = [];
  const { fetchImpl } = upstream(first, catalogue(song()), lyricSearch(candidate()), download());
  const adapter = createKugouLyricsAdapter({ fetchImpl(url, options) {
    calls.push(url.pathname);
    if (url.searchParams.get('page') === '21') {
      owner.abort();
      return Response.json(catalogue());
    }
    return fetchImpl(url, options);
  } });
  const metadata = { title, artists, durationMs: 181000 };
  await assert.rejects(adapter.resolveExternalLyrics(metadata, owner.signal), { name: 'AbortError' });
  assert.deepEqual(calls, ['/song_search_v2', '/song_search_v2']);
  assert.equal((await adapter.resolveExternalLyrics(metadata)).sourceTrackId, HASH);
});

test('internal and external hash reads share a positive result and retry an empty result', async () => {
  const { fetchImpl, calls } = upstream(lyricSearch(), lyricSearch(candidate()), download(), lyricSearch(candidate()));
  const adapter = createKugouLyricsAdapter({ fetchImpl });
  assert.deepEqual((await adapter.resolveExternalLyrics(track)).lines, []);
  assert.deepEqual(calls.map(url => url.pathname), ['/search']);
  const [internal, external] = await Promise.all([adapter.getLyrics(track), adapter.resolveExternalLyrics(track)]);
  internal.lines[0].text = 'Mutated by caller';
  assert.equal(external.lines[0].text, 'Marker zero');
  const warm = await adapter.getLyrics({ ...track, sourceTrackId: HASH.toLowerCase() });
  assert.equal(warm.lines[0].text, 'Marker zero');
  assert.deepEqual(calls.map(url => url.pathname), ['/search', '/search', '/download']);
  const conflict = await adapter.getLyrics({ ...track, title: 'Meter Fixture (Remix)' });
  assert.deepEqual(conflict.lines, []);
  assert.equal(calls.length, 4);
});

test('the music runtime uses the client hash to reuse built-in lyrics without a catalogue search', async t => {
  const calls = [];
  const replies = { '/search': lyricSearch(candidate()), '/download': download(), '/song_search_v2': catalogue(song()) };
  const { runtime, sample, paused } = await runtimeCapture(t, url => {
    calls.push(url.pathname);
    return Response.json(replies[url.pathname]);
  });
  const read = () => runtime.lyricsService.getMusicTrackLyrics(runtime.getMusicRegistry(), { track });
  await read();
  const warm = await read();

  sample({ ...paused, sourceTrackId: HASH });
  sample({ ...paused, sourceTrackId: HASH });
  await new Promise(setImmediate);
  assert.equal(runtime.getLyricState().lineText, warm.lines[0].text);
  assert.equal(runtime.getLyricState().words[1].startMs, 750);
  assert.equal(runtime.getLyricTimeline().lines[1].words[2].endMs, 3160);
  assert.deepEqual(calls, ['/search', '/download']);
});

test('an external retry reuses the concurrent built-in result after its own lookup was cancelled', async t => {
  const held = Promise.withResolvers();
  const searches = [];
  const paths = [];
  const { runtime, sample, paused } = await runtimeCapture(t, (url, { signal }) => {
    paths.push(url.pathname);
    if (url.pathname === '/song_search_v2') return Response.json(catalogue(song()));
    if (url.pathname === '/download') return Response.json(download());
    assert.equal(url.pathname, '/search');
    searches.push(signal);
    return held.promise.then(() => Response.json(lyricSearch(candidate())));
  });
  t.after(() => held.resolve());
  const internal = runtime.lyricsService.getMusicTrackLyrics(runtime.getMusicRegistry(), { track });
  await new Promise(setImmediate);
  sample(paused);
  sample(paused);
  await new Promise(setImmediate);
  assert.equal(searches.length, 2);
  sample({ detected: false });
  assert.equal(searches[1].aborted, true);
  assert.equal(searches[0].aborted, false);
  held.resolve();
  assert.equal((await internal).lines[0].text, 'Marker zero');

  sample(paused);
  sample(paused);
  await new Promise(setImmediate);
  assert.equal(runtime.getLyricState().lineText, 'Marker zero');
  assert.deepEqual(paths, ['/search', '/song_search_v2', '/search', '/download', '/song_search_v2']);
});

test('a late result for another recording cannot evict the recording reselected from cache', async () => {
  const held = Promise.withResolvers();
  const hashes = [];
  const adapter = createKugouLyricsAdapter({ async fetchImpl(url) {
    if (url.pathname === '/download') return Response.json(download());
    const hash = url.searchParams.get('hash');
    hashes.push(hash);
    if (hash === OTHER) await held.promise;
    return Response.json(lyricSearch(candidate({ hash })));
  } });
  await adapter.getLyrics(track);
  const other = adapter.getLyrics({ ...track, sourceTrackId: OTHER });
  await adapter.getLyrics(track);
  held.resolve();
  assert.equal((await other).sourceTrackId, OTHER);
  assert.equal((await adapter.getLyrics(track)).sourceTrackId, HASH);
  assert.deepEqual(hashes, [HASH, OTHER]);
});

test('transport, business and wrong-format responses reject and remain retryable', async () => {
  const offline = new TypeError('fixture offline');
  const { fetchImpl, calls } = upstream(
    offline,
    new Response('', { status: 503 }),
    { status: 200, errcode: 403, candidates: [] },
    lyricSearch(candidate()), download({ id: 18 }), lrcDownload({ fmt: 'krc' }),
    lyricSearch(candidate()), download({ content: 'invalid base64!' }), lrcDownload({ content: 'invalid base64!' }),
    lyricSearch(candidate()), download(),
  );
  const read = () => adapter.getLyrics(track);
  const adapter = createKugouLyricsAdapter({ fetchImpl });
  await assert.rejects(read, error => error === offline);
  for (let i = 0; i < 4; i++) await assert.rejects(read, { statusCode: 502 });
  assert.equal((await read()).lines.length, 3);
  assert.equal(calls.length, 11);
});

test('a compressed KRC cannot expand past the lyric response limit', async () => {
  const { fetchImpl } = upstream(lyricSearch(candidate()), download({}, 'x'.repeat(1024 * 1024 + 1)));
  await assert.rejects(createKugouLyricsAdapter({ fetchImpl }).getLyrics(track), { code: 'MUSIC_RESPONSE_TOO_LARGE' });
});

test('catalogue errors and oversized responses are distinct from an empty search', async () => {
  const { fetchImpl } = upstream(catalogue(), { status: 1, error_code: 0, data: {} },
    new Response('', { headers: { 'content-length': 2 * 1024 * 1024 } }));
  const { resolveExternalLyrics: resolve } = createKugouLyricsAdapter({ fetchImpl });
  assert.equal(await resolve({ title, artists }), null);
  await assert.rejects(resolve({ title, artists }), { statusCode: 502 });
  await assert.rejects(resolve({ title, artists }), { code: 'MUSIC_RESPONSE_TOO_LARGE' });
});

test('a cancelled hash read cannot claim a retry or download from a late search body', async () => {
  const body = Promise.withResolvers();
  const reading = Promise.withResolvers();
  const { calls, fetchImpl } = upstream(lyricSearch(candidate()), download());
  let oldRequest = true;
  const adapter = createKugouLyricsAdapter({ fetchImpl(url, options) {
    if (!oldRequest) return fetchImpl(url, options);
    oldRequest = false;
    return { ok: true, text() { reading.resolve(); return body.promise; } };
  } });
  const owner = new AbortController();
  const old = adapter.getLyrics(track, owner.signal);
  await reading.promise;
  owner.abort();
  const retry = adapter.getLyrics(track, new AbortController().signal);
  body.resolve(JSON.stringify(lyricSearch(candidate({ id: '21' }))));
  const [, result] = await Promise.all([assert.rejects(old, { name: 'AbortError' }), retry]);
  assert.equal(result.lines[0].text, 'Marker zero');
  await assert.rejects(adapter.getLyrics(track, owner.signal), { name: 'AbortError' });
  assert.equal((await adapter.getLyrics(track)).lines.length, 3);
  assert.deepEqual(calls.map(url => url.pathname), ['/search', '/download']);
});

for (const [action, stage] of [['switch', '/song_search_v2'], ['refresh', '/search'], ['stop', '/download']]) {
  test(`KuGou capture ${action} aborts the active ${stage} fetch and discards its late response`, async (t) => {
    const started = Promise.withResolvers();
    const held = Promise.withResolvers();
    const replies = { '/song_search_v2': catalogue(song()), '/search': lyricSearch(candidate()), '/download': download() };
    const paths = [];
    const { runtime, sample, paused } = await runtimeCapture(t, (url, { signal }) => {
      paths.push(url.pathname);
      if (url.pathname !== stage) return Response.json(replies[url.pathname]);
      started.resolve(signal);
      return held.promise;
    });
    t.after(() => held.resolve(Response.json(replies[stage])));
    sample(paused);
    sample(paused);
    const signal = await started.promise;
    const before = paths.length;
    if (action === 'switch') sample({ ...paused, title: 'Next recording' });
    else if (action === 'refresh') await runtime.refreshLyricSource('kugou-client');
    else runtime.stop();
    assert.equal(signal.aborted, true);
    held.resolve(Response.json(replies[stage]));
    await new Promise(setImmediate);
    assert.equal(paths.length, before);
    assert.deepEqual(runtime.getLyricTimeline().lines, []);
  });
}
