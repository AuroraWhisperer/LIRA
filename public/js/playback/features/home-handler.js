// 编写人：Aurora
// 首页/Drawer 处理模块
'use strict';

import { createPlaybackStateActions } from '../state/actions.js';
import { findSourcePlaylistIndex, matchesLegacyDailyTracks, samePlaylistEntry, sourcePlaylistTracks } from '../queue/playlist-entries.js';

import * as PlaybackUtils from '../utils.js';
import { HomeService, isKugouAccessDenied } from '../services/home-service.js';
import { renderHomeTrackRow } from '../ui/components.js';

function normalizeHomeTrack(track) {
  return track.source === 'local' ? { ...track } : PlaybackUtils.normalizeOnlineTrack(track);
}

function sourcePlaylistTrackAt(items, index) {
  const selected = normalizeHomeTrack(items[index]);
  let occurrence = 0;
  for (let i = 0; i < index; i++) {
    if (PlaybackUtils.getHomeTrackId(items[i]) === selected.id) occurrence++;
  }
  selected.playlistOccurrence = occurrence;
  return selected;
}

/**
 * 创建首页处理模块
 * @param {Object} deps - 依赖对象
 * @returns {Object} 首页处理函数集合
 */
export function createHomeHandler(deps) {
  const {
    playbackState,
    homeService,
    uiRenderer,
    toast,
    showError,
    savePlaybackState,
    renderPlayback,
    renderPlaybackHomeResults,
  } = deps;
  const stateActions =
    deps.stateActions ||
    createPlaybackStateActions(playbackState, {
      save: savePlaybackState,
      render: renderPlayback,
    });
  let dismissTrackMenu = null;
  let trackMenuTimer = null;
  let homeContentRequest = 0;

  // === Drawer 管理 ===
  function openPlaybackDrawer(title, subtitle, loading, loadingHint = '') {
    closeTrackMenu();
    homeService.clearHistory();
    uiRenderer.getDrawer().open(title, subtitle, loading, loadingHint);
  }

  function closePlaybackDrawer() {
    homeContentRequest++;
    closeTrackMenu();
    uiRenderer.getDrawer().close();
    homeService.clearHomeState();
    homeService.clearHistory();
  }

  function playbackDrawerGoBack() {
    const request = ++homeContentRequest;
    closeTrackMenu();
    const previous = homeService.goBack();
    if (previous?.reload) {
      openLoadingHomeDrawer(previous.action);
      return readHomeAction(previous.action, request, previous.page);
    }
    if (previous) {
      renderPlaybackHomeResults(previous.action, previous.title);
    } else {
      closePlaybackDrawer();
    }
  }

  function updateDrawerActions(showPlayAll, action = '') {
    uiRenderer.getDrawer().updateActions(showPlayAll, action);
  }

  function setPlaybackDrawerLoading(message) {
    uiRenderer.getDrawer().setLoading(message);
  }

  function setPlaybackDrawerError(message) {
    uiRenderer.getDrawer().setError(message);
  }

  // === 队列弹窗管理 ===
  function closeQueuePopup() {
    uiRenderer.getQueuePopup().close();
  }

  function toggleQueuePopup() {
    const queuePopup = uiRenderer.getQueuePopup();
    const drawer = uiRenderer.getDrawer();

    // 如果要打开播放队列，先关闭抽屉
    if (!queuePopup.isOpen && drawer.drawer?.classList.contains('open')) {
      closePlaybackDrawer();
    }

    queuePopup.toggle();
    if (queuePopup.isOpen) {
      queuePopup.render(playbackState);
      if (playbackState.queueType === 'playlist') {
        queuePopup.scrollToCurrent();
      }
    }
  }

  // === 本地播放历史 ===
  function loadPlaybackLocalRecentHistory() {
    document.querySelectorAll('[data-playback-home-action]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.playbackHomeAction === 'recent');
    });

    const result = homeService.loadLocalRecentHistory();
    openPlaybackDrawer('LIRA 本机最近播放', `${result.items.length} 首`, false);

    const body = document.getElementById('playbackDrawerBody');
    if (!body) return;

    if (!result.items.length) {
      body.innerHTML = '<p class="playback-drawer-state playback-drawer-empty ui-caption">暂无播放记录</p>';
      updateDrawerActions(false);
      return;
    }

    body.innerHTML = result.items
      .map((track, index) => renderHomeTrackRow(track, index, 'home', result.action))
      .join('');
    updateDrawerActions(true);
  }

  // === 首页内容加载 ===
  function openLoadingHomeDrawer(action) {
    openPlaybackDrawer(HomeService.getActionName(action), '正在加载...', true, '首次加载会稍慢');
  }

  function showHomeReadError(error, action, refreshing = false) {
    if (isKugouAccessDenied(playbackState.selectedSource, error)) {
      openPlaybackDrawer(HomeService.getActionName(action), '', false);
    } else if (refreshing && playbackState.selectedSource === 'kugou' && action === 'daily'
        && homeService.getHomeState().items.length) {
      renderPlaybackHomeResults(homeService.getHomeState().action);
      showError(error);
      return;
    }
    setPlaybackDrawerError(error.message || String(error));
    showError(error);
  }

  /**
   * @param {string} action - 加载的动作类型
   * @param {Function} getAuthState - 获取认证状态的函数
   */
  async function loadPlaybackHomeContent(action, getAuthState) {
    const request = ++homeContentRequest;
    if (action === 'recent') {
      loadPlaybackLocalRecentHistory();
      return;
    }

    const source = playbackState.selectedSource;
    if (source === 'kugou') openLoadingHomeDrawer(action);
    const authState = await getAuthState();
    if (source !== playbackState.selectedSource || request !== homeContentRequest) return;
    if (!authState?.loggedIn) {
      if (source === 'kugou') closePlaybackDrawer();
      toast('请先登录播放器');
      return;
    }
    if (source !== 'kugou') openLoadingHomeDrawer(action);
    return readHomeAction(action, request);
  }

  async function readHomeAction(action, request, page) {
    document.querySelectorAll('[data-playback-home-action]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.playbackHomeAction === action);
    });

    try {
      const result = await homeService.loadContent(action, page);
      if (result?.stale || request !== homeContentRequest) return;
      renderPlaybackHomeResults(result.action);
    } catch (error) {
      if (request === homeContentRequest) showHomeReadError(error, action);
    }
  }

  async function loadPlaybackPlaylistTracks(index) {
    const request = ++homeContentRequest;
    const homeState = homeService.getHomeState();
    const playlist = homeState.items[index];
    if (!playlist) return;

    setPlaybackDrawerLoading(`正在打开歌单：${playlist.title || playlist.id}`);

    try {
      const result = await homeService.loadPlaylistTracks(index);
      if (result?.stale || request !== homeContentRequest) return;
      renderPlaybackHomeResults(result.action, result.title);
    } catch (error) {
      if (request === homeContentRequest) showHomeReadError(error, 'playlist-tracks');
    }
  }

  async function refreshPlaybackHomeContent() {
    const request = ++homeContentRequest;
    const action = homeService.getHomeState().action;
    setPlaybackDrawerLoading('正在刷新...');

    try {
      const result = await homeService.refreshContent();
      if (result?.stale || request !== homeContentRequest) return;
      renderPlaybackHomeResults(result.action);
    } catch (error) {
      if (request === homeContentRequest) showHomeReadError(error, action, true);
    }
  }

  // === Home 交互 ===
  function getHomeCollectionContext(homeState) {
    const currentPlaylist = homeState.action === 'playlist-tracks' ? homeService.getCurrentPlaylist() : null;
    const title = currentPlaylist?.title || HomeService.getActionName(homeState.action);
    const source = homeState.action === 'recent' ? 'local' : playbackState.selectedSource || 'qq';
    const sourceId =
      homeState.action === 'playlist-tracks' ? `playlist:${currentPlaylist?.id || title}` : homeState.action;
    // Both radio providers cap the home request to 50 tracks per page.
    const radioOffset = homeState.action === 'radio' ? Math.max(1, Math.min(50, homeState.page || 1)) * 50 : undefined;
    const sourceKey = homeState.action === 'daily'
      ? `${source}:daily:${JSON.stringify(homeState.items.map((track) => track.id))}`
      : `${source}:${sourceId}`;
    return { title, sourceKey, radioOffset };
  }

  /**
   * @param {string} action - 批量操作类型
   * @param {Object} queueCallbacks - 队列操作回调
   */
  function handlePlaybackHomeBulkAction(action, queueCallbacks) {
    const homeState = homeService.getHomeState();
    if (homeState.itemType !== 'track' || !homeState.items.length) return;

    let tracks = homeState.items.map(normalizeHomeTrack);
    if (homeState.action !== 'radio' && (action === 'play-all' || action === 'shuffle-all')) {
      tracks = sourcePlaylistTracks(tracks);
    }
    if (action === 'shuffle-all') {
      tracks = PlaybackUtils.shuffleTracks(tracks);
      stateActions.setMode('shuffle');
    }

    if (action === 'play-all' || action === 'shuffle-all') {
      const queueType = homeState.action === 'radio' ? 'radio' : 'playlist';
      const collection = getHomeCollectionContext(homeState);
      queueCallbacks.startPlaybackCollection(tracks, 0, queueType, collection.title, collection.sourceKey, collection.radioOffset);
      toast(
        queueType === 'radio' ? `开始播放电台，共载入 ${tracks.length} 首` : `开始播放歌单，共 ${tracks.length} 首`,
      );
    } else {
      queueCallbacks.appendPlaybackTracks(tracks);
      queueCallbacks.rebuildPlaybackShuffleOrder();
      stateActions.commit();
      toast(`已加入 ${tracks.length} 首到当前队列`);
    }
  }

  // === 轨道菜单 ===
  function closeTrackMenu(restoreFocus = false) {
    clearTimeout(trackMenuTimer);
    trackMenuTimer = null;
    dismissTrackMenu?.(restoreFocus);
    dismissTrackMenu = null;
  }

  function toggleTrackMenu(index) {
    const menu = document.querySelector(`[data-playback-home-track-menu-for="${index}"]`);
    if (!menu) return;

    const menuButton = document.querySelector(`[data-playback-home-track-menu-index="${index}"]`);

    const isHidden = menu.hasAttribute('hidden');
    closeTrackMenu();

    if (isHidden) {
      menu.classList.remove('opens-up');
      menu.removeAttribute('hidden');
      menuButton?.setAttribute('aria-expanded', 'true');
      const bodyBounds = document.getElementById('playbackDrawerBody')?.getBoundingClientRect();
      const buttonBounds = menuButton?.getBoundingClientRect();
      if (bodyBounds && buttonBounds) {
        const availableBelow = bodyBounds.bottom - buttonBounds.bottom;
        const availableAbove = buttonBounds.top - bodyBounds.top;
        menu.classList.toggle('opens-up', availableBelow < menu.getBoundingClientRect().height + 4 &&
          availableAbove > availableBelow);
      }
      menu.querySelector('[role="menuitem"]')?.focus({ preventScroll: true });
      const outsideClick = (event) => {
        if (!event.target.closest('.track-menu-wrapper')) closeTrackMenu();
      };
      dismissTrackMenu = (restoreFocus) => {
        menu.setAttribute('hidden', '');
        menuButton?.setAttribute('aria-expanded', 'false');
        document.removeEventListener('click', outsideClick);
        if (restoreFocus) menuButton?.focus();
      };
      trackMenuTimer = setTimeout(() => {
        trackMenuTimer = null;
        document.addEventListener('click', outsideClick);
      }, 0);
    } else {
      menu.setAttribute('hidden', '');
      menuButton?.setAttribute('aria-expanded', 'false');
      menuButton?.focus();
    }
  }

  // === 轨道操作 ===
  /**
   * 处理首页轨道的交互操作
   * @param {string} action - 操作类型
   * @param {number} index - 轨道索引
   * @param {Object} callbacks - 回调函数集合
   */
  function handlePlaybackHomeTrackAction(action, index, callbacks) {
    const track = homeService.getItemByIndex(index);
    if (!track) return;
    closeTrackMenu(true);

    if (action === 'remove') {
      const homeState = homeService.getHomeState();
      void callbacks.removeTrackFromPlaylist(track, homeState.action);
      return;
    }

    if (action === 'add-to-playlist') {
      void callbacks.addTrackToPlaylist(track);
      return;
    }

    const homeState = homeService.getHomeState();

    if (action === 'play-context' || action === 'play') {
      const current = playbackState.current;
      if (homeState.action === 'recent' && playbackState.queueType === 'queue' &&
          current?.source === track.source && samePlaylistEntry(current, track)) {
        callbacks.playPlaybackTrack(current, { origin: playbackState.currentOrigin });
        return;
      }
      const queueType = homeState.action === 'radio' ? 'radio' : 'playlist';
      const collection = getHomeCollectionContext(homeState);
      if (queueType === 'playlist' && playbackState.queueType === 'playlist') {
        const previousKey = playbackState.queueSourceKey;
        const legacyRecent = homeState.action === 'recent' && ['qq:recent', 'netease:recent'].includes(previousKey);
        const legacyDaily = homeState.action === 'daily' && previousKey === `${playbackState.selectedSource}:daily` &&
          matchesLegacyDailyTracks(playbackState.normalQueueTracks, homeState.items);
        if (previousKey === collection.sourceKey || legacyRecent || legacyDaily) {
          const activeIndex = findSourcePlaylistIndex(playbackState.normalQueueTracks, sourcePlaylistTrackAt(homeState.items, index),
            homeState.action === 'recent' ? track : null, playbackState.playlistIndex);
          if (activeIndex >= 0) {
            callbacks.jumpToPlaylistTrack(activeIndex, homeState.action === 'daily' ? collection.sourceKey : undefined);
            return;
          }
        }
      }
      const items = homeState.items.map(normalizeHomeTrack);
      const tracks = queueType === 'playlist' ? sourcePlaylistTracks(items) : items;
      callbacks.startPlaybackCollection(tracks, index, queueType, collection.title, collection.sourceKey, collection.radioOffset,
        { waitForStream: homeState.action === 'daily' });
      return;
    }

    callbacks.queuePlaybackTrack(normalizeHomeTrack(track), action, {
      requestedBy: '音乐首页',
    });
  }

  return {
    // Drawer management
    openPlaybackDrawer,
    closePlaybackDrawer,
    playbackDrawerGoBack,
    updateDrawerActions,
    setPlaybackDrawerLoading,
    setPlaybackDrawerError,
    // Queue popup
    closeQueuePopup,
    toggleQueuePopup,
    // Content loading
    loadPlaybackLocalRecentHistory,
    loadPlaybackHomeContent,
    loadPlaybackPlaylistTracks,
    refreshPlaybackHomeContent,
    // Interactions
    handlePlaybackHomeBulkAction,
    handlePlaybackHomeTrackAction,
    toggleTrackMenu,
    closeTrackMenu,
  };
}
