'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports, response } = require('../helpers/frontend-modules');

const ROOT_DIR = path.join(__dirname, '../..');

test('match diagnosis uses import platform priority and fallback without scoring empty searches', async (t) => {
  for (const scenario of [
    { title: 'current song wins over selected tab', current: 'qq', selected: 'netease', qq: 95, netease: 99, searched: ['qq'], chosen: 'qq' },
    { title: 'secondary platform can auto accept', current: 'qq', selected: 'qq', qq: 60, netease: 95, searched: ['qq', 'netease'], chosen: 'netease' },
    { title: 'highest score wins when both need confirmation', current: 'local', selected: 'netease', qq: 70, netease: 60, searched: ['netease', 'qq'], chosen: 'qq' },
    { title: 'equal fallback scores preserve priority', current: 'qq', selected: 'netease', qq: 60, netease: 60, searched: ['qq', 'netease'], chosen: 'qq' },
    { title: 'empty platforms explain no candidates', selected: 'netease', searched: ['netease', 'qq'] },
    { title: 'failed first platform continues to fallback', selected: 'qq', qq: 'error', netease: 95, searched: ['qq', 'netease'], chosen: 'netease' },
    { title: 'selecting KuGou keeps a tentative match on KuGou', current: 'qq', selected: 'kugou', kugou: 60, searched: ['kugou'], chosen: 'kugou' },
    { title: 'a current KuGou song keeps an empty search on KuGou', current: 'kugou', selected: 'netease', searched: ['kugou'] },
    { title: 'explicit NetEase overrides a KuGou song and still falls back to QQ', current: 'kugou', selected: 'kugou', importPlatform: 'netease', qq: 95, searched: ['netease', 'qq'], chosen: 'qq' },
    { title: 'explicit KuGou only searches KuGou', current: 'qq', selected: 'netease', importPlatform: 'kugou', searched: ['kugou'] },
    { title: 'WeSing with no online selection yet starts on QQ', selected: 'wesing', qq: 95, searched: ['qq'], chosen: 'qq' },
  ]) await t.test(scenario.title, async () => {
    const calls = [];
    const { MatchService } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/services/match-service.js'), {
      fetch: async (url, options) => {
        const body = JSON.parse(options.body);
        calls.push({ url, body });
        const platform = body.platform || body.candidates[0].source;
        const score = scenario[platform];
        if (score === 'error') throw new Error('模拟连接失败');
        return response({ ok: true, data: url.endsWith('/search') ? { tracks: score
          ? [{ id: `${platform}:song`, title: '候选歌', artists: ['歌手'], source: platform }] : [] }
          : { results: [{ track: body.candidates[0], score, autoAccept: score >= 90, reasons: ['歌手一致'] }] } });
      },
    });
    const service = new MatchService({ state: { current: { source: scenario.current }, selectedSource: scenario.selected,
      importPlatform: scenario.importPlatform }, readJsonResponse: (r) => r.payload });
    const diagnosis = await service.testMatch('歌名', '歌手', 180000);
    assert.deepEqual(calls.filter(({ url }) => url.endsWith('/search')).map(({ body }) => body.platform), scenario.searched);
    if (scenario.searched.includes('kugou')) assert.match(diagnosis.searchSummary, /酷狗音乐/);
    assert.equal(calls[0].body.keyword, '歌名 歌手');
    for (const { body } of calls.filter(({ url }) => url.endsWith('/match-track'))) {
      assert.equal(body.durationMs, 180000);
      assert.equal(body.candidates.length, 1);
    }
    if (scenario.chosen) {
      assert.equal(diagnosis.results[0].track.source, scenario.chosen);
      assert.equal(diagnosis.results[0].score, scenario[scenario.chosen]);
    } else {
      assert.equal(diagnosis.results.length, 0);
      assert.equal(calls.length, scenario.searched.length, 'empty search results are not sent for scoring');
    }
  });
});

test('song import filters handled request IDs before the batch limit and keeps later requests reachable', async () => {
  const { ImportService } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/services/import-service.js'));
  const matchedIds = [];
  const service = new ImportService({
    matchService: {
      async matchQueueItem(item) {
        matchedIds.push(item.id);
        return { autoAccept: true, track: { id: 'same-song', title: '同一首歌' } };
      },
    },
  });
  const items = Array.from({ length: 31 }, (_, index) => ({ id: index + 1, created_at: '2026-10-08T09:00:00Z' }));
  service.fetchSongQueue = async () => ({ items: [...items, items[30]] });
  const first = await service.importFromSongQueue({ maxItems: 30 });
  assert.equal(first.imported, 30);
  const second = await service.importFromSongQueue({ maxItems: 30, importedRequestKeys: first.importedRequestKeys });
  assert.equal(second.imported, 1);
  assert.equal(second.tracks[0].songRequestKey, JSON.stringify(['31', items[30].created_at]));
  const third = await service.importFromSongQueue({ maxItems: 30, importedRequestKeys: second.importedRequestKeys });
  assert.equal(third.imported, 0);
  assert.deepEqual(matchedIds, items.map((item) => item.id));
});

test('song import retries failed matches and distinguishes reused numeric IDs by creation time', async () => {
  const { ImportService } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/services/import-service.js'));
  let failed = true;
  let createdAt = '2026-10-08T09:00:00Z';
  const service = new ImportService({
    matchService: {
      async matchQueueItem() { return failed ? null : { autoAccept: true, track: { id: 'same-song' } }; },
    },
  });
  service.fetchSongQueue = async () => ({ items: [{ id: 1, created_at: createdAt }] });
  const first = await service.importFromSongQueue();
  assert.equal(first.skipped, 1);
  assert.equal(first.importedRequestKeys.length, 0);
  failed = false;
  const retry = await service.importFromSongQueue({ importedRequestKeys: first.importedRequestKeys });
  assert.equal(retry.imported, 1);
  const duplicate = await service.importFromSongQueue({ importedRequestKeys: retry.importedRequestKeys });
  assert.equal(duplicate.imported, 0);
  createdAt = '2026-10-09T09:00:00Z';
  const afterClear = await service.importFromSongQueue({ importedRequestKeys: retry.importedRequestKeys });
  assert.equal(afterClear.imported, 1);
  assert.equal(afterClear.importedRequestKeys.length, 1, 'keys for requests no longer active are pruned');
  assert.notEqual(afterClear.importedRequestKeys[0], retry.importedRequestKeys[0]);
});

test('song import serves the unattempted tail first and rotates retries through the remaining slots', async () => {
  const { ImportService } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/services/import-service.js'));
  const attempts = [];
  const service = new ImportService({ matchService: { async matchQueueItem({ id }) {
    attempts.push(id);
    return id === 31 ? { autoAccept: true, track: { id: 'tail' } } : null;
  } } });
  service.fetchSongQueue = async () => ({ items: Array.from({ length: 31 }, (_, i) => ({ id: i + 1 })) });
  const first = await service.importFromSongQueue();
  const firstIds = Array.from({ length: 30 }, (_, i) => i + 1);
  assert.deepEqual(attempts, firstIds);
  attempts.length = 0;
  const second = await service.importFromSongQueue({ importedRequestKeys: first.importedRequestKeys });
  assert.deepEqual(Array.from(second.tracks, (track) => track.id), ['tail']);
  assert.deepEqual(attempts, [31, ...firstIds.slice(0, 29)]);
  attempts.length = 0;
  await service.importFromSongQueue({ importedRequestKeys: second.importedRequestKeys });
  assert.deepEqual(attempts, [30, ...firstIds.slice(0, 29)]);
});

test('song import retries a temporary failure once per batch while new requests keep arriving', async () => {
  const { ImportService } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/services/import-service.js'));
  const attempts = [];
  const items = [];
  const service = new ImportService({ matchService: { async matchQueueItem({ id }) {
    attempts.push(id);
    return id === 1 && items.length < 4 ? null : { autoAccept: true, track: { id } };
  } } });
  service.fetchSongQueue = async () => ({ items: [...items, items[0]] });
  let importedRequestKeys = [];
  for (const [index, expected] of [[1], [2, 1], [3, 1], [4, 1], [5]].entries()) {
    items.push({ id: index + 1 });
    attempts.length = 0;
    ({ importedRequestKeys } = await service.importFromSongQueue({ importedRequestKeys }));
    assert.deepEqual(attempts, expected);
  }
  assert.equal(importedRequestKeys.length, 5);
});

test('a superseded diagnosis cannot replace the latest result or report a stale error', async () => {
  const requests = new Map();
  const node = { textContent: '' };
  const errors = [];
  let title;
  const { createMatchHandler } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/features/match-handler.js'), {
    document: { getElementById: () => node },
  });
  const handler = createMatchHandler({
    value: id => id === 'playbackMatchSong' ? title : '',
    matchService: { testMatch(name) {
      const gate = Promise.withResolvers();
      requests.set(name, gate);
      return gate.promise;
    } },
    renderPlaybackMatchResults: result => { node.textContent = result; },
    showError: error => errors.push(error.message),
  });
  const submit = name => { title = name; return handler.runPlaybackMatchTest(); };
  const a = submit('A'), b = submit('B'), c = submit('C');
  requests.get('C').resolve('C');
  await c;
  requests.get('B').reject(new Error('B'));
  requests.get('A').resolve('A');
  await Promise.all([a, b]);
  assert.equal(node.textContent, 'C');
  assert.deepEqual(errors, []);
  const latest = submit('D');
  requests.get('D').reject(new Error('D'));
  await latest;
  assert.equal(node.textContent, 'D');
  assert.deepEqual(errors, ['D']);
});

test('timed out queue reads restore the import control and leave request history available for retry', async () => {
  const button = { disabled: false, dataset: {} };
  const state = { importedSongRequestKeys: ['already-imported'], selectedSource: 'qq' };
  const errors = [];
  let failed = true;
  let inserted = 0;
  let saved = 0;
  const { ImportService } = await loadModuleExports(
    path.join(ROOT_DIR, 'public/js/playback/services/import-service.js'), {
      AbortSignal: {
        any: AbortSignal.any.bind(AbortSignal),
        timeout(ms) {
          assert.equal(ms, 10000);
          return AbortSignal.abort(new DOMException('Timed out', 'TimeoutError'));
        },
      },
      fetch: async (_url, options) => {
        assert.ok(options?.signal, 'queue reads must have a timeout');
        if (failed) options.signal.throwIfAborted();
        return response({ ok: true, data: { queue: { waiting: [{ id: 'new-request', song_name: '歌名' }] } } });
      },
    },
  );
  const { createImportHandler } = await loadModuleExports(
    path.join(ROOT_DIR, 'public/js/playback/features/import-handler.js'),
    { AbortController, document: { getElementById: () => button } },
  );
  const handler = createImportHandler({
    playbackState: state,
    importService: new ImportService({
      readJsonResponse: (r) => r.payload,
      matchService: { async matchQueueItem() { return { autoAccept: true, track: { id: 'new' } }; } },
    }),
    showError: (error) => errors.push(error.message),
    toast() {},
  });
  const callbacks = { insertPlaybackTracksNext: () => inserted++, savePlaybackState: () => saved++, renderPlayback() {} };
  await handler.importSongQueueToPlayback(callbacks);
  assert.equal(errors.length, 1);
  assert.equal(button.disabled, false);
  assert.deepEqual(state.importedSongRequestKeys, ['already-imported']);
  assert.equal(saved, 0);
  failed = false;
  await handler.importSongQueueToPlayback(callbacks);
  assert.equal(inserted, 1);
  assert.equal(saved, 1);
  assert.equal(button.disabled, false);
  assert.deepEqual(Array.from(state.importedSongRequestKeys), ['["new-request",""]']);
});

for (const stalledUrl of ['/api/music/search', '/api/music/match-track']) {
  test(`song matching times out ${stalledUrl} and continues with the fallback platform`, async () => {
    const controllers = [];
    const { MatchService } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/services/match-service.js'), {
      AbortSignal: {
        timeout(ms) {
          assert.equal(ms, 30000);
          const controller = new AbortController();
          controllers.push(controller);
          return controller.signal;
        },
      },
      fetch: async (url, options) => {
        const body = JSON.parse(options.body);
        const platform = body.platform || body.candidates[0].source;
        if (platform === 'qq' && url === stalledUrl) {
          assert.ok(options.signal, 'matching requests must have a timeout');
          return new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
            queueMicrotask(() => controllers[0].abort(new DOMException('Timed out', 'TimeoutError')));
          });
        }
        return response({ ok: true, data: url.endsWith('/search')
          ? { tracks: [{ id: platform, source: platform, title: '歌名' }] }
          : { results: [{ autoAccept: true, score: 100, track: body.candidates[0] }] } });
      },
    });
    const service = new MatchService({ readJsonResponse: (r) => r.payload });
    const matched = await service.matchQueueItem({ song_name: '歌名' }, ['qq', 'netease']);
    assert.equal(matched.track.source, 'netease');
    assert.equal(controllers.length, 2);
    assert.equal(controllers[0].signal.aborted, true);
  });
}

test('fullscreen trial lyrics highlight and seek within the playable excerpt', async () => {
  const audio = { currentTime: 2, duration: 30, paused: false };
  const { FullscreenPlayer } = await loadModuleExports(
    path.join(ROOT_DIR, 'public/js/playback/ui/fullscreen.js'),
    { document: { getElementById: () => audio } },
  );
  const player = new FullscreenPlayer();
  const seeks = [];
  player.setSeekCallback(time => { seeks.push(time); return true; });
  const lines = [{ startMs: 0, text: '开头' }, { startMs: 30000, text: '试听' }];
  const track = { playbackTrial: true, playbackTrialStartMs: 30000, lyrics: { lines } };
  player.lyricsContainer = { querySelectorAll: () => lines, classList: { toggle() {} }, addEventListener() {} };
  const highlighted = [];
  player.updateLyricHighlight = (index) => highlighted.push(index);
  player.scrollToActiveLyric = () => {};
  const clickLyric = (startMs) => player.handleLyricClick({
    target: { closest: () => ({ dataset: { lyricStartMs: String(startMs) } }) },
  });
  player.renderLyrics(track, audio);
  assert.equal(highlighted.at(-1), 1);
  clickLyric(35000);
  assert.equal(seeks.at(-1), 5);
  clickLyric(0);
  clickLyric(70000);
  assert.equal(seeks.length, 1, 'lyrics outside the excerpt do not request a seek');
  track.playbackTrial = false;
  audio.duration = 180;
  player.renderLyrics(track, audio);
  assert.equal(highlighted.at(-1), 0);
  clickLyric(35000);
  assert.equal(seeks.at(-1), 35);
});

test('fullscreen lyric lookup preserves boundaries and selects the last simultaneous line', async () => {
  const { FullscreenPlayer } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/ui/fullscreen.js'));
  const player = new FullscreenPlayer();
  const lines = [{ startMs: 1000 }, { startMs: 2000 }, { startMs: 2000 }, { startMs: 5000 }];
  assert.equal(player.findCurrentLyricIndex(lines, 999), -1);
  assert.equal(player.findCurrentLyricIndex(lines, 1000), 0);
  assert.equal(player.findCurrentLyricIndex(lines, 2000), 2);
  assert.equal(player.findCurrentLyricIndex(lines, 99999), 3);
  assert.equal(player.findCurrentLyricIndex([], 1000), -1);
});

test('fullscreen follows a short gap between media updates and leaves no wakeup on pause', async () => {
  const pending = new Map();
  let timer = 0;
  let wallTime = 1000;
  const { FullscreenPlayer } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/ui/fullscreen.js'), {
    Date: class extends Date { static now() { return wallTime; } },
    window: {
      setTimeout(callback, delay) { pending.set(++timer, { callback, delay }); return timer; },
      clearTimeout(id) { pending.delete(id); },
    },
  });
  const player = new FullscreenPlayer();
  player.fsEl = { classList: { contains: () => true } };
  player.lyricsContainer = { classList: { toggle() {} } };
  player.renderLyricLines = () => { player.lyricNodes = [{}, {}]; };
  player.updateLyricHighlight = () => {};
  player.scrollToActiveLyric = () => {};
  const track = { lyrics: { lines: [{ startMs: 0, endMs: 1000 }, { startMs: 1100 }] } };
  const audio = { currentTime: 0.15, paused: false, playbackRate: 2 };
  player.renderLyrics(track, audio);
  const firstTimer = timer;
  wallTime += 100;
  audio.currentTime += 0.2;
  player.renderLyrics(track, audio);
  assert.equal(timer, firstTimer, 'normal progress keeps the original cue');
  audio.currentTime = 0.95;
  player.renderLyrics(track, audio);
  const wake = pending.get(timer);
  assert.equal(pending.has(firstTimer), false, 'a time jump replaces the old deadline');
  assert.equal(wake.delay, 30);
  pending.delete(timer);
  audio.currentTime = 1.011;
  wake.callback();
  assert.equal(player.lastActiveLyricIndex, 1, 'the display can change without another timeupdate');
  audio.currentTime = 0.95;
  player.renderLyrics(track, audio);
  audio.paused = true;
  player.render(track, audio);
  assert.equal(pending.size, 0);
});

test('fullscreen lyric mode changes preserve paused current-line navigation and manual browsing', async () => {
  const audio = { paused: true, currentTime: 6 };
  const { FullscreenPlayer } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/ui/fullscreen.js'), {
    document: { getElementById: () => audio },
  });
  const player = new FullscreenPlayer();
  let rows = [];
  let scrollWrites = 0;
  player.lyricsContainer = {
    clientHeight: 200,
    classList: { toggle() {} },
    addEventListener() {},
    querySelectorAll: () => rows,
    querySelector: () => rows.find(row => row.active) || null,
    scrollTo({ top }) { this.scrollTop = top; },
    set scrollTop(value) { scrollWrites++; },
    set innerHTML(markup) {
      rows = [...markup.matchAll(/data-lyric-index="(\d+)"/g)].map(([, index]) => {
        const row = { index: Number(index), active: false, offsetTop: Number(index) * 300, clientHeight: 40 };
        row.classList = { toggle(name, value) { if (name === 'active') row.active = value; } };
        row.querySelector = () => null;
        return row;
      });
    },
  };
  const track = { lyrics: { lines: [
    { startMs: 0, text: 'First line', translation: '第一句', roma: 'dai ichi' },
    { startMs: 5000, text: 'Current line', translation: '当前句', roma: 'ima' },
  ] } };
  player.renderLyrics(track, audio);
  player._toggleLyricMode('trans');
  assert.equal(rows.find(row => row.active)?.index, 1);

  player.setManualBrowsing(true);
  scrollWrites = 0;
  player._toggleLyricMode('roma');
  assert.equal(rows.find(row => row.active)?.index, 1);
  assert.equal(scrollWrites, 0, 'changing lyric mode does not interrupt manual browsing');
  player.setManualBrowsing(false);
  player.scrollToActiveLyric();
  assert.equal(scrollWrites, 1, 'returning to the current line still has a highlighted row to locate');
});

test('reopening fullscreen refreshes same-track lyrics and seek times', async () => {
  const audio = { currentTime: 1.8, duration: 180, paused: false };
  const { FullscreenPlayer } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/ui/fullscreen.js'), {
    document: { getElementById: () => audio }, window: { setTimeout: () => 1, clearTimeout() {} },
  });
  const { createPlaybackStateActions } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/state/actions.js'));
  const player = new FullscreenPlayer();
  let seekTime;
  player.setSeekCallback(time => { seekTime = time; return true; });
  const state = { current: { id: 'qq:same-song', lyrics: { lines: [
    { startMs: 0, text: '旧歌词' }, { startMs: 5000, text: '旧第二句' },
  ] } }, history: [], displayHistory: [] };
  const actions = createPlaybackStateActions(state);
  let open = true;
  let rows = [];
  const listeners = new Map();
  player.fsEl = { classList: { contains: () => open } };
  player.scrollToActiveLyric = () => {};
  player.lyricsContainer = {
    classList: { toggle() {} },
    querySelectorAll: () => rows,
    addEventListener: (type, listener) => listeners.set(type, listener),
    set innerHTML(value) {
      const starts = [...value.matchAll(/data-lyric-start-ms="([^"]+)"/g)];
      rows = [...value.matchAll(/<span class="lyric-text">([^<]*)<\/span>/g)].map((match, index) => {
        return { textContent: match[1], dataset: { lyricStartMs: starts[index][1] }, classList: { toggle() {} } };
      });
    },
  };
  player.render(state.current, audio);
  const oldRow = rows[0];
  assert.equal(oldRow.textContent, '旧歌词');
  open = false;
  actions.beginTrack({ id: 'qq:same-song' });
  player.render(state.current, audio);
  actions.setLyrics('qq:same-song', { lines: [
    { startMs: 1500, text: '更新歌词' }, { startMs: 5500, text: '更新第二句' },
  ] });
  player.render(state.current, audio);
  open = true;
  player.render(state.current, audio);
  assert.deepEqual(rows.map(row => row.textContent), ['更新歌词', '更新第二句']);
  assert.notEqual(rows[0], oldRow);
  listeners.get('click')({ target: { closest: () => rows[0] } });
  assert.equal(seekTime, 1.5, 'the existing click handler reads the replacement lyric timestamp');
});

test('fullscreen lyrics escape lyric text without changing source data', async () => {
  const { FullscreenPlayer } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/ui/fullscreen.js'));
  const player = new FullscreenPlayer();
  player.lyricsContainer = { innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
  const line = {
    startMs: 1000,
    text: 'Cuz I’m on, don‘t stop, we＇re here. ‘你好’ “世界” <script>',
    translation: 'I’m here',
    roma: 'Don’t go',
  };
  const original = { ...line };
  player.lyricMode = 'trans';
  player.renderLyricLines([line]);
  assert.match(player.lyricsContainer.innerHTML, /&lt;script&gt;/);
  assert.doesNotMatch(player.lyricsContainer.innerHTML, /<script>/);
  assert.deepEqual(line, original);
});

test('the KuGou account can read liked songs and playlist tracks without a playlist write target', async () => {
  const recording = { source: 'kugou', sourceTrackId: '0123456789ABCDEF0123456789ABCDEF', title: '曲目' };
  const [{ HomeService }, { ContentLoader }, { canAddTrackToPlaylist }] = await loadModuleExports(
    ['services/home-service.js', 'content/loader.js', 'utils.js'].map(file => path.join(ROOT_DIR, 'public/js/playback', file)),
    {
      fetch: async (_url, options) => {
        const { platform, action } = JSON.parse(options.body);
        assert.equal(platform, 'kugou');
        const data = action === 'created-playlists' ? { playlists: [{ id: '42', title: '歌单' }] } : { tracks: [recording] };
        return Response.json({ ok: true, data });
      },
    },
  );
  const state = { selectedSource: 'kugou' };
  const home = new HomeService({ state, contentLoader: new ContentLoader({ state }) });
  await home.loadContent('liked');
  assert.equal(home.getPlaylistRemovalTarget('liked'), null);
  await home.loadContent('created-playlists');
  const { items } = await home.loadPlaylistTracks(0);
  assert.equal(items[0].sourceTrackId, recording.sourceTrackId);
  assert.equal(canAddTrackToPlaylist(items[0]), false);
  assert.equal(home.getPlaylistRemovalTarget('playlist-tracks'), null);
});

test('liked tracks continue past fifty full pages', async () => {
  let requestCount = 0;
  const { ContentLoader } = await loadModuleExports(
    path.join(ROOT_DIR, 'public', 'js', 'playback', 'content', 'loader.js'),
    {
      async fetch(_url, options) {
        const { offset } = JSON.parse(options.body);
        requestCount += 1;
        const tracks =
          offset < 5100
            ? Array.from({ length: 100 }, (_, index) => ({
                id: `track-${offset + index}`,
              }))
            : [];
        return response({ ok: true, data: { tracks } });
      },
    },
  );
  const loader = new ContentLoader({
    state: { selectedSource: 'qq' },
    readJsonResponse: async (result) => result.payload,
  });

  const result = await loader.loadHomeContent('liked');

  assert.equal(result.items.length, 5100);
  assert.equal(requestCount, 52);
});

test('liked tracks stop when a provider repeats a full page', async () => {
  let requestCount = 0;
  const repeatedTracks = Array.from({ length: 100 }, (_, index) => ({
    id: `track-${index}`,
  }));
  const { ContentLoader } = await loadModuleExports(
    path.join(ROOT_DIR, 'public', 'js', 'playback', 'content', 'loader.js'),
    {
      async fetch() {
        requestCount += 1;
        return response({ ok: true, data: { tracks: repeatedTracks } });
      },
    },
  );
  const loader = new ContentLoader({
    state: { selectedSource: 'qq' },
    readJsonResponse: async (result) => result.payload,
  });

  const result = await loader.loadHomeContent('liked');

  assert.equal(result.items.length, 100);
  assert.equal(requestCount, 2);
});

test('only the latest playback search updates state and renders', async () => {
  const pending = new Map();
  const renderedIds = [];
  let keyword = 'old';
  const document = {
    getElementById() {
      return { textContent: '' };
    },
  };
  const { SearchService } = await loadModuleExports(
    path.join(ROOT_DIR, 'public', 'js', 'playback', 'services', 'search-service.js'),
    {
      fetch(_url, options) {
        const request = JSON.parse(options.body);
        return new Promise((resolve) => pending.set(request.keyword, resolve));
      },
    },
  );
  const searchService = new SearchService({
    state: { selectedSource: 'test' },
    readJsonResponse: async (searchResponse) => searchResponse.payload,
  });
  const { createSearchHandler } = await loadModuleExports(
    path.join(ROOT_DIR, 'public', 'js', 'playback', 'features', 'search-handler.js'),
    { document },
  );
  const handler = createSearchHandler({
    playbackState: {},
    searchService,
    value(id) {
      return id === 'playbackSearchKeyword' ? keyword : '9';
    },
    toast() {},
    renderPlaybackSearchResults() {
      renderedIds.push(searchService.getResults()[0]?.id ?? '');
    },
  });

  const oldSearch = handler.runPlaybackSearch();
  keyword = 'new';
  const newSearch = handler.runPlaybackSearch();
  pending.get('new')(response({ ok: true, data: { tracks: [{ id: 'new-result' }] } }));
  await newSearch;
  pending.get('old')(response({ ok: true, data: { tracks: [{ id: 'old-result' }] } }));
  await oldSearch;

  assert.equal(searchService.getResults()[0]?.id, 'new-result');
  assert.deepEqual(renderedIds, ['new-result']);
});

test('an overlapping playback search shares its failure and retries after settlement', async () => {
  const requests = [];
  const errors = [];
  const { SearchService } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/playback/services/search-service.js'), {
    fetch() {
      const request = Promise.withResolvers();
      requests.push(request);
      return request.promise;
    },
  });
  const service = new SearchService({ state: { selectedSource: 'netease' },
    readJsonResponse: result => result.payload, onError: error => errors.push(error) });
  const first = service.search('song', 9);
  const duplicate = service.search(' song ', '9');
  assert.equal(requests.length, 1);
  const failure = new Error('offline');
  requests[0].reject(failure);
  await Promise.all([assert.rejects(first, failure), assert.rejects(duplicate, failure)]);
  assert.deepEqual(errors, [failure]);

  const retry = service.search('song', 9);
  requests[1].resolve(response({ ok: true, data: { tracks: [{ id: 'retry' }] } }));
  assert.equal((await retry)[0].id, 'retry');
});
