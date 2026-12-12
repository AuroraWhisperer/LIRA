// 编写人：Aurora
// 播放控制器主模块 - 编排层
'use strict';

// ── 基础设施导入 ──
import { UIRenderer } from './ui/index.js';
import { createInitialState } from './state/manager.js';
import { createPlaybackStateActions } from './state/actions.js';
import { StorageManager } from './state/storage.js';
import { QueueManager } from './queue/manager.js';
import { ProviderManager } from './provider/manager.js';
import { ContentLoader } from './content/loader.js';
import { LocalFileManager } from './local/manager.js';
import { CacheManager } from './cache/manager.js';
import { PlaybackConfig } from './config.js';

// ── 服务导入 ──
import { SearchService } from './services/search-service.js';
import { StreamService } from './services/stream-service.js';
import { LyricService } from './services/lyric-service.js';
import { MatchService } from './services/match-service.js';
import { ImportService } from './services/import-service.js';
import { HomeService } from './services/home-service.js';
import { WeSingService } from './services/wesing-service.js';

// ── 核心模块导入 ──
import { createInitializer } from './core/initializer.js';
import { createEventHandlers } from './core/event-handlers.js';
import { createRenderer } from './core/renderer.js';
import { createPlaybackQueueCoordinator } from './core/queue-coordinator.js';
import { createPlaybackActionAdapters } from './core/action-adapters.js';

// ── 功能模块导入 ──
import { createPlaybackControls } from './features/playback-controls.js';
import { createStreamHandler } from './features/stream-handler.js';
import { createRadioMode } from './features/radio-mode.js';
import { createSearchHandler } from './features/search-handler.js';
import { createHomeHandler } from './features/home-handler.js';
import { createPendingHandler } from './features/pending-handler.js';
import { createImportHandler } from './features/import-handler.js';
import { createMatchHandler } from './features/match-handler.js';

// ── 操作模块导入 ──
import { createProviderOperations } from './operations/provider-operations.js';
import { createStatePersistence } from './operations/state-persistence.js';
import { createPlaylistOperations } from './operations/playlist-operations.js';
import { createCacheOperations } from './operations/cache-operations.js';

// ── 共享工具导入 ──
import * as Utils from '../shared/utils.js';
import { escapeHtml } from '../shared/html-escape.js';
import { formatBytes } from '../shared/display-format.js';

export function createPlaybackController(initialOptions = {}) {
  // ══════════════════════════════════════════════════════════════
  // SECTION 1 — 工具函数提取
  // ══════════════════════════════════════════════════════════════
  const value = Utils.value;

  const toast = initialOptions.toast || Utils.toast;
  const showError = initialOptions.showError || Utils.showError;
  const readJsonResponse = initialOptions.readJsonResponse || Utils.readJsonResponse;

  // ══════════════════════════════════════════════════════════════
  // SECTION 2 — 配置常量
  // ══════════════════════════════════════════════════════════════
  const playbackRadioRefillThreshold = PlaybackConfig.RADIO_REFILL_THRESHOLD;
  const playbackRadioRefillBatchSize = PlaybackConfig.RADIO_REFILL_BATCH_SIZE;
  const playbackStreamRefreshMarginMs = PlaybackConfig.STREAM_REFRESH_MARGIN_MS;
  const playbackStreamMaxRetries = PlaybackConfig.STREAM_MAX_RETRIES;

  // ══════════════════════════════════════════════════════════════
  // SECTION 3 — 管理器和服务的创建
  // ══════════════════════════════════════════════════════════════
  const storageManager = new StorageManager();
  const playbackState = createInitialState();

  const statePersistence = createStatePersistence({
    playbackState,
    toast: (...args) => toast(...args),
    getPlaybackAudio: () => document.getElementById('music-player'),
  });
  const savePlaybackState = statePersistence.savePlaybackState;
  const stateActions = createPlaybackStateActions(playbackState, {
    save: savePlaybackState,
    render: () => renderPlayback(),
  });

  const providerManager = new ProviderManager({
    state: playbackState,
    onStateChange: renderPlayback,
    onError: (error) => showError(error),
  });
  providerManager.setJsonResponseReader((r, msg) => readJsonResponse(r, msg));

  const cacheManager = new CacheManager();

  function applyBackgroundHomeUpdate(update) {
    if (homeService.getHomeState().action !== update.action) return;
    if (playbackState.selectedSource !== update.platform) return;
    if (!homeService.applyBackgroundUpdate(update)) return;
    renderPlaybackHomeResults(update.action, update.title);
  }

  const contentLoader = new ContentLoader({
    state: playbackState,
    cacheManager,
    readJsonResponse: (r, msg) => readJsonResponse(r, msg),
    onBackgroundUpdate: applyBackgroundHomeUpdate,
  });

  const localFileManager = new LocalFileManager({
    onError: (error) => showError(error),
  });

  const queueManager = new QueueManager({
    state: playbackState,
    radioRefillThreshold: playbackRadioRefillThreshold,
    radioRefillBatchSize: playbackRadioRefillBatchSize,
  });

  const searchService = new SearchService({
    state: playbackState,
    onError: (e) => showError(e),
    readJsonResponse: (r, m) => readJsonResponse(r, m),
    toast: (m) => toast(m),
  });

  const streamService = new StreamService({
    refreshMarginMs: playbackStreamRefreshMarginMs,
    maxRetries: playbackStreamMaxRetries,
    onError: (e) => showError(e),
    readJsonResponse: (r, m) => readJsonResponse(r, m),
    toast: (m) => toast(m),
  });

  const lyricService = new LyricService({
    readJsonResponse: (r, m) => readJsonResponse(r, m),
  });

  const matchService = new MatchService({
    state: playbackState,
    stateActions,
    readJsonResponse: (r, m) => readJsonResponse(r, m),
  });

  const importService = new ImportService({
    matchService,
    readJsonResponse: (r, m) => readJsonResponse(r, m),
  });

  const homeService = new HomeService({
    state: playbackState,
    contentLoader,
    onError: (e) => showError(e),
    readJsonResponse: (r, m) => readJsonResponse(r, m),
  });

  const uiRenderer = new UIRenderer();
  const weSingService = new WeSingService({
    onStateChange: () => {
      if (playbackState.selectedSource === 'wesing') {
        void providerOperations.refreshSelectedMusicProviderState();
      }
    },
    showError: (error) => showError(error),
    toast: (message) => toast(message),
    readJsonResponse: (response, message) => readJsonResponse(response, message),
  });

  function getPlaybackAudio() {
    return document.getElementById('music-player');
  }

  // ══════════════════════════════════════════════════════════════
  // SECTION 4 — 渲染模块
  // ══════════════════════════════════════════════════════════════
  const rendererModule = createRenderer({
    uiRenderer,
    playbackState,
    getPlaybackAudio,
    lyricService,
    searchService,
    homeService,
    weSingService,
    escapeHtml,
  });

  // 直接从渲染模块导出渲染函数
  const renderPlaybackProgress = rendererModule.renderPlaybackProgress;
  const renderFullscreenPlayer = rendererModule.renderFullscreenPlayer;
  const renderPlaybackSearchResults = rendererModule.renderPlaybackSearchResults;
  const renderPlaybackHomeResults = rendererModule.renderPlaybackHomeResults;
  const renderPlaybackMatchResults = rendererModule.renderPlaybackMatchResults;

  // ══════════════════════════════════════════════════════════════
  // SECTION 5 — 独立功能模块
  // ══════════════════════════════════════════════════════════════
  const cacheOperations = createCacheOperations({
    readJsonResponse,
    formatBytes,
    toast,
    showError,
  });

  const matchHandler = createMatchHandler({
    matchService,
    showError,
    value,
    renderPlaybackMatchResults: (data) => renderPlaybackMatchResults(data),
  });

  const searchHandler = createSearchHandler({
    searchService,
    getPendingAccountChange: () => providerOperations.getPendingAccountChange(),
    value,
    toast,
    renderPlaybackSearchResults: () => renderPlaybackSearchResults(),
  });

  const homeHandler = createHomeHandler({
    playbackState,
    stateActions,
    homeService,
    uiRenderer,
    toast,
    showError,
    savePlaybackState,
    renderPlayback: () => renderPlayback(),
    renderPlaybackHomeResults: (...args) => renderPlaybackHomeResults(...args),
  });

  const importHandler = createImportHandler({
    playbackState,
    importService,
    showError,
    toast,
  });

  const pendingHandler = createPendingHandler({
    playbackState,
    stateActions,
    savePlaybackState,
    renderPlayback: () => renderPlayback(),
  });

  // ══════════════════════════════════════════════════════════════
  // SECTION 6 — Provider 与歌单操作
  // ══════════════════════════════════════════════════════════════
  const providerOperations = createProviderOperations({
    playbackState,
    stateActions,
    providerManager,
    cacheManager,
    weSingService,
    savePlaybackState,
    renderPlayback: () => renderPlayback(),
    getPlaybackAudio,
    invalidatePlaybackRequests: (source) => playbackControls.invalidatePlaybackRequests(source),
    invalidateProviderSearch: (source) => {
      if (playbackState.selectedSource === source) searchHandler.resetPlaybackSearchResults();
    },
    invalidateProviderContent: (source) => {
      contentLoader.invalidatePlatform(source);
      if (playbackState.selectedSource === source) {
        homeHandler.closePlaybackDrawer();
        const body = document.getElementById('playbackDrawerBody');
        if (body) body.textContent = '';
      }
    },
    toast,
    showError,
    U: Utils,
  });

  const playlistOperations = createPlaylistOperations({
    playbackState,
    homeService,
    toast,
    showError,
    readJsonResponse,
    escapeHtml,
    renderPlaybackHomeResults: (...args) => renderPlaybackHomeResults(...args),
  });

  // ══════════════════════════════════════════════════════════════
  // SECTION 7 — 渲染与延迟绑定包装函数
  // ══════════════════════════════════════════════════════════════
  function renderPlayback() {
    rendererModule.renderPlayback(providerOperations.getAuthState(), providerOperations.getProviderHealth());
  }

  async function syncPlaybackLyricWindow(reason) {
    const audio = getPlaybackAudio();
    const track = playbackState.current || null;
    await lyricService.syncWindow(track, audio, reason);
  }

  function playPlaybackTrack(...args) {
    return playbackControls.playPlaybackTrack(...args);
  }

  function ensurePlaybackRadioQueueFilled(...args) {
    return radioMode.ensurePlaybackRadioQueueFilled(...args);
  }

  function updatePlaybackMediaSession() {
    rendererModule.updatePlaybackMediaSession(togglePlayback, playbackPrevious, () => playbackNext(false));
  }

  // ══════════════════════════════════════════════════════════════
  // SECTION 8 — 队列操作模块 + 包装器
  // ══════════════════════════════════════════════════════════════
  const queueCoordinator = createPlaybackQueueCoordinator({
    playbackState,
    stateActions,
    queueManager,
    savePlaybackState,
    renderPlayback: () => renderPlayback(),
    getPlaybackAudio,
    syncPlaybackLyricWindow: () => syncPlaybackLyricWindow(),
    invalidatePlaybackRequests: () => playbackControls.invalidatePlaybackRequests(),
    invalidateImports: () => importHandler.invalidateImports(),
    playPlaybackTrack: (...args) => playPlaybackTrack(...args),
    ensurePlaybackRadioQueueFilled: (...args) => ensurePlaybackRadioQueueFilled(...args),
    toast,
  });
  const {
    takeNextPlaybackTrack,
    playPlaybackQueueTrack,
    clearPlaybackQueue,
    jumpToPlaylistTrack,
    rebuildPlaybackShuffleOrder,
  } = queueCoordinator;

  // ══════════════════════════════════════════════════════════════
  // SECTION 9 — 功能适配器
  // ══════════════════════════════════════════════════════════════
  const actionAdapters = createPlaybackActionAdapters({
    homeHandler,
    searchHandler,
    pendingHandler,
    importHandler,
    queueCoordinator,
    playlistOperations,
    providerOperations,
    savePlaybackState,
    renderPlayback: () => renderPlayback(),
    playPlaybackTrack: (...args) => playPlaybackTrack(...args),
  });
  const {
    loadPlaybackHomeContent,
    loadPlaybackPlaylistTracks,
    refreshPlaybackHomeContent,
    handlePlaybackHomeBulkAction,
    handlePlaybackHomeTrackAction,
    handlePlaybackSearchAction,
    handlePlaybackPendingAction,
    importSongQueueToPlayback,
  } = actionAdapters;

  // ══════════════════════════════════════════════════════════════
  // SECTION 10 — 播放控制模块
  // ══════════════════════════════════════════════════════════════
  const playbackControls = createPlaybackControls({
    playbackState,
    stateActions,
    queueManager,
    getPlaybackAudio,
    showError,
    toast,
    lyricService,
    localFileManager,
    streamService,
    savePlaybackState,
    renderPlayback,
    renderPlaybackProgress,
    updatePlaybackMediaSession,
    syncPlaybackLyricWindow,
    getPlaybackAuthState: () => providerOperations.getAuthState(),
    rebuildPlaybackShuffleOrder,
    U: Utils,
  });
  const togglePlaybackRaw = playbackControls.togglePlayback;
  const playbackPrevious = playbackControls.playbackPrevious;
  const playbackNextRaw = playbackControls.playbackNext;
  const changePlaybackQuality = playbackControls.changePlaybackQuality;

  // ══════════════════════════════════════════════════════════════
  // SECTION 11 — 流处理 & 电台模块
  // ══════════════════════════════════════════════════════════════
  const streamHandler = createStreamHandler({
    streamService,
    playbackState,
    stateActions,
    getPlaybackAudio,
    createPlaybackRequestGuard: playbackControls.createPlaybackRequestGuard,
    playPlaybackTrack,
    playbackNext,
  });

  const radioMode = createRadioMode({
    playbackState,
    toast: (...args) => toast(...args),
    queueManager,
    getResolvingRadioTrack: playbackControls.getResolvingRadioTrack,
    readJsonResponse,
    playbackRadioRefillThreshold,
    playbackRadioRefillBatchSize,
    savePlaybackState,
    renderPlayback,
  });

  // ══════════════════════════════════════════════════════════════
  // SECTION 12 — 回调注入（包装需要注入回调的函数）
  // ══════════════════════════════════════════════════════════════
  function togglePlayback() {
    return togglePlaybackRaw(takeNextPlaybackTrack, () => providerOperations.showPlaybackLoginPrompt());
  }

  function playbackNext(fromEnded, options) {
    return playbackNextRaw(fromEnded, takeNextPlaybackTrack, ensurePlaybackRadioQueueFilled, options);
  }

  // ══════════════════════════════════════════════════════════════
  // SECTION 13 — 初始化器 & 事件处理器
  // ══════════════════════════════════════════════════════════════
  const eventHandlersModule = createEventHandlers({
    closeFullscreenPlayer: initialOptions.closeFullscreenPlayer,
    playbackState,
    stateActions,
    getPlaybackAudio,
    savePlaybackState,
    renderPlayback,
    resetPlaybackSearchResults: searchHandler.resetPlaybackSearchResults,
    handlePlaybackPendingAction,
    renderFullscreenPlayer,
    syncPlaybackLyricWindow,
    clearPlaybackQueue,
    importSongQueueToPlayback,
    playbackPrevious,
    playbackNext,
    togglePlayback,
    changePlaybackQuality,
    suspendPlaybackForExternalSource: () => playbackControls.suspendPlaybackForExternalSource(),
    setWeSingSelected: (selected) => weSingService.setSelected(selected),
    addCurrentTrackToPlaylist: () => playlistOperations.addCurrentTrackToPlaylist(),
    loginSelectedMusicProvider: () => providerOperations.loginSelectedMusicProvider(),
    logoutSelectedMusicProvider: () => providerOperations.logoutSelectedMusicProvider(),
    checkSelectedMusicProviderHealth: (options) => providerOperations.checkSelectedMusicProviderHealth(options),
    clearPlaybackMusicCache: () => cacheOperations.clearPlaybackMusicCache(),
    runPlaybackMatchTest: () => matchHandler.runPlaybackMatchTest(),
    runPlaybackSearch: () => searchHandler.runPlaybackSearch(),
    clearPlaybackSearch: () => searchHandler.clearPlaybackSearch(),
    loadPlaybackHomeContent,
    toggleQueuePopup: () => homeHandler.toggleQueuePopup(),
    closeQueuePopup: () => homeHandler.closeQueuePopup(),
    closePlaybackDrawer: () => homeHandler.closePlaybackDrawer(),
    playbackDrawerGoBack: () => homeHandler.playbackDrawerGoBack(),
    refreshPlaybackHomeContent,
    handlePlaybackHomeBulkAction,
    loadPlaybackPlaylistTracks,
    toggleTrackMenu: (index) => homeHandler.toggleTrackMenu(index),
    closeTrackMenu: (restoreFocus) => homeHandler.closeTrackMenu(restoreFocus),
    handlePlaybackHomeTrackAction,
    handlePlaybackSearchAction,
    playPlaybackQueueTrack: (origin, index) => playPlaybackQueueTrack(origin, uiRenderer.getQueuePopup().renderedQueue[index]),
    jumpToPlaylistTrack,
    rebuildPlaybackShuffleOrder,
    refreshSelectedMusicProviderState: () => providerOperations.refreshSelectedMusicProviderState(),
  });

  const playbackInitializer = createInitializer({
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
    handlePlaybackError: streamHandler.handlePlaybackError,
    seekPlayback: playbackControls.seekPlayback,
    applyRestoredTime: playbackControls.applyRestoredTime,
    notePlaybackProgress: playbackControls.notePlaybackProgress,
    flushPlaybackStateOnUnload: statePersistence.flushPlaybackStateOnUnload,
    flushPlaybackStateForShutdown: statePersistence.flushPlaybackStateForShutdown,
    flushWeeklySchedule: initialOptions.flushWeeklySchedule,
    refreshSelectedMusicProviderState: () => providerOperations.refreshSelectedMusicProviderState(),
  });

  async function restorePlaybackState() {
    const restored = await storageManager.restoreState();
    if (restored) stateActions.restore(restored);
    if (storageManager.serverSnapshotStatus === 'unavailable') {
      statePersistence.requireQueueEditBeforeSave();
    } else if (restored && storageManager.serverSnapshotStatus === 'empty') {
      savePlaybackState();
    }
    if (restored) await playbackInitializer.restoreLocalFileUrls();
  }

  // ══════════════════════════════════════════════════════════════
  // SECTION 14 — 公共 API
  // ══════════════════════════════════════════════════════════════
  return {
    init: async () => {
      weSingService.init(initialOptions.getWeSingState?.());

      await playbackInitializer.init(
        eventHandlersModule.setupEventHandlers,
        restorePlaybackState,
      );
    },

    closeQueuePopup: () => homeHandler.closeQueuePopup(),
  };
}
