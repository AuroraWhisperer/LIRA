import { theme } from './theme.js';
import { songs as songPanel } from './songs.js';
import { metrics } from './metrics.js';
import { todo } from './streamer-planner.js';
import { giftEffects } from './gift-effects.js';
import { other, createFeatureNavigation } from './toolbox-navigation.js';
import { danmakuTool } from './danmaku-tool.js';
import { aiAssistantSettings } from './ai-assistant-settings.js';
import { desktopLyric } from './desktop-lyric.js';
import { songImports } from './song-import.js';
import { settings } from './settings.js';
import { initClientAppearance } from './client-appearance.js';
import { initClientSettings } from './client-settings.js';
import { initPlaybackOutputSettings } from './playback-output-settings.js';
import { initAudioAssistant } from './audio-assistant.js';
import { initTopbarStatus } from './topbar-status.js';
import { display } from './display.js';
import { initComponentStyleLibraries } from './component-style-client.js';
import { initWorldClock } from './world-clock/index.js';
// 编写人：Aurora
// Admin应用统一入口 - ES6模块化版本
('use strict');

import { eventBus, Events } from '../shared/event-bus.js';
import { logger } from '../shared/logger.js';
import * as Utils from '../shared/utils.js';
import * as Theme from '../shared/theme.js';
import { initParameterRanges } from '../shared/parameter-range.js';
import { enhanceSelects } from '../shared/select-menu.js';
import { enhanceColorControls } from '../shared/color-control.js';
import { createDesktopShell } from '../desktop.js';
import * as playback from '../playback/index.js';
import { initUsageGuide } from './usage-guide.js';
import { createToolboxLifecycle } from './toolbox-lifecycle.js';
import { initDynamicLottery } from './dynamic-lottery.js';
import { initInteractiveTour } from './interactive-tour.js';
import { initGiftFrame } from './gift-frame.js';
import { initGiftFrameStyles } from './gift-frame-styles.js';
import { initGiftMotionSettings } from './gift-motion-settings.js';
import { initGuardThanks } from './gift-guard-thanks.js';
import { initGiftHistoryDrawer } from './gifts/history.js';
import { initGiftPanel, renderGiftPanel } from './gifts/index.js';
import { giftAnalysis } from './gifts/blindbox-analysis.js';
import { initSongImportUpdate } from './song-import-update.js';

import { stateService } from './state.js';
import { formsService } from './forms.js';
import { playerWorkspace } from './player-workspace.js';
import { initQueueForm } from './queue.js';
import { initSuperChatForm, disposeSuperChats } from './superchat.js';
import { createAdminStateRenderer, renderConnectionStatus } from './state-renderer.js';
import { setComponentPreviewPreparation, getComponentPreviews } from './component-preview-registry.js';
import { waitForAuthorizedAccountInitialization } from './authorized-account.js';
import { prepareComponentPreviewCanvas } from './component-preview-canvas-controller.js';
import { trackUnsavedChanges } from '../shared/unsaved-changes.js';

const desktop = createDesktopShell({
  toast: Utils.toast,
  showStackedToast: Utils.showStackedToast,
  showError: Utils.showError,
  api: Utils.api,
  showConfirmationDialog: Utils.showConfirmationDialog,
  openUpdatePage() {
    openClientSettings('settingsAboutTab');
  },
});

function openClientSettings(tabId) {
  setMainPage('otherAssistantPage');
  other.selectFeatureById('otherSettingsFeature');
  document.getElementById(tabId).click();
}

let toolboxRecovery = null;
function recoverToolboxInitialization(error) {
  if (toolboxRecovery) return toolboxRecovery;
  toolboxRecovery = Utils.showConfirmationDialog({
    variant: 'caution',
    title: '功能加载未完成',
    message: `${error.message || String(error)}\n\n请重新加载管理页后重试。尚未保存的编辑会丢失。`,
    confirmLabel: '重新加载管理页',
    cancelLabel: '暂不重载',
  }).then((confirmed) => {
    if (confirmed) window.location.reload();
  }).finally(() => { toolboxRecovery = null; });
  return toolboxRecovery;
}

let flushWeeklySchedule = () => true;
const toolbox = createToolboxLifecycle({
  loaders: {
    otherGamesFeature: () => import('./games.js').then((module) => () => module.initGames(stateService.getAppState())),
    otherPkScoreFeature: () => import('./pk-score-calculator.js').then((module) => module.initPkScoreCalculator),
    otherSongStatisticsFeature: () => import('./song-statistics.js').then((module) => module.initSongStatistics),
    otherWeeklyScheduleFeature: () => import('./weekly-schedule.js').then(module => {
      flushWeeklySchedule = module.flushWeeklySchedule;
      return module.initWeeklySchedule;
    }),
  },
  onError: Utils.showError,
  onInitError: recoverToolboxInitialization,
});
const liveComponentsNavigation = createFeatureNavigation({
  pageId: 'liveComponentsPage',
  storagePrefix: 'admin.liveComponents',
});
const loadGiftAssistant = () => import('./gift-assistant.js').then((module) => module.initGiftAssistant);
const loadInteractions = () => import('./interactions.js').then((module) => module.initInteractions);
const liveComponents = createToolboxLifecycle({
  ownerPageId: 'liveComponentsPage',
  loaders: {
    otherGiftFeature: loadGiftAssistant,
    giftDisplayFeature: loadGiftAssistant,
    giftWishesFeature: loadGiftAssistant,
    heartBoxCollectionFeature: loadGiftAssistant,
    giftSprintFeature: loadGiftAssistant,
    giftBlindboxFeature: loadGiftAssistant,
    guardThanksFeature: loadGiftAssistant,
    otherStartAnimationFeature: () => import('./start-animation.js').then((module) => module.initStartAnimation),
    otherClockFeature: () => import('./clock-card.js').then((module) => module.initClockCard),
    livePollFeature: loadInteractions,
    liveRatingFeature: loadInteractions,
    nowPlayingPage: () => import('./now-playing.js').then((module) => module.initNowPlaying),
    otherTextBoxFeature: () => import('./text-box.js').then((module) => module.initTextBoxes),
    liveRankingsFeature: () => import('./live-rankings.js').then((module) => module.initLiveRankings),
    otherOvertimeMachineFeature: () =>
      import('./overtime.js').then((module) => () => module.initOvertime(stateService.getAppState())),
  },
  onError: Utils.showError,
  onInitError: recoverToolboxInitialization,
});
let disposeAudioAssistant;
let disposeMainPageIndicator;
let disposePlaybackOutputSettings;
let disposeTopbarStatus;
// A beforeunload attempt may be cancelled while this page remains active.
window.addEventListener('pagehide', () => {
  disposeAudioAssistant?.();
  disposeMainPageIndicator?.();
  disposePlaybackOutputSettings?.();
  disposeTopbarStatus?.();
  disposeSuperChats();
  toolbox.dispose();
  liveComponents.dispose();
}, {
  once: true,
});

/**
 * 应用初始化
 */
async function initApp() {
  try {
    await initializeApp();
  } catch (error) {
    logger.error('初始化失败', error);
    Utils.showError(error);
  } finally {
    document.documentElement.classList.remove('admin-starting');
  }
}

async function initializeApp() {
  logger.debug('正在初始化...');

  stateService.setSongFiltersReader(songPanel.readSongFilters);
  desktop.initDesktopShell();
  settings.initSettingsForm();
  initClientSettings();
  initClientAppearance();
  disposePlaybackOutputSettings = initPlaybackOutputSettings();
  disposeAudioAssistant = initAudioAssistant();
  disposeTopbarStatus = initTopbarStatus({ showToast: Utils.showStackedToast });
  initWorldClock();

  enhanceSelects();
  enhanceColorControls();

  initParameterRanges();

  // 初始化导航
  initMainPages();

  // 初始化表单和工作区
  playerWorkspace.initWorkspaceControls({
    getCloseQueuePopup: () => playback.closeQueuePopup,
  });
  formsService.initTabs();
  formsService.initClickMotion();

  await Theme.loadThemeConfig();

  initPlaybackAssistant();

  // 初始化各模块表单
  initQueueForm();
  document.getElementById('queueSettingsBtn').addEventListener('click', () => {
    openClientSettings('settingsMusicTab');
    document.getElementById('queueLiveMode').focus();
  });
  initSuperChatForm();
  songPanel.initSongForm();
  initSongImportUpdate({
    imports: songImports,
    reloadSongs: () => stateService.reloadAll(),
  });
  settings.initBilibiliAuth();
  theme.initThemeForm();
  setComponentPreviewPreparation(async () => {
    danmakuTool.init({ toast: Utils.toast, reconnectBilibili: settings.reconnectBilibili });
    const [clock, overtime] = await Promise.all([import('./clock-card.js'), import('./overtime.js')]);
    clock.initClockCard();
    overtime.initOvertime(stateService.getAppState());
    await waitForAuthorizedAccountInitialization();
    const canvas = await prepareComponentPreviewCanvas(getComponentPreviews());
    trackUnsavedChanges(document.getElementById('liveComponentsPage'), () => canvas.controller.getState().presets
      .filter(preset => preset.dirty).map(preset => `直播场景 · ${preset.title}`));
    return canvas;
  });
  initComponentStyleLibraries();
  display.initDisplayForm();
  display.initOverlayUrls();
  desktopLyric.initDesktopLyricForm();
  metrics.initPerformanceMonitor();
  giftEffects.init();
  initGiftFrame();
  initGiftFrameStyles();
  initGiftMotionSettings();
  initGuardThanks();
  todo.init();
  const dynamicLottery = initDynamicLottery();
  window.addEventListener('pagehide', () => dynamicLottery.dispose(), {
    once: true,
  });
  const transitionGuideSidebar = initUsageGuide({
    showGuide() {
      setMainPage('otherAssistantPage');
      other.selectFeatureById('otherUsageGuideFeature');
    },
  });

  // 初始化交互式引导（替代旧的对话框引导）
  const interactiveTour = initInteractiveTour({ toast: Utils.toast });
  window.liraTour = interactiveTour;

  // 初始化「百宝箱」页面的通用功能导航
  other.initOtherPage({
    transitionSidebar: transitionGuideSidebar,
    onFeatureSelected: toolbox.selectFeature,
    onNavigate: setMainPage,
    danmakuTool,
    aiAssistantSettings,
    reconnectBilibili: settings.reconnectBilibili,
    persistSidebarCollapsed: (collapsed) =>
      Utils.api('/api/settings', {
        toolboxSidebarCollapsed: String(collapsed),
      }),
    persistCollapsedFeatureGroups: (groupIds) =>
      Utils.api('/api/settings', {
        toolboxCollapsedFeatureGroups: JSON.stringify(groupIds),
      }),
  });
  liveComponentsNavigation.initOtherPage({
    onFeatureSelected: liveComponents.selectFeature,
    onNavigate: (pageId) => {
      setMainPage(pageId);
      if (pageId !== 'otherAssistantPage') return;
      other.selectFeatureById('otherUsageGuideFeature');
      document.querySelector('#otherUsageGuideFeature a[href="#ug-scene-guide"]')?.click();
    },
  });
  if (['#desktopLyricPage', '#desktop-lyric', '#lyrics'].includes(initialNavigationHash)) {
    liveComponentsNavigation.selectFeatureById('desktopLyricPage');
  } else if (initialNavigationHash === '#now-playing') {
    liveComponentsNavigation.selectFeatureById('nowPlayingPage');
  }
  initGiftPanel();
  initGiftHistoryDrawer();

  eventBus.on(
    Events.STATE_LOADED,
    createAdminStateRenderer({
      renderGifts: (state, changedKeys) =>
        renderGiftPanel(
          state.gifts || {},
          state.giftSprint || {},
          state.liveStatus || {},
          state.bilibiliDiagnostics || {},
          state.settings || {},
          changedKeys,
        ),
    }),
  );
  eventBus.on(Events.SONG_UPDATED, ({ songs, languages, artists, tags, complete }) => {
    songPanel.renderSongs(songs, languages, artists, tags, { complete });
  });
  eventBus.on('ws:connected', () => renderConnectionStatus('connected'));
  eventBus.on('ws:disconnected', () => renderConnectionStatus('disconnected'));
  eventBus.on('app:shutdown', () => renderConnectionStatus('shutdown'));

  // 连接WebSocket和加载数据
  stateService.connectSocket();
  await stateService.reloadAll();

  // 首次启动时自动打开交互式引导（替代旧的对话框引导）
  if (interactiveTour.claimAutoOpen()) {
    interactiveTour.open();
  }

  // 渲染展示板主题预设
  {
    const {
      songBoardThemePresets,
      songBoardPresetLabels,
      songBoardPresetSwatches,
    } = Theme.theme;
    theme.renderPresetCards('songBoardPresets', songBoardThemePresets, songBoardPresetLabels, songBoardPresetSwatches);
  }

  logger.debug('初始化完成');
}

/**
 * 初始化播放助手
 */
function initPlaybackAssistant() {
  playback.initPlaybackAssistant({
    flushWeeklySchedule: () => flushWeeklySchedule(),
    getWeSingState: () => stateService.getAppState()?.weSing,
    toast: Utils.toast,
    showError: Utils.showError,
    readJsonResponse: Utils.readJsonResponse,
    closeFullscreenPlayer: () => playerWorkspace.closeFullscreenPlayer(),
  });
}

/**
 * 初始化主页面导航
 */
function initMainPages() {
  const buttons = document.querySelectorAll('.main-page-tab');
  if (!buttons.length) return;

  buttons.forEach((button) => {
    button.addEventListener('click', () => {
      setMainPage(button.dataset.mainPage || 'songAssistantPage');
    });
  });

  const hash = location.hash;
  initialNavigationHash = hash;
  const initialPage =
    hash === '#playback'
      ? 'playbackAssistantPage'
      : hash === '#gifts'
        ? 'giftAssistantPage'
        : ['#components', '#desktopLyricPage', '#desktop-lyric', '#lyrics', '#now-playing'].includes(hash)
          ? 'liveComponentsPage'
          : hash === '#other'
            ? 'otherAssistantPage'
            : 'songAssistantPage';
  setMainPage(initialPage);

  disposeMainPageIndicator?.();
  const syncActiveIndicator = () => {
    syncMainPageIndicator(document.querySelector('.main-page-tab.active'));
  };
  const tabs = buttons[0]?.closest?.('.main-page-tabs');
  if (tabs && typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(syncActiveIndicator);
    observer.observe(tabs);
    disposeMainPageIndicator = () => observer.disconnect();
  } else {
    window.addEventListener('resize', syncActiveIndicator, { passive: true });
    disposeMainPageIndicator = () => window.removeEventListener?.('resize', syncActiveIndicator);
  }
}

// 有效的主页面 ID 列表 — 新增页面时在此注册即可
const VALID_MAIN_PAGES = ['songAssistantPage', 'playbackAssistantPage', 'giftAssistantPage', 'liveComponentsPage', 'otherAssistantPage'];
let initialNavigationHash = '';
// 主页面 → URL hash 映射（songAssistantPage 为默认页，无需 hash）
const MAIN_PAGE_HASH_MAP = {
  playbackAssistantPage: '#playback',
  giftAssistantPage: '#gifts',
  liveComponentsPage: '#components',
  otherAssistantPage: '#other',
};
// 主页面 → body dataset 标识
const MAIN_PAGE_BODY_MAP = {
  playbackAssistantPage: 'playback',
  giftAssistantPage: 'gifts',
  songAssistantPage: 'songs',
  liveComponentsPage: 'components',
  otherAssistantPage: 'other',
};

const mainPageIndicatorCache = new WeakMap();

function syncMainPageIndicator(activeButton) {
  const tabs = activeButton?.closest('.main-page-tabs');
  if (!tabs) return;

  const tabsRect = tabs.getBoundingClientRect();
  const buttonRect = activeButton.getBoundingClientRect();
  const indicatorX = `${buttonRect.left - tabsRect.left}px`;
  const indicatorWidth = `${buttonRect.width}px`;
  const cached = mainPageIndicatorCache.get(tabs);
  if (cached?.x !== indicatorX || cached?.width !== indicatorWidth) {
    tabs.style.setProperty('--main-page-indicator-x', indicatorX);
    tabs.style.setProperty('--main-page-indicator-width', indicatorWidth);
    mainPageIndicatorCache.set(tabs, { x: indicatorX, width: indicatorWidth });
  }
  if (!tabs.classList.contains?.('indicator-ready')) {
    tabs.classList.add('indicator-ready');
  }
}

/**
 * 设置主页面
 */
function setMainPage(pageId) {
  const nextPageId = VALID_MAIN_PAGES.includes(pageId) ? pageId : 'songAssistantPage';
  if (nextPageId !== 'giftAssistantPage') giftAnalysis.close({ restoreFocus: false });

  document.querySelectorAll('.main-page').forEach((page) => {
    page.classList.toggle('active', page.id === nextPageId);
  });

  document.querySelectorAll('.main-page-tab').forEach((button) => {
    const isActive = button.dataset.mainPage === nextPageId;
    button.classList.toggle('active', isActive);
    button.setAttribute('aria-pressed', String(isActive));
    if (isActive) syncMainPageIndicator(button);
  });

  document.body.dataset.mainPage = MAIN_PAGE_BODY_MAP[nextPageId] || 'songs';
  toolbox.setPage(nextPageId);
  liveComponents.setPage(nextPageId);

  const targetHash = MAIN_PAGE_HASH_MAP[nextPageId] || '';
  if (location.hash !== targetHash) {
    history.replaceState(null, '', targetHash || location.pathname + location.search);
  }
}

// 等到 DOMContentLoaded 再启动，确保页面片段和控件均已就绪。
if (document.readyState === 'complete') {
  initApp();
} else {
  document.addEventListener('DOMContentLoaded', initApp, { once: true });
}
