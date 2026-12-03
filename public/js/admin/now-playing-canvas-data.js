import { stateService } from './state.js';

export const NOW_PLAYING_PREVIEW_SAMPLE = { source: 'internal', trackTitle: '把此刻唱成一首歌', artists: ['示例歌手'], coverUrl: '', playing: true };
export let nowPlayingPreviewMode = 'live';
const listeners = new Set();

function previewData() {
  const nowPlaying = nowPlayingPreviewMode === 'sample' ? NOW_PLAYING_PREVIEW_SAMPLE : stateService.getAppState()?.nowPlaying;
  return { mode: nowPlayingPreviewMode, nowPlaying: nowPlaying?.trackTitle ? nowPlaying : null };
}

function publish() {
  const data = previewData();
  for (const receive of listeners) receive(data);
}

export function setNowPlayingPreviewMode(value) {
  if (nowPlayingPreviewMode === value) return;
  nowPlayingPreviewMode = value;
  syncTrackListener();
  publish();
}

function syncTrackListener() {
  if (listeners.size && nowPlayingPreviewMode === 'live') window.addEventListener('app:now-playing', publish);
  else window.removeEventListener('app:now-playing', publish);
}

export function subscribeNowPlayingPreview(emit) {
  listeners.add(emit);
  syncTrackListener();
  emit(previewData());
  return () => {
    listeners.delete(emit);
    syncTrackListener();
  };
}
