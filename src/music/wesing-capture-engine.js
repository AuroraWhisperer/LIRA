'use strict';

const { performance } = require('node:perf_hooks');
const { isDeepStrictEqual } = require('node:util');
const { findCurrentLyricLine } = require('./lyric-parser');
const { normalizeLyricState } = require('./lyric-state');
const {
  ensureWeSingCacheDirectory,
  createWeSingCacheReader,
  formatLyricSource,
  normalizeWeSingLyricOffsetMs,
  safeInitialCachePath,
  safeInitialLyricOffsetMs,
  stripWeSingWindowTitle,
} = require('./wesing-cache');
const { createPowerShellWeSingMonitor } = require('./wesing-monitor');
const { createWeSingPlaybackTracker, isWeSingAudioAudible } = require('./wesing-playback-tracker');
const { resolveWeSingLyrics } = require('./wesing-lyric-resolver');
const { createWeSingQrcWatcher } = require('./wesing-qrc-watcher');
const { createWeSingDiagnostics } = require('./wesing-diagnostics');

const PLAYBACK_REFRESH_DELAY_MS = 1000;
const AUTOMATIC_REFRESH_INTERVAL_MS = 3000;
const RECONCILE_INTERVAL_MS = 30000;
const DRIVE_DISCOVERY_INTERVAL_MS = 30 * 60 * 1000;

function createWeSingCapture(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => performance.now();
  const platform = options.platform || process.platform;
  const onState = typeof options.onState === 'function' ? options.onState : () => {};
  const onTimeline = typeof options.onTimeline === 'function' ? options.onTimeline : () => {};
  const monitorFactory = options.monitorFactory || ((callback) => createPowerShellWeSingMonitor(callback));
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
  const cacheReader = createWeSingCacheReader();
  const resolveFallbackLyrics =
    typeof options.resolveFallbackLyrics === 'function' ? options.resolveFallbackLyrics : null;
  let cachePath = safeInitialCachePath(options.cachePath);
  let persistedCachePath = cachePath;
  let lyricOffsetMs = safeInitialLyricOffsetMs(options.lyricOffsetMs);
  let monitor = null;
  let playbackRefreshTimer = null;
  let playbackRefreshPending = false;
  let lyrics = [];
  let lyricArtists = [];
  let lyricDurationMs = 0;
  let refreshVersion = 0;
  let lifecycleVersion = 0;
  let windowVersion = 0;
  let pendingRefresh = Promise.resolve();
  let loadingTrackTitle = '';
  let cachePathQueue = Promise.resolve();
  let cachePathVersion = 0;
  let discoverySourceVersion = 0;
  let pendingCacheDiscovery = null;
  let pendingAutomaticRefresh = null;
  let lastAutomaticRefreshAt = -Infinity;
  let nextDiscoveryAt = 0;
  let nextDriveDiscoveryAt = 0;
  let pendingCachePaths = [];
  let nextEmptyLookupAt = 0;
  let observedSongMid = '';
  let lastEmitted;
  let lastLyrics;

  const state = {
    active: false,
    supported: platform === 'win32',
    cachePath,
    cacheReady: false,
    platformDetected: false,
    qrcReady: false,
    lyricSource: '',
    songMid: '',
    trackTitle: '',
    currentMs: 0,
    durationMs: 0,
    playing: false,
    waitingForPlayback: true,
    lyricOffsetMs,
    status: 'inactive',
    message: '全民 K 歌捕捉未启用。',
    lyricState: normalizeLyricState({ status: 'idle' }),
  };
  const playback = createWeSingPlaybackTracker(() => state.durationMs || lyricDurationMs);
  const { read: readPlaybackClock, pause: pausePlaybackClock } = playback;
  const qrcWatcher = createWeSingQrcWatcher({
    watchFactory: options.watchFactory,
    setTimer,
    clearTimer,
    getCachePath: () => cachePath,
    isActive: () => state.active,
    onRefresh: () => {
      if (!state.trackTitle) return;
      pendingRefresh = refreshLyrics(state.trackTitle);
    },
    onSongChange: () => {
      pendingRefresh = refreshSongIdentity();
    },
  });
  const { sync: syncQrcWatcher, stop: stopQrcWatcher } = qrcWatcher;
  const diagnostics = createWeSingDiagnostics({
    now, setTimer, clearTimer, logDir: options.logDir,
    getSnapshot: () => ({ ...state, lyricLineCount: lyrics.length,
      firstLineStartMs: lyrics[0]?.startMs, hasCurrentLine: Boolean(state.lyricState.lineText) }),
  });

  function supersedeCacheConfiguration() {
    cachePathVersion += 1;
    discoverySourceVersion += 1;
  }

  async function prepareConfiguration(input) {
    const nextLyricOffsetMs = Object.hasOwn(input, 'lyricOffsetMs')
      ? normalizeWeSingLyricOffsetMs(input.lyricOffsetMs)
      : undefined;
    if (Object.hasOwn(input, 'cachePath')) supersedeCacheConfiguration();
    const nextCachePath = Object.hasOwn(input, 'cachePath')
      ? await ensureWeSingCacheDirectory(input.cachePath)
      : undefined;
    return {
      cachePath: nextCachePath,
      lyricOffsetMs: nextLyricOffsetMs,
      async apply() {
        const pathChanged = nextCachePath !== undefined && nextCachePath !== cachePath;
        const offsetChanged = nextLyricOffsetMs !== undefined && nextLyricOffsetMs !== lyricOffsetMs;
        if (nextCachePath !== undefined) {
          // Discovery can start while the user's directory is still being validated.
          supersedeCacheConfiguration();
          persistedCachePath = nextCachePath;
          pendingCachePaths = [];
        }
        if (!pathChanged && !offsetChanged) return getStatus();
        if (offsetChanged) {
          lyricOffsetMs = nextLyricOffsetMs;
          state.lyricOffsetMs = lyricOffsetMs;
        }
        if (pathChanged) {
          stopQrcWatcher();
          cacheReader.clear();
          cachePath = nextCachePath;
          state.cachePath = cachePath;
          resetLyrics();
          await refresh({ discover: false });
        } else {
          updateLyricState();
          emit();
        }
        return getStatus();
      },
    };
  }

  function setCachePath(input, { authorize = () => {} } = {}) {
    supersedeCacheConfiguration();
    const update = cachePathQueue.then(async () => {
      authorize();
      const prepared = await prepareConfiguration({ cachePath: input });
      authorize();
      if (typeof options.saveCachePath === 'function') await options.saveCachePath(prepared.cachePath);
      authorize();
      const samePath = prepared.cachePath === cachePath;
      const status = await prepared.apply();
      return samePath ? refresh({ discover: false }) : status;
    });
    cachePathQueue = update.catch(() => {});
    return update;
  }

  async function setLyricOffsetMs(input, { authorize = () => {} } = {}) {
    const prepared = await prepareConfiguration({ lyricOffsetMs: input });
    authorize();
    if (typeof options.saveLyricOffsetMs === 'function') {
      await options.saveLyricOffsetMs(prepared.lyricOffsetMs);
    }
    authorize();
    return prepared.apply();
  }

  async function setActive(active) {
    const nextActive = active === true;
    if (nextActive === state.active) {
      if (nextActive) await refresh();
      return getStatus();
    }
    state.active = nextActive;
    const version = ++lifecycleVersion;
    invalidateWindowRefreshes();
    lastAutomaticRefreshAt = -Infinity;
    nextDriveDiscoveryAt = 0;
    pendingCachePaths = [];
    cacheReader.clear();
    resolveFallbackLyrics?.clear?.();
    if (!nextActive) {
      diagnostics.stop();
      stopMonitor();
      stopQrcWatcher();
      cancelPlaybackRefresh();
      loadingTrackTitle = '';
      pausePlaybackClock(now());
      state.playing = false;
      state.platformDetected = false;
      state.status = 'inactive';
      state.message = '全民 K 歌捕捉未启用。';
      updateLyricState();
      emit();
      return getStatus();
    }
    if (!state.supported) {
      state.status = 'unsupported';
      state.message = '全民 K 歌捕捉目前只支持 Windows。';
      updateLyricState();
      emit();
      return getStatus();
    }
    if (version !== lifecycleVersion || !state.active) return getStatus();
    await refresh({ discoverDrives: false });
    return getStatus();
  }

  function startMonitor() {
    if (monitor && monitor.isRunning?.() !== false) return true;
    try {
      if (!monitor) {
        const version = lifecycleVersion;
        monitor = monitorFactory((sample) => {
          if (version !== lifecycleVersion) return;
          handleMonitorSample(sample);
          diagnostics.record(sample, !sample.error && isWeSingAudioAudible(sample));
        });
      }
      monitor.start();
      return true;
    } catch (error) {
      stopMonitor();
      state.status = 'error';
      state.message = `无法启动全民 K 歌检测：${error.message || String(error)}`;
      emit();
      return false;
    }
  }

  function rememberCachePath(candidate) {
    if (candidate && !pendingCachePaths.includes(candidate)) pendingCachePaths = [...pendingCachePaths, candidate];
  }

  async function discoverCachePath(readCache, includeDriveRoots, hintedPaths) {
    const title = state.trackTitle;
    const previous = pendingCacheDiscovery;
    if (previous && previous.title === title && previous.cachePath === cachePath && previous.hintedPaths === hintedPaths) {
      if (!includeDriveRoots || previous.includeDriveRoots) return previous.promise;
      const version = windowVersion;
      const match = await previous.promise;
      if ((match && match !== previous.cachePath) || version !== windowVersion || title !== state.trackTitle || previous.cachePath !== cachePath) return match;
      return discoverCachePath(readCache, true, hintedPaths);
    }
    const requestedCachePath = cachePath;
    const discovery = Promise.resolve()
      .then(() => options.discoverCachePath({ cachePath: requestedCachePath, title, readCache, includeDriveRoots, hintedPaths }))
      .catch(() => '')
      .finally(() => {
        if (pendingCacheDiscovery?.promise === discovery) pendingCacheDiscovery = null;
      });
    pendingCacheDiscovery = { title, cachePath: requestedCachePath, includeDriveRoots, hintedPaths, promise: discovery };
    return discovery;
  }

  async function refresh({ discover = true, automatic = false, discoverDrives = true } = {}) {
    if (!automatic && state.active && state.supported && !startMonitor()) return getStatus();
    const version = windowVersion;
    const lifecycle = lifecycleVersion;
    const sourceVersion = discoverySourceVersion;
    const requestedTitle = state.trackTitle;
    const previousCachePath = cachePath;
    const previousCacheReady = state.cacheReady;
    let configurationVersion = cachePathVersion;
    let requestedCachePath = cachePath;
    const snapshots = new Map();
    const readCache = (candidate) => {
      if (!snapshots.has(candidate)) snapshots.set(candidate, cacheReader.read(candidate, requestedTitle));
      return snapshots.get(candidate);
    };
    const isConfigurationCurrent = () => lifecycle === lifecycleVersion && configurationVersion === cachePathVersion &&
      requestedCachePath === cachePath && (!discover || requestedTitle === state.trackTitle);
    const isCurrent = () => version === windowVersion && isConfigurationCurrent();
    let snapshot = await readCache(requestedCachePath);
    let cacheReady = snapshot.cacheReady;
    if (!isCurrent()) return getStatus();
    if (discover && state.active && state.supported && typeof options.discoverCachePath === 'function' &&
        (!automatic || (state.platformDetected && (pendingCachePaths.length || now() >= nextDiscoveryAt)))) {
      nextDiscoveryAt = now() + RECONCILE_INTERVAL_MS;
      const retryPaths = pendingCachePaths;
      const includeDriveRoots = discoverDrives && (!automatic || now() >= nextDriveDiscoveryAt);
      if (includeDriveRoots) nextDriveDiscoveryAt = now() + DRIVE_DISCOVERY_INTERVAL_MS;
      const detectedPath = await discoverCachePath(readCache, includeDriveRoots, retryPaths);
      const rememberInterruptedDiscovery = () => {
        // Another automatic selection can win first. Its directory must still compete with this one on fresh reads.
        if (includeDriveRoots && !isCurrent() && lifecycle === lifecycleVersion && sourceVersion === discoverySourceVersion) {
          rememberCachePath(detectedPath);
        }
      };
      if (!isCurrent()) {
        rememberInterruptedDiscovery();
        return getStatus();
      }
      if (detectedPath && (detectedPath !== cachePath || detectedPath !== persistedCachePath || !cacheReady)) {
        const update = cachePathQueue.then(async () => {
          if (!isCurrent()) return false;
          const verifiedPath = await ensureWeSingCacheDirectory(detectedPath);
          if (!isCurrent()) return false;
          if (typeof options.saveCachePath === 'function') {
            try { await options.saveCachePath(verifiedPath); }
            catch (error) { if (isCurrent()) rememberCachePath(verifiedPath); throw error; }
          }
          // A write can finish after window loss while the runtime still uses the previous path.
          persistedCachePath = verifiedPath;
          if (!isCurrent()) return false;
          if (verifiedPath === cachePath && cacheReady) return true;
          stopQrcWatcher();
          cacheReader.clear();
          cachePath = verifiedPath;
          state.cachePath = cachePath;
          requestedCachePath = cachePath;
          configurationVersion = ++cachePathVersion;
          resetLyrics();
          return true;
        });
        cachePathQueue = update.catch(() => {});
        if (!(await update.finally(rememberInterruptedDiscovery))) return getStatus();
        cacheReady = true;
        snapshot = await readCache(requestedCachePath);
        if (!isCurrent()) return getStatus();
      }
      // A concurrent scan may have discovered another directory while these were being compared.
      if (retryPaths.length) pendingCachePaths = pendingCachePaths.filter(candidate => !retryPaths.includes(candidate));
    }
    state.cacheReady = cacheReady;
    await syncQrcWatcher();
    if (!isCurrent()) return getStatus();
    if (state.active && monitor?.isRunning?.() === false) return getStatus();
    const matchingSnapshot = requestedTitle === state.trackTitle ? snapshot : undefined;
    if (automatic && previousCachePath === cachePath && previousCacheReady === cacheReady) {
      if (state.status !== 'loading') {
        if (matchingSnapshot?.logEntry && matchingSnapshot.logEntry.mid !== observedSongMid) {
          await refreshSongIdentity(matchingSnapshot.logEntry);
        } else if (state.trackTitle && !state.qrcReady && now() >= nextEmptyLookupAt) {
          pendingRefresh = refreshLyrics(state.trackTitle, matchingSnapshot);
          await pendingRefresh;
        } else if (state.status === 'empty' && cacheReady && matchingSnapshot?.logEntry) {
          // A direct mid costs one file probe and recovers late downloads even if fs.watch missed them.
          const revision = refreshVersion;
          const local = await cacheReader.loadLyrics({ cachePath, title: requestedTitle, logEntry: matchingSnapshot.logEntry }).catch(() => null);
          if (local?.lines.length && isCurrent() && revision === refreshVersion) await refreshLyrics(requestedTitle, matchingSnapshot, false, local);
        }
      }
      return getStatus();
    }
    if (!state.active) {
      emit();
      return getStatus();
    }
    if (state.platformDetected && state.trackTitle) {
      pendingRefresh = refreshLyrics(state.trackTitle, matchingSnapshot, !automatic);
      await pendingRefresh;
    } else {
      state.status = 'waiting';
      state.message = state.platformDetected
        ? '已检测到全民 K 歌，等待开始播放。'
        : state.cacheReady
          ? '缓存目录可用，等待启动全民 K 歌。'
          : '等待启动全民 K 歌；本地缓存未生成时将自动匹配在线歌词。';
      emit();
    }
    return getStatus();
  }

  function scheduleAutomaticRefresh(timestamp, immediate) {
    if (!state.supported || typeof options.discoverCachePath !== 'function') return;
    if (immediate) {
      lastAutomaticRefreshAt = -Infinity;
      nextDiscoveryAt = 0;
    }
    if (pendingAutomaticRefresh || timestamp - lastAutomaticRefreshAt < AUTOMATIC_REFRESH_INTERVAL_MS) return;
    lastAutomaticRefreshAt = timestamp;
    const version = windowVersion;
    const configurationVersion = cachePathVersion;
    const title = state.trackTitle;
    const update = refresh({ automatic: true })
      .catch((error) => {
        if (version !== windowVersion || configurationVersion !== cachePathVersion || title !== state.trackTitle || !state.active) return;
        state.message = `缓存自动检测暂未完成，将自动重试：${String(error.message || error).slice(0, 120)}`;
        emit();
      })
      .finally(() => {
        if (pendingAutomaticRefresh === update) pendingAutomaticRefresh = null;
      });
    pendingAutomaticRefresh = update;
  }

  function handleMonitorSample(sample = {}) {
    if (!state.active) return;
    if (sample.error) {
      const timestamp = now();
      pausePlaybackClock(timestamp);
      state.currentMs = readPlaybackClock(timestamp);
      state.playing = false;
      state.status = 'error';
      state.message = `全民 K 歌检测异常：${String(sample.error).slice(0, 160)}`;
      updateLyricState();
      emit();
      return;
    }

    const timestamp = now();
    const wasPlatformDetected = state.platformDetected;
    state.platformDetected = sample.detected === true;
    const title = stripWeSingWindowTitle(sample.title);
    const sampledDurationSec = Number(sample.totalSec);
    const sampledDurationMs =
      Number.isFinite(sampledDurationSec) && sampledDurationSec > 0 ? sampledDurationSec * 1000 : 0;

    if (!state.platformDetected) {
      if (wasPlatformDetected) {
        invalidateWindowRefreshes();
        if (state.status !== 'empty') {
          nextEmptyLookupAt = 0;
          resolveFallbackLyrics?.clear?.();
        }
      }
      cancelPlaybackRefresh();
      loadingTrackTitle = '';
      pausePlaybackClock(timestamp);
      state.currentMs = readPlaybackClock(timestamp);
      state.playing = false;
      state.status = 'waiting';
      state.message = '等待启动全民 K 歌客户端。';
      updateLyricState();
      emit();
      return;
    }

    const titleChanged = title !== state.trackTitle;
    const platformResumed = !wasPlatformDetected && !titleChanged;
    if (platformResumed) {
      // A manual cache scan can start while the window is absent and still carry this title.
      if (title) invalidateWindowRefreshes();
      state.currentMs = 0;
      state.playing = false;
      resetPlaybackClock(timestamp);
      // Local QRC content can change during window loss even when its mid is unchanged.
      if (state.qrcReady && state.lyricSource !== 'wesing') {
        state.status = 'ready';
        state.message = `已恢复《${title}》的歌词。`;
      } else if (title && timestamp >= nextEmptyLookupAt) {
        pendingRefresh = refreshLyrics(title);
      } else if (title) {
        state.status = 'empty';
        state.message = `暂未匹配到《${title}》的歌词，将自动重试。`;
      }
    }
    if (titleChanged) {
      discoverySourceVersion += 1;
      pendingCachePaths = [];
      cancelPlaybackRefresh();
      playbackRefreshPending = Boolean(title);
      loadingTrackTitle = '';
      state.trackTitle = title;
      state.currentMs = 0;
      state.playing = false;
      state.durationMs = sampledDurationMs;
      resetPlaybackClock(timestamp);
      resetLyrics();
      if (title) {
        state.status = 'loading';
        state.message = `正在匹配《${title}》的歌词…`;
        pendingRefresh = refreshLyrics(title);
      }
    }
    scheduleAutomaticRefresh(timestamp, titleChanged || platformResumed);

    if (!title) {
      loadingTrackTitle = '';
      pausePlaybackClock(timestamp);
      state.currentMs = readPlaybackClock(timestamp);
      state.playing = false;
      state.status = 'waiting';
      state.message = '已检测到全民 K 歌，等待开始播放。';
      updateLyricState();
      emit();
      return;
    }

    if (sampledDurationMs > 0) state.durationMs = sampledDurationMs;

    if (sample.loading === true) {
      loadingTrackTitle = title;
      resetPlaybackClock(timestamp);
      state.currentMs = 0;
      state.playing = false;
      state.message = `全民 K 歌正在加载《${title}》，歌词将在播放后开始。`;
      updateLyricState();
      emit();
      return;
    }

    if (loadingTrackTitle === title) {
      loadingTrackTitle = '';
    }

    const result = playback.sample(sample, timestamp);
    state.currentMs = result.currentMs;
    state.playing = result.playing;
    state.waitingForPlayback = result.waitingForPlayback;
    if (result.progressEvent === 'replay') {
      state.message = `检测到《${title}》重新开始，歌词已回到开头。`;
    } else if (state.qrcReady && ['advance', 'audio'].includes(result.progressEvent)) {
      state.message = `正在同步《${title}》的逐字歌词。`;
    }
    if (playbackRefreshPending && state.playing) schedulePlaybackRefresh(title);
    updateLyricState();
    emit();
  }

  function resetPlaybackClock(timestamp) {
    playback.reset(timestamp);
    state.waitingForPlayback = true;
  }

  async function refreshSongIdentity(logEntry) {
    const title = state.trackTitle;
    if (!state.active || !state.platformDetected || !title) return;
    const version = refreshVersion;
    const entry = logEntry === undefined
      ? await cacheReader.read(cachePath, title).then((snapshot) => snapshot.logEntry, () => null)
      : logEntry;
    if (!state.active || version !== refreshVersion || !entry || entry.mid === observedSongMid) return;
    cancelPlaybackRefresh();
    resetLyrics();
    observedSongMid = entry.mid;
    resetPlaybackClock(now());
    state.currentMs = 0;
    state.durationMs = 0;
    state.playing = false;
    playbackRefreshPending = true;
    await refreshLyrics(title, { logEntry: entry });
  }

  async function refreshLyrics(title, snapshot, forceOnline = false, localDownload) {
    if (!state.active || !state.platformDetected) return;
    const version = ++refreshVersion;
    const isCurrent = () => version === refreshVersion && state.active && title === state.trackTitle;
    state.status = 'loading';
    state.message = `正在匹配《${title}》的歌词…`;
    updateLyricState();
    emit();
    const { result, fallbackError, songMid } = await resolveWeSingLyrics({
      cachePath,
      title,
      cacheReady: state.cacheReady,
      durationMs: state.durationMs,
      resolveFallbackLyrics: (input, context) => isCurrent() ? resolveFallbackLyrics?.(input, context) : null,
      forceOnline,
      loadLyrics: localDownload ? () => localDownload : cacheReader.loadLyrics,
      logEntry: snapshot?.logEntry,
      readLogEntry: (path, title) => cacheReader.read(path, title).then((value) => value.logEntry),
    });
    if (!isCurrent()) return;
    observedSongMid = songMid || '';
    nextEmptyLookupAt = result?.lines.length ? 0 : now() + RECONCILE_INTERVAL_MS;
    if (!result) {
      lyrics = [];
      lyricArtists = [];
      lyricDurationMs = 0;
      state.qrcReady = false;
      state.status = 'empty';
      state.message = fallbackError
        ? `在线歌词匹配失败：${String(fallbackError.message || fallbackError).slice(0, 120)}`
        : '本地缓存和在线平台都没有找到可靠的匹配歌词。';
      publishTimeline();
      updateLyricState();
      emit();
      return;
    }
    lyrics = result.lines;
    lyricArtists = result.artists;
    lyricDurationMs = result.durationMs;
    state.lyricSource = result.source || 'wesing';
    state.songMid = result.songMid;
    state.qrcReady = lyrics.length > 0;
    if (!state.durationMs && lyricDurationMs) state.durationMs = lyricDurationMs;
    state.status = state.qrcReady ? 'ready' : 'empty';
    state.message = state.qrcReady
      ? state.lyricSource === 'wesing'
        ? `已从本地 QRC 捕捉《${title}》的逐字歌词。`
        : `已从${formatLyricSource(state.lyricSource)}匹配《${title}》的歌词。`
      : '歌词已读取，但没有可显示的内容。';
    publishTimeline();
    updateLyricState();
    emit();
  }

  function updateLyricState() {
    const durationMs = state.durationMs || lyricDurationMs;
    const lyricCurrentMs =
      durationMs > 0
        ? Math.min(durationMs, Math.max(0, state.currentMs + lyricOffsetMs))
        : Math.max(0, state.currentMs + lyricOffsetMs);
    const status = getLyricStatus();
    const previous = state.lyricState;
    if (lastLyrics === lyrics && previous.trackTitle === state.trackTitle && previous.currentMs === lyricCurrentMs &&
        previous.durationMs === durationMs && previous.playing === state.playing && previous.status === status) return;
    lastLyrics = lyrics;
    const currentLine = findCurrentLyricLine(lyrics, lyricCurrentMs);
    state.lyricState = normalizeLyricState({
      trackTitle: state.trackTitle,
      artists: lyricArtists,
      lineText: currentLine ? currentLine.text : '',
      translation: currentLine ? currentLine.translation : '',
      words: currentLine ? currentLine.words : [],
      currentMs: lyricCurrentMs,
      durationMs,
      progress: durationMs > 0 ? lyricCurrentMs / durationMs : 0,
      playing: state.playing,
      status,
    });
  }

  function getLyricStatus() {
    if (state.qrcReady) return 'ready';
    if (state.status === 'loading') return 'loading';
    if (state.status === 'empty') return 'empty';
    return 'idle';
  }

  function invalidateWindowRefreshes() {
    windowVersion += 1;
    refreshVersion += 1;
    pendingAutomaticRefresh = null;
    pendingCacheDiscovery = null;
  }

  function resetLyrics() {
    nextEmptyLookupAt = 0;
    refreshVersion += 1;
    resolveFallbackLyrics?.clear?.();
    lyrics = [];
    lyricArtists = [];
    lyricDurationMs = 0;
    state.qrcReady = false;
    state.lyricSource = '';
    state.songMid = '';
    observedSongMid = '';
    publishTimeline();
    updateLyricState();
  }

  function publishTimeline() {
    onTimeline({
      active: state.active,
      trackTitle: state.trackTitle,
      artists: lyricArtists,
      status: getLyricStatus(),
      lines: lyrics,
    });
  }

  function schedulePlaybackRefresh(title) {
    const version = windowVersion;
    playbackRefreshPending = false;
    if (playbackRefreshTimer !== null) clearTimer(playbackRefreshTimer);
    playbackRefreshTimer = setTimer(() => {
      if (version !== windowVersion) return;
      playbackRefreshTimer = null;
      if (!state.active || !state.platformDetected || state.trackTitle !== title) return;
      pendingRefresh = refreshLyrics(title);
    }, PLAYBACK_REFRESH_DELAY_MS);
    playbackRefreshTimer?.unref?.();
  }

  function cancelPlaybackRefresh() {
    if (playbackRefreshTimer !== null) {
      clearTimer(playbackRefreshTimer);
      playbackRefreshTimer = null;
    }
    playbackRefreshPending = false;
  }

  function stopMonitor() {
    if (!monitor) return;
    try {
      monitor.stop();
    } catch (_) {}
    monitor = null;
  }

  function emit() {
    if (isDeepStrictEqual(lastEmitted, state)) return;
    lastEmitted = { ...state };
    onState(getStatus());
  }

  function getStatus() {
    const lyric = state.lyricState;
    return { ...state, lyricState: { ...lyric, artists: [...lyric.artists], words: lyric.words.map((word) => ({ ...word })) } };
  }

  async function waitForRefresh() {
    await pendingAutomaticRefresh;
    await pendingRefresh;
    return getStatus();
  }

  function diagnose() {
    if (!state.supported) throw new Error('播放诊断目前只支持 Windows。');
    if (!state.active) throw new Error('请先打开全民 K 歌歌词页面，再开始播放诊断。');
    return diagnostics.start();
  }

  function stop() {
    diagnostics.stop();
    lifecycleVersion += 1;
    invalidateWindowRefreshes();
    cacheReader.clear();
    resolveFallbackLyrics?.clear?.();
    state.active = false;
    loadingTrackTitle = '';
    pausePlaybackClock(now());
    state.playing = false;
    state.platformDetected = false;
    stopMonitor();
    stopQrcWatcher();
    cancelPlaybackRefresh();
  }

  return {
    getStatus,
    diagnose,
    exportDiagnostics: diagnostics.exportReport,
    cancelDiagnostics: diagnostics.stop,
    refresh,
    setActive,
    setCachePath,
    setLyricOffsetMs,
    prepareConfiguration,
    stop,
    waitForRefresh,
  };
}

module.exports = {
  createWeSingCapture,
};
