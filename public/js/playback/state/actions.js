'use strict';

import { PlaybackConfig } from '../config.js';
import { getQueueTrackKey, isAccountMusicSource } from '../utils.js';
import { samePlaylistEntry } from '../queue/playlist-entries.js';

// One owner for current track, history, preferences and pending requests.
// QueueManager owns queue transitions. Readers keep the same state identity.
export function createPlaybackStateActions(state, { save = () => {}, render = () => {} } = {}) {
  function playableTracks() {
    return [state.current, ...state.requestedQueue, ...state.normalQueue, ...state.normalQueueTracks,
      ...state.radioQueue, ...state.history, ...state.displayHistory];
  }

  return {
    restore(snapshot) {
      Object.assign(state, snapshot);
    },
    selectSource(source) {
      state.selectedSource = source;
      if (isAccountMusicSource(source)) state.lastOnlineSource = source;
    },
    setImportPlatform(platform) {
      state.importPlatform = isAccountMusicSource(platform) ? platform : 'auto';
    },
    setMode(mode) {
      state.mode = mode;
    },
    setVolume(volume) {
      state.volume = volume;
    },
    setQuality(source, quality) {
      state.qualityPreferences[source] = quality;
    },
    clearDisplayHistory() {
      state.displayHistory = [];
    },
    clearHistory() {
      state.history = [];
    },
    clearPending() {
      state.pendingRequests = [];
    },
    setImportedSongRequestKeys(keys) {
      state.importedSongRequestKeys = keys;
    },
    addPending(request) {
      state.pendingRequests.push(request);
      const key = request.songRequestKey;
      if (key && !state.importedSongRequestKeys.includes(key)) state.importedSongRequestKeys.push(key);
    },
    removePending(index) {
      return state.pendingRequests.splice(index, 1)[0];
    },
    takePrevious() {
      return state.history.pop();
    },
    selectTrack(track, origin) {
      state.current = track;
      state.currentOrigin = origin;
    },
    beginTrack(track, options = {}) {
      if (state.current && !options.fromHistory && (state.queueType === 'playlist'
        ? !samePlaylistEntry(state.current, track)
        : getQueueTrackKey(state.current) !== getQueueTrackKey(track))) {
        state.history = [...state.history, state.current].slice(-PlaybackConfig.HISTORY_MAX_SIZE);
      }
      if (!options.fromHistory) {
        state.displayHistory = [
          { ...track, playedAt: Date.now() },
          ...state.displayHistory.filter((item) => item.id !== track.id),
        ].slice(0, PlaybackConfig.DISPLAY_HISTORY_MAX_SIZE);
      }
      state.current = track;
      state.currentOrigin = options.origin || state.currentOrigin || 'normal';
    },
    setRestoredTime(time) {
      state.restoredTime = time;
    },
    clearCurrent() {
      state.current = null;
      state.currentOrigin = '';
      state.restoredTime = 0;
    },
    setLyrics(trackId, lyrics) {
      if (state.current?.id !== trackId) return false;
      state.current.lyrics = lyrics || { lines: [] };
      return true;
    },
    forgetProviderStreams(source) {
      playableTracks().forEach((track) => {
        if (track?.source !== source) return;
        delete track.playUrl;
        delete track.playUrlExpireAt;
      });
    },
    forgetLocalFileUrl(url) {
      for (const track of playableTracks()) {
        if (track?.source === 'local' && track.objectUrl === url) track.objectUrl = '';
      }
    },
    commit() {
      save();
      render();
    },
  };
}
