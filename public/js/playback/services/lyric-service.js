// 编写人：Aurora
// 歌词服务 - 负责歌词加载和浏览器源同步
'use strict';

import { assertApiResponse } from '../../shared/json-response.js';
import { findLyricLineIndex } from '../../shared/lyric-line-index.js';
import { getPlaybackLyricOffsetMs, getPlaybackMediaLimit } from '../utils.js';

const MAX_PENDING_FORCED_STATES = 64;

/**
 * 歌词服务类
 */
export class LyricService {
  constructor(options = {}) {
    this.readJsonResponse = options.readJsonResponse || ((r) => r.json());
    this.lastPublishedState = '';
    this.lastPublishedAt = 0;
    this.statePublishInFlight = null;
    this.pendingState = null;
    this.forcedStateQueue = [];
    this.stateGeneration = 0;
    this.stateGenerationOffset = 0;
    this.stateSequence = 0;
    this.lastAcceptedVersion = null;
    this.lastStateTrackKey = null;
    this.lastStateLyrics = null;
    this.pendingSeek = null;
    this.lastTimelineTrackKey = null;
    this.lastTimelineLyrics = null;
    this.timelinePublishInFlight = null;
    this.pendingTimeline = null;
    this.publicationVersion = 0;
    this.windowSuspended = false;
  }

  /**
   * 加载歌曲歌词
   * @param {Object} track - 曲目信息
   * @returns {Promise<Object>} 歌词数据
   */
  async loadLyrics(track) {
    if (!track) return null;

    // 跳过本地音频或已有歌词的曲目
    if (this.isLocalTrack(track)) return null;
    if (Array.isArray(track.lyrics?.lines) && !track.lyrics.retryable) return track.lyrics;

    try {
      const response = await fetch('/api/music/lyrics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          track: this.serializeTrackForProvider(track),
        }),
      });

      const payload = await this.readJsonResponse(response, '获取歌词失败');

      assertApiResponse(response, payload, '获取歌词失败');

      return payload.data;
    } catch (error) {
      console.warn('[LyricService] load lyrics failed:', error.message || error);
      const lyrics = Array.isArray(track.lyrics?.lines) ? track.lyrics : { lines: [] };
      return { ...lyrics, retryable: true };
    }
  }

  /**
   * 查找当前时间对应的歌词行
   * @param {Object} track - 曲目信息
   * @param {number} currentMs - 当前时间（毫秒）
   * @returns {Object|null} 歌词行对象
   */
  findLyricLine(track, currentMs) {
    const lines = track && track.lyrics && Array.isArray(track.lyrics.lines) ? track.lyrics.lines : [];

    if (!lines.length) return null;

    const target = Math.max(0, Number(currentMs) || 0);
    const index = findLyricLineIndex(lines, target, line => Number(line.startMs));
    return index < 0 ? null : lines[index];
  }

  suspendWindow() {
    if (this.windowSuspended) return;
    this.windowSuspended = true;
    this.pendingSeek = null;
    this.publicationVersion += 1;
    this.stateGeneration += 1;
    this.lastTimelineTrackKey = null;
    this.lastTimelineLyrics = null;
    this.lastPublishedState = '';
    this.pendingTimeline?.resolve();
    this.pendingTimeline = null;
    this.pendingState?.resolve();
    this.pendingState = null;
    this.forcedStateQueue.splice(0).forEach((request) => request.resolve());
  }

  /**
   * 同步桌面歌词浏览器源
   * @param {Object} track - 当前曲目
   * @param {HTMLAudioElement} audio - 音频元素
   * @param {boolean|string} reason - 媒体事件；true 表示显式重新发布并重置代次
   * @returns {Promise<void>}
   */
  async syncWindow(track, audio, reason = false) {
    this.windowSuspended = false;
    const offset = getPlaybackLyricOffsetMs(track) / 1000;
    const mediaLimit = getPlaybackMediaLimit(track);
    const duration = audio && Number.isFinite(audio.duration) ? Math.min(audio.duration, mediaLimit) + offset : 0;
    const currentTime = audio && Number.isFinite(audio.currentTime) ? Math.min(audio.currentTime, mediaLimit) + offset : 0;
    const progress = duration > 0 ? currentTime / duration : 0;
    const trackKey = track ? `${track.source || ''}:${track.id || track.sourceTrackId || track.title || ''}` : '';
    const lyrics = track?.lyrics || null;
    const identityChanged = trackKey !== this.lastStateTrackKey || lyrics !== this.lastStateLyrics;
    if (identityChanged) this.publicationVersion += 1;
    if (identityChanged || reason === 'loadedmetadata') this.pendingSeek = null;
    const currentMs = Math.round(currentTime * 1000);
    const previousSeek = this.pendingSeek;
    const seeking = reason === 'seeking';
    const seeked = reason === 'seeked';
    // A control publishes its target immediately; the media element can echo it in three events.
    if (seeking && currentMs === previousSeek?.currentMs) return false;
    if (reason === 'timeupdate' && previousSeek) return false;
    if (seeked) {
      this.pendingSeek = null;
      if (currentMs === previousSeek?.currentMs) {
        await previousSeek.publication;
        if (this.stateGeneration !== previousSeek.generation) return false;
        if (this.lastAcceptedVersion?.generation === previousSeek.generation && this.lastTimelineTrackKey !== null) return false;
        // A paused element may have no more samples. A recovered timeline also needs its current state.
        return this.syncWindow(track, audio, 'transport');
      }
    }
    const discontinuity = identityChanged || reason === true || seeking || (seeked && !previousSeek);
    if (discontinuity) {
      this.stateGeneration += 1;
      this.stateSequence = 0;
    }
    this.lastStateTrackKey = trackKey;
    this.lastStateLyrics = lyrics;
    const lyricLine = this.findLyricLine(track, currentTime * 1000);
    const hasLyrics = Boolean(track?.lyrics && Array.isArray(track.lyrics.lines));
    const state = {
      trackTitle: track?.title || '',
      artists: Array.isArray(track?.artists) ? track.artists : [],
      coverUrl: track?.coverUrl || '',
      lineText: lyricLine?.text || '',
      translation: lyricLine?.translation || '',
      words: Array.isArray(lyricLine?.words) ? lyricLine.words : [],
      currentMs,
      durationMs: Math.round(duration * 1000),
      progress,
      playing: audio ? !audio.paused : false,
      playbackRate: audio?.playbackRate || 1,
      locked: false,
      generation: this.stateGeneration,
      status: !track ? 'idle' : !hasLyrics ? 'loading' : track.lyrics.lines.length > 0 ? 'ready' : 'empty',
    };

    const timelineNeedsRetry = this.lastTimelineTrackKey === null;
    const timeline = this.publishBrowserTimeline(track);
    const ordered = seeking || seeked || reason === true || reason === 'transport';
    const publication = this.publishBrowserState(state, { timeline, ordered, immediate: ordered || identityChanged || timelineNeedsRetry });
    if (seeking) this.pendingSeek = { currentMs, generation: state.generation, publication };
    await publication;
    return false;
  }

  publishBrowserTimeline(track) {
    const trackKey = track ? `${track.source || ''}:${track.id || track.sourceTrackId || track.title || ''}` : '';
    const lyrics = track?.lyrics || null;
    if (trackKey === this.lastTimelineTrackKey && lyrics === this.lastTimelineLyrics) {
      return this.pendingTimeline?.promise || this.timelinePublishInFlight;
    }

    this.lastTimelineTrackKey = trackKey;
    this.lastTimelineLyrics = lyrics;
    const hasLyrics = Boolean(lyrics && Array.isArray(lyrics.lines));
    const timeline = {
      trackTitle: track?.title || '',
      artists: Array.isArray(track?.artists) ? track.artists : [],
      coverUrl: track?.coverUrl || '',
      status: !track ? 'idle' : !hasLyrics ? 'loading' : lyrics.lines.length > 0 ? 'ready' : 'empty',
      lines: hasLyrics ? lyrics.lines : [],
    };

    const request = { timeline, publicationVersion: this.publicationVersion };
    request.promise = new Promise((resolve) => {
      request.resolve = resolve;
    });
    this.pendingTimeline?.resolve();
    this.pendingTimeline = request;
    this.flushTimelineQueue();
    return request.promise;
  }

  flushTimelineQueue() {
    if (this.timelinePublishInFlight || !this.pendingTimeline) return;
    const request = this.pendingTimeline;
    this.pendingTimeline = null;
    this.timelinePublishInFlight = Promise.resolve().then(async () => {
      try {
        const response = await fetch('/api/playback/lyric-timeline', {
          method: 'POST',
          signal: AbortSignal.timeout(10000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request.timeline),
        });
        if (!response.ok) throw new Error('同步歌词时间轴失败');
      } catch (_) {
        if (this.publicationVersion === request.publicationVersion) {
          this.lastTimelineTrackKey = null;
          this.lastTimelineLyrics = null;
        }
      } finally {
        request.resolve();
        this.timelinePublishInFlight = null;
        this.flushTimelineQueue();
      }
    });
  }

  async publishBrowserState(state, { timeline, ordered, immediate }) {
    const now = Date.now();
    if (!immediate && now - this.lastPublishedAt < 180) return;
    const roundedState = {
      ...state,
      currentMs: Math.round(Number(state.currentMs || 0)),
      progress: Math.round(Number(state.progress || 0) * 1000) / 1000,
    };
    const serialized = JSON.stringify(roundedState);
    if (!immediate && serialized === this.lastPublishedState) return;
    return new Promise((resolve) => {
      const request = { serialized, state: { ...roundedState, sequence: ++this.stateSequence }, resolve,
        timeline, ordered, publicationVersion: this.publicationVersion };
      if (immediate) {
        if (this.forcedStateQueue.length >= MAX_PENDING_FORCED_STATES) this.forcedStateQueue.shift().resolve();
        this.forcedStateQueue.push(request);
      } else {
        if (this.pendingState) this.pendingState.resolve();
        this.pendingState = request;
      }
      this.flushStateQueue();
    });
  }

  flushStateQueue() {
    if (this.statePublishInFlight) return this.statePublishInFlight;
    const request = this.forcedStateQueue.shift() || this.pendingState;
    if (!request) return null;
    if (request === this.pendingState) this.pendingState = null;
    const previous = this.lastAcceptedVersion;
    if (
      previous &&
      (request.state.generation < previous.generation ||
        (request.state.generation === previous.generation && request.state.sequence <= previous.sequence))
    ) {
      request.resolve();
      return this.flushStateQueue();
    }
    const { publicationVersion } = request;
    this.statePublishInFlight = Promise.resolve().then(async () => {
      try {
        // Queue before waiting: seeks on this timeline keep their order, even on a slow first load.
        if (request.timeline) await request.timeline;
        if (publicationVersion !== this.publicationVersion) return;
        if (!request.ordered && request.state.generation !== this.stateGeneration) return;
        this.lastPublishedState = '';
        // A rebuilt sender may trail the server. Rebase once, never spin on conflicts.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (publicationVersion !== this.publicationVersion) break;
          const state = {
            ...request.state,
            generation: request.state.generation + this.stateGenerationOffset,
          };
          if (!Number.isSafeInteger(state.generation)) break;
          const response = await fetch('/api/playback/lyric-state', {
            method: 'POST',
            signal: AbortSignal.timeout(10000),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(state),
          });
          const payload = await this.readJsonResponse(response, '同步歌词失败');
          if (publicationVersion !== this.publicationVersion) break;
          if (!response.ok || !payload?.ok || !payload.data) break;
          const nextGeneration = payload.data?.nextGeneration;
          if (nextGeneration !== undefined) {
            if (!Number.isSafeInteger(nextGeneration) || nextGeneration <= state.generation) break;
            this.stateGenerationOffset += nextGeneration - state.generation;
            continue;
          }
          if (payload.data.generation !== state.generation || payload.data.sequence !== state.sequence) break;
          this.lastAcceptedVersion = request.state;
          this.lastPublishedAt = Date.now();
          this.lastPublishedState = request.serialized;
          break;
        }
      } catch (_) {
        if (this.lastPublishedState === request.serialized) this.lastPublishedState = '';
      } finally {
        request.resolve();
        this.statePublishInFlight = null;
        this.flushStateQueue();
      }
    });
    return this.statePublishInFlight;
  }

  /**
   * 检查是否为本地音频
   * @private
   * @param {Object} track - 曲目信息
   * @returns {boolean}
   */
  isLocalTrack(track) {
    return track && track.source === 'local';
  }

  /**
   * 序列化曲目信息用于 API 调用
   * @private
   * @param {Object} track - 曲目信息
   * @returns {Object}
   */
  serializeTrackForProvider(track) {
    if (!track) return null;

    return {
      id: track.id,
      source: track.source,
      title: track.title,
      artists: track.artists,
      album: track.album,
      sourceTrackId: track.sourceTrackId,
      sourceSongId: track.sourceSongId,
      sourceAlbumId: track.sourceAlbumId,
      durationMs: track.durationMs,
    };
  }
}
