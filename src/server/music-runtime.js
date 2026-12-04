'use strict';

const { createPublicError } = require('../shared/public-error');

const { createMusicProviderRegistry } = require('../music/provider-registry');
const { createMusicCatalogService } = require('../music/music-catalog-service');
const { createLyricsService } = require('../music/lyrics-service');
const { normalizeLyricTimeline } = require('../music/lyric-timeline');
const { normalizeLyricState } = require('../music/lyric-state');
const { createWeSingCapture } = require('../music/wesing-capture');
const { createWeSingOnlineLyricResolver } = require('../music/wesing-online-lyrics');
const { discoverWeSingCachePath } = require('../music/wesing-cache-discovery');
const { createExternalClientLyricResolver } = require('../music/external-client-lyrics');
const { createQQClientCapture } = require('../music/qq-client-capture');
const { createNeteaseClientCapture } = require('../music/netease-client-capture');
const { createTimedClientCapture } = require('../music/timed-client-capture');
const { createKugouClientMonitor } = require('../music/kugou-client-monitor');
const { LYRIC_SOURCES, chooseLyricSource } = require('../music/lyric-source-selection');

function buildMusicRuntime({ dataDir, runtimeOptions = {}, settingsStore, webSocketHub, onLyricsChanged, onNowPlayingChanged,
  isAuthorized = () => true }) {
  const catalogService = createMusicCatalogService({ apiCacheDir: dataDir.apiCacheDir });
  const lyricsService = createLyricsService({ lyricCacheDir: dataDir.lyricCacheDir });
  let musicRegistry = createMusicProviderRegistry();
  const candidates = Object.fromEntries(LYRIC_SOURCES.map((source) => [source, {
    playing: false, available: false, coverUrl: '', state: normalizeLyricState({}), timeline: normalizeLyricTimeline({}),
  }]));
  let lyricState = candidates.internal.state;
  let lyricTimeline = candidates.internal.timeline;
  let lastCheckedTimeline = lyricTimeline;
  let deliveredState = { ...lyricState, timelineGeneration: 0 };
  let deliveredTimeline = { ...lyricTimeline, timelineGeneration: 0 };
  let lyricGeneration = 0;
  let lyricSequence = 0;
  let internalGeneration = 0;
  let internalSequence = 0;
  let lyricSource = 'internal';
  let nowPlaying = { source: 'internal', trackTitle: '', artists: [], coverUrl: '', playing: false };
  let selection = 'auto';
  let started = false;
  let stopped = false;
  let sourceSnapshot = '';

  function publishNowPlaying() {
    const candidate = candidates[lyricSource];
    const { trackTitle, artists } = candidate.state;
    const playing = candidate.playing === true;
    if (nowPlaying.source === lyricSource && nowPlaying.trackTitle === trackTitle &&
        nowPlaying.coverUrl === candidate.coverUrl && nowPlaying.playing === playing &&
        nowPlaying.artists.length === artists.length && artists.every((artist, i) => artist === nowPlaying.artists[i])) return;
    nowPlaying = { source: lyricSource, trackTitle, artists: [...artists], coverUrl: candidate.coverUrl, playing };
    webSocketHub.broadcast({ type: 'now-playing', state: nowPlaying });
    onNowPlayingChanged?.();
  }

  function publishCurrentState() {
    if (lyricSource === 'internal' && internalGeneration > lyricGeneration) {
      lyricGeneration = internalGeneration;
      lyricSequence = 0;
    }
    lyricState = { ...candidates[lyricSource].state, generation: lyricGeneration, sequence: ++lyricSequence };
    // A baseline between timeline and state events must retain the sample's original pairing.
    deliveredState = { ...lyricState, timelineGeneration: deliveredTimeline.timelineGeneration };
    webSocketHub.broadcast({ type: 'lyric-state', state: deliveredState });
  }

  function publishCurrentTimeline(force = false) {
    const timeline = candidates[lyricSource].timeline;
    if (!force && timeline === lastCheckedTimeline) return false;
    const previous = lastCheckedTimeline;
    lastCheckedTimeline = timeline;
    if (!force && JSON.stringify(timeline) === JSON.stringify(previous)) return false;
    lyricGeneration++;
    lyricSequence = 0;
    lyricTimeline = timeline;
    deliveredTimeline = { ...timeline, timelineGeneration: lyricGeneration };
    webSocketHub.broadcast({ type: 'lyric-timeline', timeline: deliveredTimeline });
    return true;
  }

  function updateSource(changedSource, stateChanged = false, sourceStatusChanged = false) {
    if (stopped) return;
    const next = chooseLyricSource(selection, lyricSource, candidates);
    const switched = next !== lyricSource;
    lyricSource = next;
    if (switched || changedSource === lyricSource) {
      const timelineChanged = publishCurrentTimeline(switched);
      if (switched || stateChanged) publishCurrentState();
      if (timelineChanged || switched || stateChanged) onLyricsChanged?.();
    }
    publishNowPlaying();
    broadcastLyricSource(sourceStatusChanged);
  }

  function acceptExternalState(source, status, input) {
    if (stopped) return;
    const candidate = candidates[source];
    // Source controls need transitions. A source event still contains the complete current clocks.
    const { currentMs, lyricState: captureLyric, ...sourceStatus } = status;
    const signature = JSON.stringify([sourceStatus, captureLyric?.artists, captureLyric?.status]);
    const sourceStatusChanged = candidate.statusSignature !== signature;
    candidate.statusSignature = signature;
    candidate.state = normalizeLyricState(input);
    candidate.coverUrl = normalizeCoverUrl(status.coverUrl);
    candidate.playing = status.active && status.playing === true;
    candidate.available = status.active && (status.detected === true || status.platformDetected === true) && Boolean(status.trackTitle);
    updateSource(source, true, sourceStatusChanged);
  }

  function acceptExternalTimeline(source, timeline) {
    if (stopped) return;
    candidates[source].timeline = normalizeLyricTimeline(timeline);
    updateSource(source);
  }

  const { weSingCachePath, weSingLyricOffsetMs } = settingsStore.getSettings(['weSingCachePath', 'weSingLyricOffsetMs']);
  const weSingCapture = createWeSingCapture({
    logDir: dataDir.logDir,
    cachePath: weSingCachePath,
    lyricOffsetMs: weSingLyricOffsetMs,
    platform: runtimeOptions.weSingPlatform || process.platform,
    monitorFactory: runtimeOptions.weSingMonitorFactory,
    discoverCachePath: runtimeOptions.weSingCacheDiscovery || discoverWeSingCachePath,
    resolveFallbackLyrics: runtimeOptions.weSingLyricResolver || createWeSingOnlineLyricResolver({
      getRegistry: () => musicRegistry, catalogService, lyricsService,
      getPreferences() {
        const settings = settingsStore.getSettings(['weSingLyricSource', 'weSingSmartLyricMatch']);
        return { preferredPlatform: settings.weSingLyricSource, smartMatch: settings.weSingSmartLyricMatch };
      },
    }),
    saveCachePath: (cachePath) => settingsStore.setSetting('weSingCachePath', cachePath),
    saveLyricOffsetMs: (offsetMs) => settingsStore.setSetting('weSingLyricOffsetMs', String(offsetMs)),
    onState(state) {
      if (stopped) return;
      webSocketHub.broadcast({ type: 'wesing-state', state });
      acceptExternalState('wesing', state, state.lyricState);
    },
    onTimeline: (timeline) => acceptExternalTimeline('wesing', timeline),
  });
  const qqClientCapture = createQQClientCapture({
    platform: runtimeOptions.qqClientPlatform || process.platform,
    monitorFactory: runtimeOptions.qqClientMonitorFactory,
    resolveLyrics: runtimeOptions.qqClientLyricResolver || createExternalClientLyricResolver({
      platform: 'qq', getRegistry: () => musicRegistry, catalogService, lyricsService,
    }),
    onState: (status, state) => acceptExternalState('qq-client', status, state),
    onTimeline: (timeline) => acceptExternalTimeline('qq-client', timeline),
  });
  const neteaseClientCapture = createNeteaseClientCapture({
    platform: runtimeOptions.neteaseClientPlatform || process.platform,
    monitorFactory: runtimeOptions.neteaseClientMonitorFactory,
    resolveLyrics: runtimeOptions.neteaseClientLyricResolver || createExternalClientLyricResolver({
      platform: 'netease', getRegistry: () => musicRegistry, catalogService, lyricsService,
    }),
    onState: (status, state) => acceptExternalState('netease-client', status, state),
    onTimeline: (timeline) => acceptExternalTimeline('netease-client', timeline),
  });
  const resolveKugouLyrics = runtimeOptions.kugouClientLyricResolver ||
    ((track, signal) => musicRegistry.get('kugou').resolveExternalLyrics(track, signal));
  const kugouClientCapture = createTimedClientCapture({
    name: '酷狗',
    platform: runtimeOptions.kugouClientPlatform || process.platform,
    monitorFactory: runtimeOptions.kugouClientMonitorFactory || createKugouClientMonitor,
    readTrackId: (sample) => /^[a-f\d]{32}$/i.test(sample.sourceTrackId || '') ? sample.sourceTrackId.toUpperCase() : '',
    resolveLyrics: (track, signal) => isAuthorized() ? resolveKugouLyrics(track, signal) : null,
    onState: (status, state) => acceptExternalState('kugou-client', status, state),
    onTimeline: (timeline) => acceptExternalTimeline('kugou-client', timeline),
  });
  const captures = { 'qq-client': qqClientCapture, 'netease-client': neteaseClientCapture,
    wesing: weSingCapture, 'kugou-client': kugouClientCapture };

  function getLyricSource() {
    return { source: lyricSource, selection,
      playingSources: LYRIC_SOURCES.filter((source) => candidates[source].playing),
      qqClient: qqClientCapture.getStatus(), neteaseClient: neteaseClientCapture.getStatus(),
      weSing: weSingCapture.getStatus(), kugouClient: kugouClientCapture.getStatus() };
  }

  function broadcastLyricSource(sourceStatusChanged) {
    const key = `${lyricSource}:${selection}:${LYRIC_SOURCES.map((source) => Number(candidates[source].playing)).join('')}`;
    if (!sourceStatusChanged && key === sourceSnapshot) return;
    sourceSnapshot = key;
    webSocketHub.broadcast({ type: 'lyric-source', state: getLyricSource() });
  }

  async function start() {
    if (started) return;
    started = true;
    stopped = false;
    await Promise.all(Object.values(captures).filter((capture) => capture.getStatus().supported &&
      (capture !== kugouClientCapture || isAuthorized()))
      .map((capture) => capture.setActive(true)));
  }

  async function selectLyricSource(source) {
    if (source !== 'auto' && !LYRIC_SOURCES.includes(source)) throw createPublicError('歌词来源无效。');
    if (captures[source]?.getStatus().supported === false) throw createPublicError('外部播放器采集仅支持 Windows。');
    selection = source;
    updateSource();
    return getLyricSource();
  }

  return {
    catalogService,
    lyricsService,
    start,
    setKugouCaptureAuthorized(active) {
      if (started && !stopped && kugouClientCapture.getStatus().supported) {
        kugouClientCapture.setActive(active && isAuthorized());
      }
    },
    weSingCapture: {
      ...weSingCapture,
      async setActive(active) {
        if (active) {
          if (!weSingCapture.getStatus().active) await weSingCapture.setActive(true);
          await selectLyricSource('wesing');
        } else if (selection === 'wesing') {
          await selectLyricSource('auto');
        }
        return weSingCapture.getStatus();
      },
    },
    getLyricSource,
    selectLyricSource,
    async refreshLyricSource(source) {
      if (source !== undefined && !captures[source]) throw createPublicError('外部播放器来源无效。');
      const targets = source ? [captures[source]] : captures[lyricSource] ? [captures[lyricSource]] : Object.values(captures);
      await Promise.all(targets.filter((capture) => capture.getStatus().supported).map((capture) => capture.refresh()));
      return getLyricSource();
    },
    stop() {
      stopped = true;
      started = false;
      for (const capture of Object.values(captures)) capture.stop();
    },
    getMusicRegistry: () => musicRegistry,
    setMusicRegistry(options = {}) {
      musicRegistry = createMusicProviderRegistry(options);
    },
    getLyricState: () => lyricState,
    getLyricTimeline: () => lyricTimeline,
    getLyricDelivery: () => ({ lyricState: deliveredState, lyricTimeline: deliveredTimeline }),
    getNowPlayingState: () => nowPlaying,
    publishLyricState(input) {
      const state = normalizeLyricState(input);
      if (state.generation > 0 || state.sequence > 0) {
        if (state.generation < internalGeneration ||
            (state.generation === internalGeneration && state.sequence <= internalSequence)) {
          return { ...candidates.internal.state, nextGeneration: Math.max(internalGeneration, lyricGeneration) + 1 };
        }
        internalGeneration = state.generation;
        internalSequence = state.sequence;
      } else {
        internalSequence++;
      }
      candidates.internal.state = { ...state, generation: internalGeneration, sequence: internalSequence };
      candidates.internal.coverUrl = normalizeCoverUrl(input?.coverUrl);
      candidates.internal.playing = state.playing;
      candidates.internal.available = Boolean(state.trackTitle);
      updateSource('internal', true);
      return candidates.internal.state;
    },
    publishLyricTimeline(input) {
      const timeline = normalizeLyricTimeline(input);
      const changed = JSON.stringify(timeline) !== JSON.stringify(candidates.internal.timeline);
      if (changed) {
        candidates.internal.timeline = timeline;
        internalGeneration = Math.max(internalGeneration, lyricGeneration) + 1;
        internalSequence = 0;
        // Keep the last measured playback intent, but never pair new lyrics with
        // the previous track's text or clock while the matching state is in flight.
        candidates.internal.state = normalizeLyricState({ trackTitle: timeline.trackTitle, artists: timeline.artists,
          status: timeline.trackTitle ? 'loading' : 'idle', generation: internalGeneration });
        candidates.internal.available = Boolean(timeline.trackTitle);
        if (!timeline.trackTitle) candidates.internal.playing = false;
      }
      candidates.internal.coverUrl = normalizeCoverUrl(input?.coverUrl);
      updateSource('internal', changed);
      return candidates.internal.timeline;
    },
  };
}

function normalizeCoverUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) return '';
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
}

module.exports = { buildMusicRuntime };
