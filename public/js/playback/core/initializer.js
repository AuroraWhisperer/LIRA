// 编写人：Aurora
// 初始化模块
'use strict';

import { bindAudioAssistantTrackGuard } from '../features/audio-assistant-track-guard.js';
import { getPlaybackOutput } from '../features/output-device.js';
import { getPlaybackMediaLimit } from '../utils.js';

export function createInitializer(deps) {
  const {
    playbackState,
    getPlaybackAudio,
    uiRenderer,
    renderPlayback,
    renderPlaybackProgress,
    renderFullscreenPlayer,
    savePlaybackState,
    syncPlaybackLyricWindow,
    updatePlaybackMediaSession,
    playbackNext,
    seekPlayback,
    applyRestoredTime,
    notePlaybackProgress,
    handlePlaybackError,
    flushPlaybackStateOnUnload,
    flushPlaybackStateForShutdown,
    flushWeeklySchedule = () => true,
    refreshSelectedMusicProviderState,
  } = deps;

  let playbackInitialized = false;

  async function init(setupEventHandlers, restorePlaybackState) {
    if (playbackInitialized) return;
    playbackInitialized = true;

    const audio = getPlaybackAudio();
    if (!audio) {
      playbackInitialized = false;
      return;
    }

    const output = getPlaybackOutput(audio);
    window.addEventListener('pagehide', () => output.dispose(), { once: true });

    // 初始化 UI 渲染器
    uiRenderer.init();

    // 设置全屏播放器 seek 回调
    uiRenderer.getFullscreenPlayer().setSeekCallback(seekPlayback);

    window.musicAPI?.onPrepareShutdown?.(async queryId => {
      try {
        const [playbackSaved, weeklySaved] = await Promise.all([
          flushPlaybackStateForShutdown({ sessionQuery: queryId !== undefined }),
          flushWeeklySchedule(),
        ]);
        if (playbackSaved && weeklySaved) await window.musicAPI.confirmShutdownFlush(queryId);
        else console.warn(`[Shutdown] Renderer flush incomplete (playbackSaved=${playbackSaved}, weeklySaved=${weeklySaved}).`);
      } catch (error) {
        console.warn('[Shutdown] Renderer state flush failed:', error.message || error);
      }
    });

    await restorePlaybackState();
    audio.volume = playbackState.volume;

    // 设置所有事件监听器
    setupEventHandlers();

    // 设置音频元素事件监听器
    setupAudioEventListeners(audio);

    renderPlayback();
    void refreshSelectedMusicProviderState();
  }

  function setupAudioEventListeners(audio) {
    const disposeTrackGuard = bindAudioAssistantTrackGuard({
      audio,
      getTrackKey: () => playbackState.current ? `${playbackState.current.source}:${playbackState.current.id}` : '',
    });
    window.addEventListener('pagehide', disposeTrackGuard, { once: true });
    audio.addEventListener('ratechange', () => {
      updatePlaybackMediaSession();
      renderFullscreenPlayer();
      syncPlaybackLyricWindow('transport');
    });
    audio.addEventListener('loadedmetadata', () => {
      applyRestoredTime();
      const track = playbackState.current;
      if (track && Number.isFinite(audio.duration) && getPlaybackMediaLimit(track) === Infinity) {
        track.durationMs = Math.round(audio.duration * 1000);
      }
      renderPlayback();
      savePlaybackState();
      syncPlaybackLyricWindow('loadedmetadata');
    });

    audio.addEventListener('timeupdate', () => {
      notePlaybackProgress(audio);
      renderPlaybackProgress();
      savePlaybackState();
      syncPlaybackLyricWindow('timeupdate');
      renderFullscreenPlayer();
    });

    audio.addEventListener('play', () => {
      renderPlayback();
      updatePlaybackMediaSession();
      syncPlaybackLyricWindow('transport');
    });

    audio.addEventListener('pause', () => {
      renderPlayback();
      updatePlaybackMediaSession();
      syncPlaybackLyricWindow('transport');
      savePlaybackState();
    });

    audio.addEventListener('seeking', () => {
      syncPlaybackLyricWindow('seeking');
      renderPlaybackProgress();
      uiRenderer.getFullscreenPlayer().clearLyricCue();
      renderFullscreenPlayer();
    });

    audio.addEventListener('seeked', () => {
      renderPlaybackProgress();
      renderFullscreenPlayer();
      syncPlaybackLyricWindow('seeked');
      savePlaybackState();
    });

    audio.addEventListener('ended', () => playbackNext(true));
    audio.addEventListener('error', () => handlePlaybackError());

    window.addEventListener('pagehide', flushPlaybackStateOnUnload);
  }

  async function restoreLocalFileUrls() {
    const localTracks = [];
    const collectUnresolvedLocalTrack = function (track) {
      if (track && track.source === 'local' && !track.objectUrl && track.filePath) localTracks.push(track);
    };
    collectUnresolvedLocalTrack(playbackState.current);
    (playbackState.requestedQueue || []).forEach(collectUnresolvedLocalTrack);
    (playbackState.normalQueue || []).forEach(collectUnresolvedLocalTrack);
    (playbackState.normalQueueTracks || []).forEach(collectUnresolvedLocalTrack);
    (playbackState.radioQueue || []).forEach(collectUnresolvedLocalTrack);
    (playbackState.history || []).forEach(collectUnresolvedLocalTrack);

    const filePaths = [];
    const seenPaths = {};
    for (let i = 0; i < localTracks.length; i++) {
      const filePath = localTracks[i].filePath;
      if (filePath && !seenPaths[filePath]) {
        seenPaths[filePath] = true;
        filePaths.push(filePath);
      }
    }
    if (!filePaths.length) return;
    if (!window.musicAPI || typeof window.musicAPI.resolveLocalMediaUrls !== 'function') return;

    try {
      const result = await window.musicAPI.resolveLocalMediaUrls(filePaths);
      const resultsByPath = (result && result.results) || {};
      for (let j = 0; j < localTracks.length; j++) {
        const track = localTracks[j];
        const entry = track.filePath ? resultsByPath[track.filePath] : null;
        if (entry && entry.ok) {
          track.objectUrl = entry.url;
          track.fileMissing = false;
        } else {
          track.objectUrl = '';
          track.fileMissing = true;
        }
      }
      renderPlayback();
    } catch (_) {
      // Non-fatal: local tracks will re-check on play
    }
  }

  return {
    init,
    restoreLocalFileUrls,
    flushPlaybackStateOnUnload,
  };
}
