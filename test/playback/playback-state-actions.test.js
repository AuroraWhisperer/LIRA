'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');
const entry = (file) => path.join(__dirname, '../../public/js/playback', file);

test('resuming current audio reports playback failures and ignores interrupted play requests', async () => {
  const { createPlaybackControls } = await loadModuleExports(entry('features/playback-controls.js'));
  let failure;
  const errors = [];
  const audio = { src: 'blob:song', dataset: { trackId: 'song' }, paused: true, async play() { throw failure; } };
  const controls = createPlaybackControls({
    playbackState: { current: { id: 'song' }, selectedSource: 'qq' },
    getPlaybackAudio: () => audio, renderPlayback() {}, showError: (error) => errors.push(error),
  });
  for (failure of [Object.assign(new Error(), { name: 'AbortError' }), new Error('The play() request was interrupted')]) {
    await controls.togglePlayback();
  }
  assert.deepEqual(errors, []);
  failure = new Error('Output device denied playback');
  await controls.togglePlayback();
  assert.deepEqual(errors, [failure]);
});

test('a transient lyric failure finishes publication and the same track can retry, including a successful empty result', async () => {
  const { createPlaybackControls } = await loadModuleExports(entry('features/playback-controls.js'));
  const requests = [], publications = [];
  const { LyricService } = await loadModuleExports(entry('services/lyric-service.js'), {
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      if (url === '/api/music/lyrics') {
        requests.push(body.track.id);
        if (requests.length === 1) throw new Error('synthetic transient failure');
        const lines = body.track.id === 'verse' ? [{ startMs: 0, text: 'Recovered' }] : [];
        return Response.json({ ok: true, data: { lines } });
      }
      publications.push([url, body.status]);
      return Response.json({ ok: true, data: body });
    },
  });
  const service = new LyricService();
  const state = { selectedSource: 'qq', current: { id: 'verse', source: 'qq' } };
  let published;
  const controls = createPlaybackControls({
    playbackState: state, lyricService: service,
    renderPlayback() {},
    syncPlaybackLyricWindow() { published = service.syncWindow(state.current, null, true); },
  });
  const load = async () => { await controls.loadPlaybackLyrics(state.current); await published; };
  await service.syncWindow(state.current, null, true);
  await load();
  await load();
  await load();
  assert.deepEqual(requests, ['verse', 'verse']);
  assert.equal(state.current.lyrics.lines[0].text, 'Recovered');
  for (const path of ['/api/playback/lyric-timeline', '/api/playback/lyric-state']) {
    const statuses = publications.filter(([url]) => url === path).map(([, status]) => status);
    assert.deepEqual(statuses.slice(0, 3), ['loading', 'empty', 'ready']);
  }
  state.current = { id: 'instrumental', source: 'qq' };
  await load();
  await load();
  state.current = { id: 'file', source: 'local' };
  await load();
  assert.deepEqual(requests, ['verse', 'verse', 'instrumental']);
  assert.equal(publications.at(-1)[1], 'empty');
});

test('resuming audio after WeSing recovers interrupted lyrics once and publishes the current line', async () => {
  const { createPlaybackControls } = await loadModuleExports(entry('features/playback-controls.js'));
  const requests = [];
  let lastPublication;
  const { LyricService } = await loadModuleExports(entry('services/lyric-service.js'), {
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      if (url === '/api/music/lyrics') {
        const response = Promise.withResolvers();
        requests.push(response);
        return response.promise;
      }
      if (url === '/api/playback/lyric-state') lastPublication = body;
      return Response.json({ ok: true, data: body });
    },
  });
  const service = new LyricService();
  const state = { selectedSource: 'qq', current: { id: 'a', source: 'qq' } };
  const audio = { src: 'blob:a', dataset: { trackId: 'a' }, currentTime: 12, paused: false,
    pause() { this.paused = true; }, play() { this.paused = false; } };
  const controls = createPlaybackControls({
    playbackState: state, getPlaybackAudio: () => audio, lyricService: service,
    savePlaybackState() {}, renderPlayback() {}, showError: assert.fail,
    syncPlaybackLyricWindow: () => service.syncWindow(state.current, audio, true),
  });
  const suspend = () => {
    state.selectedSource = 'wesing';
    controls.suspendPlaybackForExternalSource();
  };
  const resume = async () => {
    state.selectedSource = 'qq';
    await controls.togglePlayback();
    assert.equal(audio.paused, false);
  };
  const lyrics = text => Response.json({ ok: true, data: { lines: [{ startMs: 10000, text }] } });
  const original = controls.loadPlaybackLyrics(state.current);
  suspend();
  requests[0].resolve(lyrics('Interrupted'));
  await original;
  assert.equal(state.current.lyrics, undefined);
  await resume();
  await controls.togglePlayback();
  await resume();
  assert.equal(requests.length, 2, 'resume shares the in-flight replacement');
  requests[1].resolve(lyrics('Recovered'));
  await new Promise(setImmediate);
  assert.equal(lastPublication.status, 'ready');
  assert.equal(lastPublication.lineText, 'Recovered');
  assert.equal(lastPublication.playing, true);
  suspend();
  await resume();
  assert.equal(requests.length, 2, 'ready lyrics survive the next round trip');
});

test('retrying available lyrics keeps them on failure and replaces them after recovery', async () => {
  let failed = true;
  const { LyricService } = await loadModuleExports(entry('services/lyric-service.js'), {
    fetch: async () => {
      if (failed) throw new Error('synthetic transient failure');
      return Response.json({ ok: true, data: { lines: [{ startMs: 0, text: 'Recovered lyric' }] } });
    },
  });
  const service = new LyricService();
  const lines = [{ startMs: 0, text: 'Available lyric' }];
  const track = { id: 'verse', source: 'qq', lyrics: { lines, retryable: true } };
  track.lyrics = await service.loadLyrics(track);
  assert.equal(track.lyrics.lines, lines);
  assert.equal(track.lyrics.retryable, true);
  failed = false;
  track.lyrics = await service.loadLyrics(track);
  assert.equal(track.lyrics.lines[0].text, 'Recovered lyric');
  assert.notEqual(track.lyrics.retryable, true);
});

test('late lyrics appear in the open player while audio remains paused', async () => {
  const { createPlaybackControls } = await loadModuleExports(entry('features/playback-controls.js'));
  const { FullscreenPlayer } = await loadModuleExports(entry('ui/fullscreen.js'));
  const player = new FullscreenPlayer();
  const audio = { paused: true, currentTime: 0 };
  const state = { selectedSource: 'qq', current: { id: 'verse', source: 'qq' } };
  const pending = Promise.withResolvers();
  player.fsEl = { classList: { contains: () => true } };
  player.scrollToActiveLyric = () => {};
  player.lyricsContainer = {
    innerHTML: '', classList: { toggle() {} },
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
  };
  const render = () => player.render(state.current, audio);
  const controls = createPlaybackControls({
    playbackState: state,
    lyricService: { loadLyrics: () => pending.promise },
    renderPlayback: render, syncPlaybackLyricWindow() {},
  });
  render();
  const loading = controls.loadPlaybackLyrics(state.current);
  pending.resolve({ lines: [{ startMs: 0, text: 'Late lyric' }] });
  await loading;
  assert.match(player.lyricsContainer.innerHTML, /Late lyric/);
});

test('lyric results retain their request generation when playback returns to the same song', async () => {
  const { createPlaybackControls } = await loadModuleExports(entry('features/playback-controls.js'));
  const { createPlaybackStateActions } = await loadModuleExports(entry('state/actions.js'));
  const { createInitialState } = await loadModuleExports(entry('state/manager.js'));
  const state = createInitialState();
  const requests = [];
  const publications = [];
  const controls = createPlaybackControls({
    playbackState: state,
    stateActions: createPlaybackStateActions(state),
    lyricService: { loadLyrics: track => new Promise(resolve => requests.push({ track, resolve })) },
    renderPlayback() {},
    syncPlaybackLyricWindow: () => publications.push(state.current.lyrics),
  });
  state.current = { id: 'a', source: 'qq' };
  const firstA = controls.loadPlaybackLyrics(state.current);
  controls.invalidatePlaybackRequests();
  state.current = { id: 'b', source: 'qq' };
  const oldB = controls.loadPlaybackLyrics(state.current);
  controls.invalidatePlaybackRequests();
  state.current = { id: 'a', source: 'qq' };
  const currentA = controls.loadPlaybackLyrics(state.current);
  const lyrics = { lines: [{ text: 'Current A' }] };
  requests[2].resolve(lyrics);
  await currentA;
  requests[0].resolve(null);
  requests[1].resolve({ lines: [{ text: 'Old B' }] });
  await Promise.all([firstA, oldB]);
  assert.equal(state.current.lyrics, lyrics);
  assert.deepEqual(publications, [lyrics]);
  const olderReload = controls.loadPlaybackLyrics(state.current);
  const newerReload = controls.loadPlaybackLyrics(state.current);
  const latest = { lines: [{ text: 'Refreshed A' }] };
  requests[4].resolve(latest);
  await newerReload;
  requests[3].resolve(null);
  await olderReload;
  assert.equal(state.current.lyrics, latest);
  assert.deepEqual(publications, [lyrics, latest]);
});

for (const failure of ['empty', 'error']) {
  test(`a failed track switch keeps the original pending lyric request (${failure})`, async () => {
    const { createPlaybackControls } = await loadModuleExports(entry('features/playback-controls.js'));
    const { createInitialState } = await loadModuleExports(entry('state/manager.js'));
    const state = createInitialState();
    state.current = { id: 'original', source: 'qq' };
    const lyrics = Promise.withResolvers();
    const publications = [];
    const controls = createPlaybackControls({
      playbackState: state, getPlaybackAudio: () => ({}),
      lyricService: { loadLyrics: () => lyrics.promise },
      streamService: { async getTrackUrl() {
        if (failure === 'error') throw new Error('unavailable');
        return '';
      } },
      renderPlayback() {}, showError() {},
      syncPlaybackLyricWindow: () => publications.push(state.current.lyrics),
    });
    const loading = controls.loadPlaybackLyrics(state.current);
    await controls.playPlaybackTrack({ id: 'next', source: 'qq' });
    const result = { lines: [{ startMs: 0, text: 'Original lyric' }] };
    lyrics.resolve(result);
    await loading;
    assert.equal(state.current.id, 'original');
    assert.equal(state.current.lyrics, result);
    assert.deepEqual(publications, [result]);
  });
}

for (const outcome of ['success', 'failure']) {
  test(`a ${outcome === 'success' ? 'successful' : 'failed'} quality switch retains the current lyric request`, async () => {
    const { createPlaybackControls } = await loadModuleExports(entry('features/playback-controls.js'));
    const { createInitialState } = await loadModuleExports(entry('state/manager.js'));
    const state = createInitialState();
    state.current = { id: 'a', source: 'qq', playbackQuality: 'standard' };
    if (outcome === 'success') state.current.lyrics = { lines: [{ text: 'Before refresh' }] };
    const lyricResponse = Promise.withResolvers();
    const streamResponse = Promise.withResolvers();
    const publications = [];
    let lyricRequests = 0;
    const audio = { currentTime: 6, paused: true, load() {}, addEventListener() {} };
    const controls = createPlaybackControls({
      playbackState: state,
      getPlaybackAudio: () => audio,
      lyricService: { loadLyrics() { lyricRequests++; return lyricResponse.promise; } },
      streamService: { async getTrackUrl(track) {
        await streamResponse.promise;
        track.playbackQuality = 'high';
        return 'https://example.test/high.mp3';
      } },
      savePlaybackState() {}, renderPlayback() {}, showError() {},
      syncPlaybackLyricWindow: () => publications.push(state.current.lyrics),
    });
    const loading = controls.loadPlaybackLyrics(state.current);
    const switching = controls.changePlaybackQuality('high');
    const lyrics = { lines: [{ startMs: 0, text: 'Current lyric' }] };
    if (outcome === 'failure') {
      streamResponse.reject(new Error('quality unavailable'));
      await switching;
    }
    lyricResponse.resolve(lyrics);
    await loading;
    if (outcome === 'success') {
      streamResponse.resolve();
      await switching;
    }

    assert.equal(state.current.lyrics, lyrics);
    assert.equal(lyricRequests, 1);
    assert.equal(publications.length, 1);
    assert.equal(publications[0], lyrics);
  });
}

test('forgetting provider streams covers every playable collection while retaining other providers and lyrics', async () => {
  const { createPlaybackStateActions } = await loadModuleExports(entry('state/actions.js'));
  const { createInitialState } = await loadModuleExports(entry('state/manager.js'));
  const state = createInitialState();
  const lyrics = { lines: [{ text: '歌词' }] };
  const netease = { source: 'netease', playUrl: 'https://example.test/old.mp3', playUrlExpireAt: 123, lyrics };
  const qq = { source: 'qq', playUrl: 'https://example.test/qq.mp3' };
  state.current = { ...netease };
  const collections = ['requestedQueue', 'normalQueue', 'normalQueueTracks', 'radioQueue', 'history', 'displayHistory'];
  for (const collection of collections) state[collection] = [{ ...netease }, { ...qq }];
  createPlaybackStateActions(state).forgetProviderStreams('netease');
  for (const cleared of [state.current, ...collections.map((name) => state[name][0])]) {
    assert.equal(cleared.playUrl, undefined);
    assert.equal(cleared.playUrlExpireAt, undefined);
    assert.equal(cleared.lyrics, lyrics);
  }
  for (const collection of collections) assert.equal(state[collection][1].playUrl, qq.playUrl);
});

test('state actions preserve reader identity and publish only after a completed change', async () => {
  const { createPlaybackStateActions } = await loadModuleExports(entry('state/actions.js'));
  const { createInitialState } = await loadModuleExports(entry('state/manager.js'));
  const state = createInitialState();
  const reader = state;
  const calls = [];
  const actions = createPlaybackStateActions(state, {
    save: () => calls.push(['save', reader.current.id, reader.mode]),
    render: () => calls.push(['render', reader.current.id, reader.mode]),
  });
  actions.restore({ mode: 'shuffle', current: { id: 'old' } });
  actions.beginTrack({ id: 'next' }, { origin: 'normal' });
  assert.equal(reader, state);
  assert.deepEqual(calls, []);
  actions.commit();
  assert.deepEqual(calls, [
    ['save', 'next', 'shuffle'],
    ['render', 'next', 'shuffle'],
  ]);
  assert.equal(reader.history[0].id, 'old');
  assert.equal(actions.setLyrics('old', { lines: ['stale'] }), false);
  assert.equal(reader.current.lyrics, undefined);
  assert.equal(actions.setLyrics('next', { lines: ['current'] }), true);
  assert.deepEqual(reader.current.lyrics.lines, ['current']);
});

test('queue owner consumes persisted shuffle IDs once and keeps playlist position aligned', async () => {
  const { QueueManager } = await loadModuleExports(entry('queue/manager.js'));
  const { createInitialState } = await loadModuleExports(entry('state/manager.js'));
  const state = createInitialState();
  const queue = new QueueManager({ state });
  queue.startCollection([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 0, 'playlist');
  state.mode = 'shuffle';
  state.shuffleOrder = ['c', 'b'];
  assert.equal(queue.takeNext().track.id, 'c');
  assert.equal(state.playlistIndex, 2);
  assert.equal(queue.takeNext().track.id, 'b');
  assert.equal(state.playlistIndex, 1);
  assert.equal(queue.takeNext(), null);
  assert.equal(queue.jumpToPlaylistTrack(0).id, 'a');
  assert.equal(new Set([queue.takeNext().track.id, queue.takeNext().track.id]).size, 2);
  assert.equal(queue.takeNext(), null);
});

test('explicit next priority survives shuffle rebuilds and keeps same-song request positions separate', async () => {
  const { QueueManager } = await loadModuleExports(entry('queue/manager.js'));
  const { createInitialState } = await loadModuleExports(entry('state/manager.js'));
  const state = createInitialState();
  const queue = new QueueManager({ state });
  queue.startCollection([{ id: 'same-song' }, { id: 'old-next' }], 0, 'playlist');
  state.mode = 'shuffle';
  queue.insertTracksNext([
    { id: 'same-song', songRequestKey: 'first-request' },
    { id: 'same-song', songRequestKey: 'second-request' },
  ]);
  queue.appendTracks([{ id: 'appended' }]);
  queue.rebuildShuffleOrder();
  state.shuffleOrder = ['appended', 'old-next', 'request:second-request', 'request:first-request'];
  const first = queue.takeNext().track;
  assert.equal(first.songRequestKey, 'first-request');
  assert.equal(first.playNext, undefined);
  assert.equal(state.playlistIndex, 1);
  assert.equal(queue.takeNext().track.songRequestKey, 'second-request');
  assert.equal(state.playlistIndex, 2);
  assert.equal(state.normalQueueTracks.some((track) => track.playNext), false);
  assert.equal(queue.takeNext().track.id, 'appended');
  assert.equal(queue.takeNext().track.id, 'old-next');
  assert.equal(queue.takeNext(), null);
});

test('playlist cursor follows the consumed song after shuffle changes to sequence', async () => {
  const { QueueManager } = await loadModuleExports(entry('queue/manager.js'));
  const { createInitialState } = await loadModuleExports(entry('state/manager.js'));
  const state = createInitialState();
  const queue = new QueueManager({ state });
  queue.startCollection([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }], 0, 'playlist');
  state.mode = 'shuffle';
  state.shuffleOrder = ['d', 'b', 'c'];
  assert.equal(queue.takeNext().track.id, 'd');
  assert.equal(state.playlistIndex, 3);
  state.mode = 'sequence';
  assert.equal(queue.takeNext().track.id, 'b');
  assert.equal(state.playlistIndex, 1);
  assert.equal(queue.takeNext().track.id, 'c');
  assert.equal(state.playlistIndex, 2);
});

test('sequential duplicate tracks and separate same-song requests keep their own playlist positions', async () => {
  const { QueueManager } = await loadModuleExports(entry('queue/manager.js'));
  const { createInitialState } = await loadModuleExports(entry('state/manager.js'));
  const state = createInitialState();
  const queue = new QueueManager({ state });
  queue.startCollection([
    { id: 'a' }, { id: 'a' },
    { id: 'a', songRequestKey: 'request-1' }, { id: 'a', songRequestKey: 'request-2' },
  ], 0, 'playlist');
  for (const index of [1, 2, 3]) {
    state.current = queue.takeNext().track;
    assert.equal(state.playlistIndex, index);
    assert.equal(queue.getPreviousPlaylistIndex(), index - 1);
  }
});

test('a radio started without a collection key records the track platform', async () => {
  const { QueueManager } = await loadModuleExports(entry('queue/manager.js'));
  const { createInitialState } = await loadModuleExports(entry('state/manager.js'));
  const state = createInitialState();
  state.selectedSource = 'netease';
  const queue = new QueueManager({ state });
  queue.startCollection([{ id: 'qq-song', source: 'qq' }], 0, 'radio');
  assert.equal(state.queueSourceKey, 'qq:radio');
});
