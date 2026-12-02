'use strict';

import { createPlaybackStateActions } from '../state/actions.js';

export function createPlaybackQueueCoordinator({
  playbackState,
  stateActions: suppliedStateActions,
  queueManager,
  savePlaybackState,
  renderPlayback,
  getPlaybackAudio,
  syncPlaybackLyricWindow,
  invalidatePlaybackRequests,
  invalidateImports,
  playPlaybackTrack,
  ensurePlaybackRadioQueueFilled,
  toast,
}) {
  const stateActions =
    suppliedStateActions ||
    createPlaybackStateActions(playbackState, {
      save: savePlaybackState,
      render: renderPlayback,
    });

  function resetAudio() {
    const audio = getPlaybackAudio();
    if (!audio) return;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }

  function rebuildPlaybackShuffleOrder() {
    return queueManager.rebuildShuffleOrder();
  }

  async function startPlaybackCollection(tracks, selectedIndex, queueType, queueTitle = '', queueSourceKey = '', radioOffset,
    { waitForStream = false } = {}) {
    if (!Array.isArray(tracks) || !tracks.some(Boolean)) return;
    const origin = queueType === 'radio' ? 'radio' : 'normal';
    function commitCollection() {
      invalidateImports?.();
      stateActions.clearCurrent();
      stateActions.clearPending();
      const track = queueManager.startCollection(tracks, selectedIndex, queueType, queueTitle, queueSourceKey, radioOffset);
      rebuildPlaybackShuffleOrder();
      return track;
    }
    if (waitForStream) {
      return playPlaybackTrack(tracks[selectedIndex], { origin, commitQueueTrack: commitCollection });
    }
    resetAudio();
    const track = commitCollection();
    savePlaybackState();
    await playPlaybackTrack(track, { origin });
    if (queueType === 'radio') ensurePlaybackRadioQueueFilled();
  }

  function clearPlaybackQueue() {
    invalidatePlaybackRequests();
    invalidateImports?.();
    resetAudio();
    stateActions.clearCurrent();
    stateActions.clearPending();
    stateActions.clearHistory();
    queueManager.clearQueue();
    stateActions.commit();
    syncPlaybackLyricWindow();
  }

  function appendPlaybackTracks(tracks) {
    queueManager.appendTracks(tracks);
  }

  function insertPlaybackTracksNext(tracks) {
    queueManager.insertTracksNext(tracks);
    queueManager.rebuildShuffleOrder();
  }

  function insertAndPlayPlaybackTrack(track) {
    if (!track) return;
    if (playbackState.queueType === 'radio') {
      const tracks = [track, ...playbackState.displayHistory.filter(item => item.id !== track.id)];
      return startPlaybackCollection(tracks, 0, 'playlist', '历史播放', '', undefined, { waitForStream: true });
    }
    return playPlaybackTrack(track, { origin: 'normal', commitQueueTrack: () => queueManager.insertPlayingTrack(track) });
  }

  function takeNextPlaybackTrack() {
    const result = queueManager.takeNext();
    if (result && playbackState.queueType === 'radio') {
      ensurePlaybackRadioQueueFilled();
    }
    return result;
  }

  function jumpToPlaylistTrack(index, dailySourceKey) {
    const track = playbackState.normalQueueTracks?.[index];
    if (!track) return;
    playPlaybackTrack(track, { origin: 'normal', playlistIndex: index, dailySourceKey });
  }

  function playPlaybackQueueTrack(origin, index) {
    if (origin !== queueManager.getActiveOrigin() || !Number.isInteger(index)) return;
    const track = queueManager.getActiveQueue()[index];
    if (!track) return;
    return playPlaybackTrack(track, {
      origin,
      commitQueueTrack: () => queueManager.takeQueueTrack(origin, queueManager.getActiveQueue().indexOf(track))?.track,
    });
  }

  function queuePlaybackTrack(track, action, options = {}) {
    if (!track) return;
    if (action === 'play') {
      insertAndPlayPlaybackTrack(track);
      return;
    }
    if (action === 'requested') {
      insertPlaybackTracksNext([{ ...track, requestedBy: options.requestedBy || '手动添加' }]);
      toast('已插入当前歌曲之后');
    } else if (action === 'radio') {
      startPlaybackCollection([track], 0, 'radio');
      toast('已切换到电台队列');
      return;
    } else {
      appendPlaybackTracks([track]);
      rebuildPlaybackShuffleOrder();
      toast('已加入当前队列');
    }
    savePlaybackState();
    renderPlayback();
  }

  return {
    startPlaybackCollection,
    appendPlaybackTracks,
    insertPlaybackTracksNext,
    insertAndPlayPlaybackTrack,
    takeNextPlaybackTrack,
    playPlaybackQueueTrack,
    clearPlaybackQueue,
    jumpToPlaylistTrack,
    queuePlaybackTrack,
    rebuildPlaybackShuffleOrder,
  };
}
