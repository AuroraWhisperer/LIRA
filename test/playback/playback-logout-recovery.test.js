'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { closestTarget, createPlaybackApp, flushAsyncWork, track } = require('../helpers/playback-app');

async function createPlayingApp(pending, { currentSource = 'qq', nextSource = 'qq', selectedSource = 'qq' } = {}) {
  const current = { ...track('a', '歌曲 A'), source: currentSource };
  const next = { ...track('b', '歌曲 B'), source: nextSource };
  const app = await createPlaybackApp(
    {
      current,
      currentOrigin: 'normal',
      normalQueue: [next],
      normalQueueTracks: [current, next],
      mode: 'sequence',
      volume: 0.75,
      selectedSource,
      queueType: 'queue',
    },
    {
      authState: { platform: 'qq', loggedIn: true },
      resolveStream: (count, request) =>
        count === 1 ? { url: 'https://example.test/a.mp3', quality: request.quality } : pending.promise,
    },
  );
  await app.init();
  await flushAsyncWork();
  await app.emit('playbackPlayPause', 'click');
  await flushAsyncWork();
  return app;
}

test('NetEase login discards a cached trial URL before the next playback without stopping current audio', async () => {
  const current = { ...track('a', '会员歌曲'), source: 'netease', vip: true };
  const options = {
    authState: { platform: 'netease', loggedIn: false },
    login: async () => { options.authState = { platform: 'netease', loggedIn: true }; },
    resolveStream: () => ({
      url: options.authState.loggedIn ? 'https://example.test/full.mp3' : 'https://example.test/trial.mp3',
      trial: !options.authState.loggedIn,
      expireAt: Date.now() + 600000,
    }),
  };
  const app = await createPlaybackApp({ current, selectedSource: 'netease', mode: 'repeat-one', volume: 0.75 }, options);
  await app.init();
  await flushAsyncWork();
  await app.emit('playbackPlayPause', 'click');
  await flushAsyncWork();
  const audio = app.element('music-player');
  assert.equal(audio.src, 'https://example.test/trial.mp3');
  audio.currentTime = 12;

  await app.emit('playbackLoginBtn', 'click');
  assert.equal(audio.src, 'https://example.test/trial.mp3');
  assert.equal(audio.currentTime, 12);
  assert.equal(audio.paused, false);
  await app.emit('music-player', 'ended');
  await flushAsyncWork();
  assert.equal(app.resolveStreamRequestCount(), 2);
  assert.equal(audio.src, 'https://example.test/full.mp3');
  assert.equal(app.savedState().current.id, 'a');
});

for (const result of ['success', 'failure']) {
  test(`NetEase login invalidates recovery from the previous account (${result})`, async () => {
    const pending = Promise.withResolvers();
    const app = await createPlayingApp(pending, { currentSource: 'netease', selectedSource: 'netease' });
    const recovery = app.emit('music-player', 'error');
    await flushAsyncWork();
    assert.equal(app.resolveStreamRequestCount(), 2);
    await app.emit('playbackLoginBtn', 'click');
    if (result === 'success') pending.resolve({ url: 'https://example.test/old-account.mp3' });
    else pending.reject(new Error('old account unavailable'));
    await recovery;
    await flushAsyncWork();
    assert.equal(app.element('music-player').src, 'https://example.test/a.mp3');
    assert.equal(app.savedState().current.id, 'a');
    assert.equal(app.audioPlayCalls(), 1);
    assert.deepEqual(app.errors(), []);
  });
}

test('canceling a KuGou guest login lets the pending guest stream start', async () => {
  const pending = Promise.withResolvers();
  const state = { platform: 'kugou', loggedIn: false };
  const hash = 'AB'.repeat(16);
  const recording = { ...track(`kugou:${hash}`, '匿名点播'), source: 'kugou', sourceTrackId: hash };
  const app = await createPlaybackApp({ current: recording, selectedSource: 'kugou', volume: 0.75, mode: 'sequence' }, {
    resolveStream: () => pending.promise,
    authState: state,
    login: () => ({ platform: 'kugou', snapshot: null, state }),
  });
  await app.init();
  await flushAsyncWork();
  const playing = app.emit('playbackPlayPause', 'click');
  await flushAsyncWork();
  await app.emit('playbackLoginBtn', 'click');
  pending.resolve({ url: 'https://example.test/guest.mp3' });
  await playing;
  assert.equal(app.element('music-player').src, 'https://example.test/guest.mp3');
  assert.equal(app.audioPlayCalls(), 1);
});

test('NetEase login keeps an in-flight stream request belonging to QQ Music', async () => {
  const pending = Promise.withResolvers();
  const app = await createPlayingApp(pending, { currentSource: 'netease', selectedSource: 'netease' });
  await app.emit('playbackNext', 'click');
  await flushAsyncWork();
  await app.emit('playbackLoginBtn', 'click');
  pending.resolve({ url: 'https://example.test/qq.mp3' });
  await flushAsyncWork();
  assert.equal(app.savedState().current.id, 'b');
  assert.equal(app.element('music-player').src, 'https://example.test/qq.mp3');
});

for (const action of ['next', 'quality', 'recovery']) {
  for (const result of ['success', 'failure']) {
    test(`logout invalidates pending ${action} (${result})`, async () => {
      const pending = Promise.withResolvers();
      const app = await createPlayingApp(pending);
      let request;
      if (action === 'next') {
        request = app.emit('playbackNext', 'click');
      } else if (action === 'quality') {
        request = app.emit('playbackQualityPanel', 'click', {
          stopPropagation() {},
          target: closestTarget({ playbackQuality: 'high' }, 'data-playback-quality'),
        });
      } else {
        request = app.emit('music-player', 'error');
      }
      await flushAsyncWork();
      assert.equal(app.resolveStreamRequestCount(), 2);
      await app.emit('playbackLogoutBtn', 'click');
      const audio = app.element('music-player');
      const toasts = app.element('toast').prepended.map((item) => item.textContent);
      assert.equal(app.savedState().current, null);
      assert.equal(audio.src, '');

      if (result === 'success') pending.resolve({ url: 'https://example.test/late.mp3' });
      else pending.reject(new Error('stale playback failure'));
      await request;
      await flushAsyncWork();

      assert.deepEqual(app.errors(), []);
      assert.equal(app.savedState().current, null);
      assert.equal(audio.src, '');
      assert.equal(audio.paused, true);
      assert.equal(app.audioPlayCalls(), 1);
      assert.deepEqual(
        app.element('toast').prepended.map((item) => item.textContent),
        toasts,
      );
    });
  }
}

test('logout cancels that provider even while another provider is the current track', async () => {
  const pending = Promise.withResolvers();
  const app = await createPlayingApp(pending, { currentSource: 'netease' });
  await app.emit('playbackNext', 'click');
  await flushAsyncWork();
  await app.emit('playbackLogoutBtn', 'click');
  pending.resolve({ url: 'https://example.test/late-qq.mp3' });
  await flushAsyncWork();
  assert.equal(app.savedState().current.id, 'a');
  assert.equal(app.element('music-player').src, 'https://example.test/a.mp3');
  assert.equal(app.audioPlayCalls(), 1);
  await app.emit('music-player', 'error');
  await flushAsyncWork();
  assert.equal(app.savedState().current.id, 'a');
  assert.equal(app.audioPlayCalls(), 2, 'the retained provider can still recover its audio');
});

test('logout allows an already pending request for another provider to complete', async () => {
  const pending = Promise.withResolvers();
  const app = await createPlayingApp(pending, { nextSource: 'netease' });
  await app.emit('playbackNext', 'click');
  await flushAsyncWork();
  await app.emit('playbackLogoutBtn', 'click');
  pending.resolve({ url: 'https://example.test/netease.mp3' });
  await flushAsyncWork();
  assert.equal(app.savedState().current.id, 'b');
  assert.equal(app.element('music-player').paused, false);
  assert.equal(app.audioPlayCalls(), 2);
});

for (const accountAction of ['login', 'logout']) {
  test(`${accountAction} prevents an old account's personal content from returning to storage or the drawer`, async () => {
    const pending = Promise.withResolvers();
    const storage = new Map();
    const app = await createPlaybackApp(
      { selectedSource: 'qq' },
      {
        storage,
        homeAction: 'liked',
        authState: { platform: 'qq', loggedIn: true },
        loadHome: () => pending.promise,
      },
    );
    await app.init();
    await flushAsyncWork();
    await app.emitHomeAction();
    await app.emit(accountAction === 'login' ? 'playbackLoginBtn' : 'playbackLogoutBtn', 'click');
    pending.resolve({ tracks: [track('private-old', '旧账号私人收藏')] });
    await flushAsyncWork();
    assert.equal(storage.has('playbackCache:v2:qq:liked:201'), false);
    assert.doesNotMatch(app.element('playbackDrawerBody').innerHTML, /旧账号私人收藏/);
    assert.deepEqual(app.errors(), []);
  });
}
