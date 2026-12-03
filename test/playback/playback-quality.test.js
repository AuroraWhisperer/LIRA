'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { closestTarget, createPlaybackApp, flushAsyncWork, track } = require('../helpers/playback-app');

test('quality switching preserves a seek made while its stream URL is pending', async () => {
  const pending = Promise.withResolvers();
  const app = await createPlaybackApp({
    current: track('song', '歌曲'), selectedSource: 'qq', mode: 'sequence', volume: 0.75,
  }, {
    resolveStream: count => count === 1 ? { url: 'https://example.test/original.mp3' } : pending.promise,
  });
  await app.init();
  await flushAsyncWork();
  await app.emit('playbackPlayPause', 'click');
  const audio = app.element('music-player');
  audio.duration = 180;
  audio.currentTime = 47;
  const changing = app.emit('playbackQualityPanel', 'click', {
    stopPropagation() {}, target: closestTarget({ playbackQuality: 'high' }, 'data-playback-quality'),
  });
  await flushAsyncWork();
  app.element('playbackSeek').value = '80';
  await app.emit('playbackSeek', 'input', { target: app.element('playbackSeek') });
  assert.equal(audio.currentTime, 80);
  pending.resolve({ url: 'https://example.test/high.mp3', quality: 'high' });
  await changing;
  await app.emit('music-player', 'loadedmetadata');
  assert.equal(audio.currentTime, 80);
});

test('quality options survive background updates and still reflect a successful selection', async () => {
  const app = await createPlaybackApp({
    current: track('song', '歌曲'), selectedSource: 'qq', mode: 'sequence', volume: 0.75,
  }, {
    resolveStream: (_count, request) => ({ url: 'https://example.test/audio.mp3', quality: request.quality }),
  });
  await app.init();
  await flushAsyncWork();
  await app.emit('playbackQualityBtn', 'click', { stopPropagation() {} });
  const panel = app.element('playbackQualityPanel');
  let html = panel.innerHTML;
  let writes = 0;
  Object.defineProperty(panel, 'innerHTML', {
    get: () => html,
    set(value) { writes++; html = value; },
  });

  await app.emit('music-player', 'pause');
  for (let index = 0; index < 20; index++) {
    await app.emitWindow('app:wesing-state', { detail: { currentMs: index * 250, playing: true } });
  }
  assert.equal(writes, 0, 'unchanged options must retain the buttons being focused or clicked');

  await app.emit('playbackQualityPanel', 'click', {
    stopPropagation() {}, target: closestTarget({ playbackQuality: 'lossless' }, 'data-playback-quality'),
  });
  assert.equal(app.savedState().qualityPreferences.qq, 'lossless');
  assert.equal(app.element('playbackQqQuality').value, 'lossless');
  assert.deepEqual(app.errors(), []);
});

for (const [source, failure] of [['netease', 'fallback'], ['netease', 'lower fallback'], ['qq', 'empty'], ['qq', 'error']]) {
  test(`${source} quality selection restores the original quality and audio after ${failure}`, async () => {
    const previousQuality = source === 'netease' ? 'lossless' : 'high';
    const requestedQuality = source === 'netease' ? 'hires' : 'lossless';
    const app = await createPlaybackApp({
      current: { ...track('song', '歌曲'), source }, selectedSource: source,
      mode: 'sequence', volume: 0.75, qualityPreferences: { [source]: previousQuality },
    }, {
      resolveStream: (count) => {
        if (count === 1) return { url: 'https://example.test/original.mp3', quality: previousQuality };
        if (failure === 'error') throw new Error('quality unavailable');
        if (failure === 'empty') return {};
        return { url: 'https://example.test/fallback.mp3',
          quality: failure === 'fallback' ? previousQuality : 'standard' };
      },
    });
    await app.init();
    await flushAsyncWork();
    await app.emit('playbackPlayPause', 'click');
    const audio = app.element('music-player');
    audio.currentTime = 47;
    if (source === 'qq') await app.emit('playbackPlayPause', 'click');
    let loads = 0;
    audio.load = () => { loads++; audio.currentTime = 0; };

    const setting = source === 'qq' ? 'playbackQqQuality' : 'playbackNeteaseQuality';
    if (failure === 'lower fallback') {
      app.element(setting).value = requestedQuality;
      await app.emit(setting, 'change');
    } else {
      await app.emit('playbackQualityPanel', 'click', {
        stopPropagation() {}, target: closestTarget({ playbackQuality: requestedQuality }, 'data-playback-quality'),
      });
    }
    await app.emit('music-player', 'loadedmetadata');
    await app.emitWindow('pagehide');

    assert.equal(audio.src, 'https://example.test/original.mp3');
    assert.equal(audio.currentTime, 47);
    assert.equal(audio.paused, source === 'qq');
    assert.equal(loads, 0);
    assert.equal(app.audioPlayCalls(), 1);
    assert.equal(app.resolveStreamRequestCount(), 2);
    assert.equal(app.ipcSavedState().qualityPreferences[source], previousQuality);
    assert.equal(app.element(setting).value, previousQuality);
  });
}

test('quality options follow provider changes and restore each provider preference', async () => {
  const app = await createPlaybackApp({
    selectedSource: 'qq', mode: 'sequence', volume: 0.75,
    qualityPreferences: { qq: 'lossless', netease: 'exhigh' },
  }, { sourceTabs: ['qq', 'netease', 'wesing'] });
  await app.init();
  await flushAsyncWork();
  await app.emit('source-tab-netease', 'click');
  await app.emit('playbackQualityPanel', 'click', {
    stopPropagation() {}, target: closestTarget({ playbackQuality: 'hires' }, 'data-playback-quality'),
  });
  assert.equal(app.savedState().qualityPreferences.netease, 'hires');
  assert.equal(app.savedState().qualityPreferences.qq, 'lossless');
  assert.equal(app.resolveStreamRequestCount(), 0, 'without a current track, only the default changes');
});

test('KuGou playback and quality switching request standard and surface an entitlement denial', async () => {
  const hash = '0123456789ABCDEF0123456789ABCDEF';
  const denial = '此酷狗账号没有该录音的播放权益';
  const requests = [];
  const errors = [];
  const [{ StreamService }, { getQualityOptions }] = await loadModuleExports([
    path.resolve('public/js/playback/services/stream-service.js'), path.resolve('public/js/playback/utils.js'),
  ], {
    fetch: async (_url, options) => {
      const { track, quality } = JSON.parse(options.body);
      requests.push([track.source, track.sourceTrackId, quality]);
      return Response.json({ ok: false, error: denial }, { status: 403 });
    },
  });
  const { createPlaybackControls } = await loadModuleExports(path.resolve('public/js/playback/features/playback-controls.js'));
  const current = { id: `kugou:${hash}`, source: 'kugou', title: '当前录音' };
  const state = { selectedSource: 'qq', current, qualityPreferences: { qq: 'lossless' } };
  const audio = { src: '' };
  const controls = createPlaybackControls({
    playbackState: state, getPlaybackAudio: () => audio, streamService: new StreamService(),
    showError: (error) => errors.push(error.message), renderPlayback() {},
  });
  assert.deepEqual(Array.from(getQualityOptions('kugou'), (option) => option.id), ['standard']);
  assert.equal(await controls.playPlaybackTrack(current), false);
  await controls.changePlaybackQuality('high');
  await controls.changePlaybackQuality('standard');
  assert.deepEqual(requests, [['kugou', hash, 'standard'], ['kugou', hash, 'standard']]);
  assert.deepEqual(errors, [denial, denial]);
  assert.equal(audio.src, '');
  assert.equal(state.qualityPreferences.qq, 'lossless');
});

const changedExcerpt = { name: 'changed excerpt', before: 30000, after: 45000, position: 20, expected: 5 };
for (const [action, scenario] of [
  ['quality', { name: 'trial to full', before: 30000, after: 0, position: 5, expected: 35 }],
  ['quality', { name: 'full to trial', before: 0, after: 30000, position: 35, expected: 5 }],
  ['quality', changedExcerpt],
  ['quality', { name: 'before the new excerpt', before: 30000, after: 45000, position: 5, expected: 0 }],
  ['recovery', changedExcerpt],
]) {
  test(`NetEase ${action} resumes the same song position (${scenario.name})`, async () => {
    const app = await createPlaybackApp({
      current: { ...track('song', '会员歌曲'), source: 'netease' },
      selectedSource: 'netease', mode: 'sequence', volume: 0.75,
    }, {
      resolveStream: (count, request) => {
        const startMs = count === 1 ? scenario.before : scenario.after;
        return { url: `https://example.test/${count}.mp3`, quality: request.quality,
          expireAt: Date.now() + 600000, trial: startMs > 0, trialStartMs: startMs };
      },
    });
    await app.init();
    await flushAsyncWork();
    await app.emit('playbackPlayPause', 'click');
    const audio = app.element('music-player');
    audio.load = () => { audio.currentTime = 0; };
    audio.currentTime = scenario.position;
    if (action === 'quality') {
      await app.emit('playbackQualityPanel', 'click', {
        stopPropagation() {}, target: closestTarget({ playbackQuality: 'lossless' }, 'data-playback-quality'),
      });
    } else {
      await app.emit('music-player', 'error');
    }
    await flushAsyncWork();
    audio.duration = scenario.after ? 30 : 180;
    await app.emit('music-player', 'loadedmetadata');
    assert.equal(app.resolveStreamRequestCount(), 2);
    assert.equal(audio.currentTime, scenario.expected);
    assert.equal(audio.paused, false);
    assert.equal(app.savedState().current.id, 'song');
  });
}

test('both import entries can prepare the internal queue in WeSing using the restored platform preference', async () => {
  const searched = [];
  let request = 0;
  const options = {
    sourceTabs: ['qq', 'netease', 'wesing'],
    songQueue: () => ({ current: { id: ++request, song_name: '点歌' }, waiting: [] }),
    searchTracks: ({ platform }) => { searched.push(platform); return [track('match', '点歌')]; },
  };
  const app = await createPlaybackApp({ current: track('song', '歌曲'), selectedSource: 'netease', mode: 'sequence', volume: 0.75 }, options);
  await app.init();
  await flushAsyncWork();
  await app.emit('playbackPlayPause', 'click');
  await app.emit('source-tab-wesing', 'click');
  assert.equal(app.element('songQueueImportPlayback').disabled, false);
  await app.emit('songQueueImportPlayback', 'click');
  assert.deepEqual(searched, ['netease'], 'auto uses the last online tab even with a suspended QQ track');
  assert.equal(app.element('playbackQueueBtn').disabled, false);
  await app.emit('playbackQueueBtn', 'click');
  assert.equal(app.element('playbackImportSongQueue').disabled, false);
  app.element('playbackImportPlatform').value = 'kugou';
  await app.emit('playbackImportPlatform', 'change');
  await app.emit('playbackImportSongQueue', 'click');
  assert.deepEqual(searched, ['netease', 'kugou']);
  assert.equal(app.element('music-player').paused, true);
  assert.equal(app.element('playbackPlayPause').disabled, true);
  assert.equal(app.audioPlayCalls(), 1);
  const saved = app.savedState();
  assert.equal(saved.selectedSource, 'wesing');
  assert.equal(saved.current.id, 'song');
  assert.equal(saved.normalQueue.length, 2);
  const reopened = await createPlaybackApp(saved, options);
  await reopened.init();
  await flushAsyncWork();
  assert.equal(reopened.element('playbackImportPlatform').value, 'kugou');
  await reopened.emit('songQueueImportPlayback', 'click');
  reopened.element('playbackImportPlatform').value = 'auto';
  await reopened.emit('playbackImportPlatform', 'change');
  await reopened.emit('songQueueImportPlayback', 'click');
  assert.deepEqual(searched.slice(2), ['kugou', 'netease']);
});

test('quality settings only resolve a stream for the active internal provider', async () => {
  const app = await createPlaybackApp({ current: track('song', '歌曲'), selectedSource: 'qq', mode: 'sequence', volume: 0.75 }, {
    sourceTabs: ['qq', 'wesing'],
    resolveStream: (_count, request) => ({ url: `https://example.test/${request.quality}.mp3`, quality: request.quality }),
  });
  await app.init();
  await flushAsyncWork();
  await app.emit('playbackPlayPause', 'click');
  app.element('playbackNeteaseQuality').value = 'hires';
  await app.emit('playbackNeteaseQuality', 'change');
  assert.equal(app.resolveStreamRequestCount(), 1);
  app.element('playbackQqQuality').value = 'high';
  await app.emit('playbackQqQuality', 'change');
  assert.equal(app.element('playbackQualityLabel').textContent, 'HQ');
  const audio = app.element('music-player');
  const activeUrl = audio.src;
  await app.emit('source-tab-wesing', 'click');
  app.element('playbackQqQuality').value = 'lossless';
  await app.emit('playbackQqQuality', 'change');
  assert.equal(app.resolveStreamRequestCount(), 2);
  assert.equal(audio.src, activeUrl);
  assert.equal(audio.paused, true);
  const reopened = await createPlaybackApp(app.savedState());
  await reopened.init();
  await flushAsyncWork();
  assert.equal(reopened.element('playbackNeteaseQuality').value, 'hires');
  assert.equal(reopened.element('playbackQqQuality').value, 'lossless');
});

for (const source of ['qq-client', 'netease-client']) {
  test(`following ${source} preserves internal audio, quality changes and playback controls`, async () => {
    const pending = Promise.withResolvers();
    const app = await createPlaybackApp({ current: track('song', '歌曲'), normalQueue: [track('next', '下一首')],
      selectedSource: 'qq', mode: 'sequence', volume: 0.75 }, {
      sourceTabs: ['qq', 'netease', 'wesing'],
      resolveStream: (count) => count === 1 ? { url: 'https://example.test/original.mp3' } : pending.promise,
    });
    await app.init(); await flushAsyncWork();
    await app.emit('playbackPlayPause', 'click');
    const audio = app.element('music-player');
    const changing = app.emit('playbackQualityPanel', 'click', {
      stopPropagation() {}, target: closestTarget({ playbackQuality: 'high' }, 'data-playback-quality'),
    });
    await flushAsyncWork();
    await app.emitWindow('app:lyric-source', { detail: { source, selection: 'auto' } });
    assert.equal(audio.paused, false, 'lyric following does not stop audio');
    pending.resolve({ url: 'https://example.test/high.mp3' });
    await changing; await flushAsyncWork();
    assert.equal(audio.src, 'https://example.test/high.mp3');
    assert.equal(app.audioPlayCalls(), 2, 'output changes do not cancel internal stream requests');
    await app.emit('playbackPlayPause', 'click');
    assert.equal(audio.paused, true);
    await app.emit('playbackPlayPause', 'click');
    assert.equal(audio.paused, false);
    await app.emit('music-player', 'ended');
    await flushAsyncWork();
    assert.equal(app.savedState().current.id, 'next', 'automatic next remains available');
    await app.emit('source-tab-netease', 'click');
    assert.equal(app.savedState().selectedSource, 'netease', 'provider navigation does not require an output change');
    assert.deepEqual(app.errors(), []);
  });
}

for (const pauseThenResume of [false, true]) {
  test(`quality loading respects a later pause${pauseThenResume ? ' and resume' : ''}`, async () => {
    const pending = Promise.withResolvers();
    const app = await createPlaybackApp({ current: track('song', '歌曲'), selectedSource: 'qq', mode: 'sequence', volume: 0.75 }, {
      resolveStream: (count) => count === 1 ? { url: 'https://example.test/original.mp3' } : pending.promise,
    });
    await app.init();
    await flushAsyncWork();
    await app.emit('playbackPlayPause', 'click');
    const audio = app.element('music-player');
    audio.currentTime = 47;
    const changing = app.emit('playbackQualityPanel', 'click', {
      stopPropagation() {},
      target: closestTarget({ playbackQuality: 'high' }, 'data-playback-quality'),
    });
    await flushAsyncWork();
    await app.emit('playbackPlayPause', 'click');
    if (pauseThenResume) await app.emit('playbackPlayPause', 'click');
    pending.resolve({ url: 'https://example.test/high.mp3', quality: 'high' });
    await changing;
    await app.emit('music-player', 'loadedmetadata');
    assert.equal(audio.src, 'https://example.test/high.mp3');
    assert.equal(audio.currentTime, 47);
    assert.equal(audio.paused, !pauseThenResume);
    assert.equal(app.audioPlayCalls(), pauseThenResume ? 3 : 1);
    assert.equal(app.savedState().qualityPreferences.qq, 'high');
  });
}

for (const operation of ['play', 'quality']) {
  for (const source of ['wesing', 'netease']) {
    test(`switching to ${source} while ${operation} resolves respects source playback ownership`, async () => {
      const pending = Promise.withResolvers();
      const app = await createPlaybackApp({ current: track('song', '歌曲'), selectedSource: 'qq', mode: 'sequence', volume: 0.75 }, {
        sourceTabs: ['qq', 'netease', 'wesing'],
        resolveStream: (count) => operation === 'quality' && count === 1
          ? { url: 'https://example.test/original.mp3' } : pending.promise,
      });
      await app.init();
      await flushAsyncWork();
      if (operation === 'quality') await app.emit('playbackPlayPause', 'click');
      const loading = operation === 'play' ? app.emit('playbackPlayPause', 'click')
        : app.emit('playbackQualityPanel', 'click', {
          stopPropagation() {},
          target: closestTarget({ playbackQuality: 'high' }, 'data-playback-quality'),
        });
      await flushAsyncWork();
      const playCalls = app.audioPlayCalls();
      await app.emit(`source-tab-${source}`, 'click');
      pending.resolve({ url: 'https://example.test/resolved.mp3', quality: 'high' });
      await loading;
      await flushAsyncWork();
      assert.equal(app.savedState().selectedSource, source);
      assert.equal(app.element('music-player').paused, source === 'wesing');
      assert.equal(app.audioPlayCalls(), playCalls + (source === 'wesing' ? 0 : 1));
      if (source === 'wesing') {
        const suspendedRequests = app.resolveStreamRequestCount();
        await app.emit('music-player', 'error');
        await flushAsyncWork();
        assert.equal(app.resolveStreamRequestCount(), suspendedRequests, 'WeSing owns playback until the source is left');
        await app.emit('source-tab-qq', 'click');
        await app.emit('playbackPlayPause', 'click');
        assert.equal(app.element('music-player').paused, false, 'leaving WeSing permits explicit online playback');
        const requests = app.resolveStreamRequestCount();
        await app.emit('music-player', 'error');
        await flushAsyncWork();
        assert.ok(app.resolveStreamRequestCount() > requests, 'retained online audio can recover after leaving WeSing');
        assert.equal(app.element('music-player').paused, false);
      }
      assert.deepEqual(app.errors(), []);
    });
  }
}

test('quality selection before first play preserves the saved position and provider preference across restart', async () => {
  const current = {
    ...track('quality-song', '音质测试'),
    sourceSongType: 1,
  };
  let requestBody;
  const app = await createPlaybackApp(
    {
      current,
      currentOrigin: 'normal',
      requestedQueue: [],
      normalQueue: [],
      normalQueueTracks: [current],
      radioQueue: [],
      history: [],
      displayHistory: [],
      mode: 'sequence',
      selectedSource: 'qq',
      queueType: 'playlist',
      queueTitle: '音质测试',
      currentTime: 47,
      playlistIndex: 0,
      volume: 0.75,
    },
    {
      async resolveStream(_count, body) {
        requestBody = body;
        return {
          url: 'https://example.test/lossless.flac',
          requestedQuality: 'lossless',
          quality: 'lossless',
        };
      },
    },
  );

  await app.init();
  await flushAsyncWork();
  const audio = app.element('music-player');
  audio.readyState = 0;
  assert.equal(audio.src, '');

  await app.emit('playbackQualityPanel', 'click', {
    stopPropagation() {},
    target: closestTarget({ playbackQuality: 'lossless' }, 'data-playback-quality'),
  });
  audio.readyState = 1;
  await app.emit('music-player', 'loadedmetadata');
  await app.emitWindow('pagehide');

  assert.equal(requestBody.quality, 'lossless');
  assert.equal(requestBody.track.sourceTrackId, 'quality-song');
  assert.equal(requestBody.track.sourceSongType, 1);
  assert.equal(app.element('music-player').src, 'https://example.test/lossless.flac');
  const saved = app.ipcSavedState();
  assert.equal(saved.currentTime, 47);
  assert.equal(audio.currentTime, 47);
  assert.equal(app.audioPlayCalls(), 0);
  assert.equal(saved.qualityPreferences.qq, 'lossless');

  const restarted = await createPlaybackApp(saved);
  await restarted.init();
  await flushAsyncWork();
  await restarted.emit('playbackPlayPause', 'click');
  assert.equal(restarted.element('music-player').currentTime, 47);
  assert.equal(restarted.element('music-player').paused, false);
});

test('a stale quality stream cannot replace a newer quality selection', async () => {
  let resolveLossless;
  let rejectPremium;
  const losslessStream = new Promise((resolve) => {
    resolveLossless = resolve;
  });
  const premiumStream = new Promise((_resolve, reject) => {
    rejectPremium = reject;
  });
  const app = await createPlaybackApp(
    {
      current: track('quality-race-song', '音质竞态测试'),
      currentOrigin: 'normal',
      requestedQueue: [],
      normalQueue: [],
      normalQueueTracks: [track('quality-race-song', '音质竞态测试')],
      radioQueue: [],
      history: [],
      displayHistory: [],
      mode: 'sequence',
      selectedSource: 'qq',
      queueType: 'playlist',
      queueTitle: '音质竞态测试',
      playlistIndex: 0,
      volume: 0.75,
    },
    {
      async resolveStream(_requestCount, requestBody) {
        if (requestBody.quality === 'lossless') return losslessStream;
        if (requestBody.quality === 'premium') return premiumStream;
        if (requestBody.quality === 'high') {
          return {
            url: 'https://example.test/high.mp3',
            requestedQuality: 'high',
            quality: 'high',
          };
        }
        return { url: 'https://example.test/standard.mp3' };
      },
    },
  );

  await app.init();
  await flushAsyncWork();
  await app.emit('playbackPlayPause', 'click');
  await flushAsyncWork();

  const staleQualityRequest = app.emit('playbackQualityPanel', 'click', {
    stopPropagation() {},
    target: closestTarget({ playbackQuality: 'lossless' }, 'data-playback-quality'),
  });
  await flushAsyncWork();

  await app.emit('playbackQualityPanel', 'click', {
    stopPropagation() {},
    target: closestTarget({ playbackQuality: 'high' }, 'data-playback-quality'),
  });
  await flushAsyncWork();

  resolveLossless({
    url: 'https://example.test/lossless.mp3',
    requestedQuality: 'lossless',
    quality: 'lossless',
  });
  await staleQualityRequest;
  await flushAsyncWork();

  assert.equal(app.element('music-player').src, 'https://example.test/high.mp3');
  assert.equal(app.element('music-player').paused, false);
  assert.equal(app.audioPlayCalls(), 2);

  const staleQualityError = app.emit('playbackQualityPanel', 'click', {
    stopPropagation() {},
    target: closestTarget({ playbackQuality: 'premium' }, 'data-playback-quality'),
  });
  await flushAsyncWork();
  await app.emit('playbackQualityPanel', 'click', {
    stopPropagation() {},
    target: closestTarget({ playbackQuality: 'high' }, 'data-playback-quality'),
  });
  await flushAsyncWork();
  rejectPremium(new Error('stale quality request failed'));
  await staleQualityError;
  await flushAsyncWork();

  assert.equal(app.element('music-player').src, 'https://example.test/high.mp3');
  assert.equal(app.element('music-player').paused, false);
  assert.equal(app.audioPlayCalls(), 3);
  assert.deepEqual(app.errors(), []);
});

for (const staleQuality of ['lossless', 'standard']) {
  test(`a failed overlapping quality selection keeps the last applied quality (${staleQuality})`, async () => {
    const pending = Promise.withResolvers();
    const app = await createPlaybackApp({
      current: track('song', '歌曲'), selectedSource: 'qq', mode: 'sequence', volume: 0.75,
      qualityPreferences: { qq: 'high' },
    }, {
      resolveStream: (_count, request) => {
        if (request.quality === 'lossless') return pending.promise;
        return { url: `https://example.test/${request.quality}.mp3`, quality: 'high' };
      },
    });
    await app.init();
    await flushAsyncWork();
    await app.emit('playbackPlayPause', 'click');
    const changing = app.emit('playbackQualityPanel', 'click', {
      stopPropagation() {}, target: closestTarget({ playbackQuality: 'lossless' }, 'data-playback-quality'),
    });
    await flushAsyncWork();
    await app.emit('playbackQualityPanel', 'click', {
      stopPropagation() {}, target: closestTarget({ playbackQuality: 'premium' }, 'data-playback-quality'),
    });
    assert.equal(app.savedState().qualityPreferences.qq, 'high');
    const toasts = app.element('toast').prepended.slice();
    pending.resolve({ url: 'https://example.test/stale.mp3', quality: staleQuality });
    await changing;

    assert.equal(app.savedState().qualityPreferences.qq, 'high');
    assert.equal(app.element('music-player').src, 'https://example.test/high.mp3');
    assert.equal(app.audioPlayCalls(), 1);
    assert.deepEqual(app.element('toast').prepended, toasts);
  });
}

test('a stale quality stream cannot replace the next track', async () => {
  let resolveLossless;
  const losslessStream = new Promise((resolve) => {
    resolveLossless = resolve;
  });
  const current = track('quality-old-song', '旧音质歌曲');
  const next = track('quality-new-song', '新音质歌曲');
  const app = await createPlaybackApp(
    {
      current,
      currentOrigin: 'normal',
      requestedQueue: [],
      normalQueue: [next],
      normalQueueTracks: [current, next],
      radioQueue: [],
      history: [],
      displayHistory: [],
      mode: 'sequence',
      selectedSource: 'qq',
      queueType: 'queue',
      queueTitle: '跨曲音质竞态测试',
      playlistIndex: -1,
      restoredTime: 47,
      volume: 0.75,
    },
    {
      async resolveStream(_requestCount, requestBody) {
        if (requestBody.track.sourceTrackId === current.sourceTrackId && requestBody.quality === 'lossless') {
          return losslessStream;
        }
        if (requestBody.track.sourceTrackId === next.sourceTrackId) {
          return {
            url: 'https://example.test/new.mp3',
            requestedQuality: requestBody.quality,
            quality: 'high',
          };
        }
        return { url: 'https://example.test/old.mp3' };
      },
    },
  );

  await app.init();
  await flushAsyncWork();
  await app.emit('playbackPlayPause', 'click');
  await flushAsyncWork();

  const staleQualityRequest = app.emit('playbackQualityPanel', 'click', {
    stopPropagation() {},
    target: closestTarget({ playbackQuality: 'lossless' }, 'data-playback-quality'),
  });
  await flushAsyncWork();

  await app.emit('playbackNext', 'click');
  await flushAsyncWork();
  assert.equal(app.savedState().current.id, next.id);
  assert.equal(app.element('music-player').src, 'https://example.test/new.mp3');
  assert.equal(app.element('music-player').paused, false);

  app.element('music-player').currentTime = 7;
  await app.emit('music-player', 'loadedmetadata');
  assert.equal(
    app.element('music-player').currentTime,
    7,
    'the old track metadata callback must not seek the next track',
  );

  resolveLossless({
    url: 'https://example.test/old-lossless.mp3',
    requestedQuality: 'lossless',
    quality: 'lossless',
  });
  await staleQualityRequest;
  await flushAsyncWork();

  assert.equal(app.savedState().current.id, next.id);
  assert.equal(app.element('music-player').src, 'https://example.test/new.mp3');
  assert.equal(app.element('music-player').paused, false);
  assert.deepEqual(app.errors(), []);
});

test('a late play completion cannot seek a newer track', async () => {
  let resolveInitialPlay;
  const initialPlay = new Promise((resolve) => {
    resolveInitialPlay = resolve;
  });
  const current = track('late-play-old-song', '旧播放歌曲');
  const next = track('late-play-new-song', '新播放歌曲');
  const app = await createPlaybackApp(
    {
      current,
      currentOrigin: 'normal',
      requestedQueue: [],
      normalQueue: [next],
      normalQueueTracks: [current, next],
      radioQueue: [],
      history: [],
      displayHistory: [],
      mode: 'sequence',
      selectedSource: 'qq',
      queueType: 'queue',
      queueTitle: '迟到播放竞态测试',
      playlistIndex: -1,
      restoredTime: 47,
      volume: 0.75,
    },
    {
      async resolveStream(_requestCount, requestBody) {
        return {
          url:
            requestBody.track.sourceTrackId === next.sourceTrackId
              ? 'https://example.test/new.mp3'
              : 'https://example.test/old.mp3',
        };
      },
    },
  );

  await app.init();
  await flushAsyncWork();
  const audio = app.element('music-player');
  const defaultPlay = audio.play.bind(audio);
  let playCount = 0;
  audio.play = async () => {
    playCount += 1;
    if (playCount === 1) return initialPlay;
    return defaultPlay();
  };

  const stalePlaybackRequest = app.emit('playbackPlayPause', 'click');
  await flushAsyncWork();
  await app.emit('playbackNext', 'click');
  await flushAsyncWork();

  assert.equal(app.savedState().current.id, next.id);
  assert.equal(audio.src, 'https://example.test/new.mp3');
  audio.currentTime = 7;
  await app.emit('music-player', 'loadedmetadata');
  assert.equal(audio.currentTime, 7);

  resolveInitialPlay();
  await stalePlaybackRequest;
  await flushAsyncWork();

  assert.equal(app.savedState().current.id, next.id);
  assert.equal(audio.currentTime, 7);
  assert.equal(audio.paused, false);
  assert.deepEqual(app.errors(), []);
});
