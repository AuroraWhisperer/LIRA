// 编写人：Aurora
// 事件处理模块
'use strict';

import { createPlaybackStateActions } from '../state/actions.js';

import * as PlaybackUtils from '../utils.js';
import * as PlaybackComponents from '../ui/components.js';
import { dangerConfirm } from '../../shared/confirmation-dialog.js';
import { bindMusicSettings } from '../ui/music-settings.js';

function menuNavigationIndex(key, currentIndex, itemCount) {
  if (key === 'Home') return 0;
  if (key === 'End') return itemCount - 1;
  if (key === 'ArrowUp') return Math.max(0, currentIndex - 1);
  return Math.min(itemCount - 1, currentIndex + 1);
}

export function createEventHandlers(deps) {
  const {
    playbackState,
    getPlaybackAudio,
    savePlaybackState,
    renderPlayback,
    resetPlaybackSearchResults,
    renderFullscreenPlayer,
    syncPlaybackLyricWindow,
    clearPlaybackQueue,
    importSongQueueToPlayback,
    playbackPrevious,
    playbackNext,
    togglePlayback,
    changePlaybackQuality,
    suspendPlaybackForExternalSource,
    setWeSingSelected,
    addCurrentTrackToPlaylist,
    loginSelectedMusicProvider,
    logoutSelectedMusicProvider,
    checkSelectedMusicProviderHealth,
    clearPlaybackMusicCache,
    runPlaybackMatchTest,
    runPlaybackSearch,
    clearPlaybackSearch,
    handlePlaybackPendingAction,
    loadPlaybackHomeContent,
    toggleQueuePopup,
    closeQueuePopup,
    closeFullscreenPlayer,
    closePlaybackDrawer,
    playbackDrawerGoBack,
    refreshPlaybackHomeContent,
    handlePlaybackHomeBulkAction,
    loadPlaybackPlaylistTracks,
    toggleTrackMenu,
    closeTrackMenu,
    handlePlaybackHomeTrackAction,
    handlePlaybackSearchAction,
    playPlaybackQueueTrack,
    jumpToPlaylistTrack,
    rebuildPlaybackShuffleOrder,
    refreshSelectedMusicProviderState,
  } = deps;
  const stateActions =
    deps.stateActions ||
    createPlaybackStateActions(playbackState, {
      save: savePlaybackState,
      render: renderPlayback,
    });

  function setupEventHandlers() {
    setupPlaybackControlButtons();
    setupProviderButtons();
    setupPendingConfirmButtons();
    setupHomeButtons();
    setupQueuePopupButtons();
    setupDrawerButtons();
    setupSourceTabs();
    setupSearchButtons();
    setupQueueListEvents();
    setupModeButton();
    setupQualityControls();
    bindMusicSettings(stateActions, changePlaybackQuality);
    setupVolumeControls();
    setupSeekControl();
  }

  function setupPlaybackControlButtons() {
    document.getElementById('playerFullscreen')?.addEventListener('playback:fullscreen-open', renderFullscreenPlayer);
    document.getElementById('playbackClearQueue')?.addEventListener('click', async () => {
      const hasContent = playbackState.current || ['normalQueue', 'normalQueueTracks', 'radioQueue', 'pendingRequests', 'history']
        .some((key) => playbackState[key]?.length);
      if (!hasContent) {
        clearPlaybackQueue();
        return;
      }
      const confirmed = await dangerConfirm({
        title: '停止播放并清空队列？',
        message: '将立即停止当前音乐，清空播放队列、待确认点歌和上一首记录。已处理及本次清掉的待确认点歌，在点歌队列仍存在期间都不会重新导入。',
        keeps: ['最近播放（播放历史抽屉）、点歌队列和歌库'],
        confirmLabel: '停止并清空',
      });
      if (confirmed) clearPlaybackQueue();
    });
    document.getElementById('playbackImportSongQueue')?.addEventListener('click', importSongQueueToPlayback);
    document.getElementById('songQueueImportPlayback')?.addEventListener('click', importSongQueueToPlayback);
    document.getElementById('playbackPrev')?.addEventListener('click', playbackPrevious);
    document.getElementById('playbackNext')?.addEventListener('click', () => playbackNext(false));
    document.getElementById('playbackPlayPause')?.addEventListener('click', togglePlayback);
    document.getElementById('playbackAddToPlaylistBtn')?.addEventListener('click', addCurrentTrackToPlaylist);
  }

  function setupProviderButtons() {
    document.getElementById('playbackLoginBtn')?.addEventListener('click', loginSelectedMusicProvider);
    document.getElementById('playbackLogoutBtn')?.addEventListener('click', logoutSelectedMusicProvider);
    document.getElementById('playbackHealthBtn')?.addEventListener('click', checkSelectedMusicProviderHealth);
    document.getElementById('playbackClearCacheBtn')?.addEventListener('click', clearPlaybackMusicCache);
    document.getElementById('playbackMatchBtn')?.addEventListener('click', runPlaybackMatchTest);
  }

  function setupPendingConfirmButtons() {
    document
      .getElementById('pendingConfirmAcceptBtn')
      ?.addEventListener('click', () => handlePlaybackPendingAction('confirm', 0));
    document
      .getElementById('pendingConfirmRejectBtn')
      ?.addEventListener('click', () => handlePlaybackPendingAction('ignore', 0));
  }

  function setupHomeButtons() {
    document.querySelectorAll('[data-playback-home-action]').forEach((button) => {
      button.addEventListener('click', () => {
        loadPlaybackHomeContent(button.dataset.playbackHomeAction || 'personalized');
      });
    });
    syncHomeDay();
  }

  // 每日推荐 shows today's date inside its calendar icon and rolls over at local midnight.
  function syncHomeDay() {
    const day = document.querySelector('[data-playback-home-day]');
    if (!day) return;
    const now = new Date();
    day.textContent = String(now.getDate());
    const nextDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    setTimeout(syncHomeDay, nextDay - now + 1000);
  }

  function setupQueuePopupButtons() {
    document.getElementById('playbackQueueBtn')?.addEventListener('click', toggleQueuePopup);
    document.getElementById('queuePopupClose')?.addEventListener('click', closeQueuePopup);
    document.getElementById('queuePopupBackdrop')?.addEventListener('click', closeQueuePopup);
    document.getElementById('queuePopup')?.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeQueuePopup();
    });
  }

  function setupDrawerButtons() {
    document.getElementById('playbackDrawerBackdrop')?.addEventListener('click', closePlaybackDrawer);
    document.getElementById('playbackDrawerClose')?.addEventListener('click', closePlaybackDrawer);
    document.getElementById('playbackDrawerBack')?.addEventListener('click', playbackDrawerGoBack);
    document.getElementById('playbackDrawerRefresh')?.addEventListener('click', refreshPlaybackHomeContent);

    // 抽屉底部按钮 - 事件委托
    document.getElementById('playbackDrawerActions')?.addEventListener('click', (event) => {
      const target = event.target;
      if (target.id === 'playbackDrawerPlayAll') handlePlaybackHomeBulkAction('play-all');
      else if (target.id === 'playbackDrawerShuffleAll') handlePlaybackHomeBulkAction('shuffle-all');
    });

    // 抽屉内点击事件委托
    const drawerBody = document.getElementById('playbackDrawerBody');
    drawerBody?.addEventListener('click', (event) => {
      const bulkButton = event.target.closest('[data-playback-home-bulk]');
      if (bulkButton) {
        handlePlaybackHomeBulkAction(bulkButton.dataset.playbackHomeBulk);
        return;
      }

      const playlistButton = event.target.closest('[data-playback-playlist-index]');
      if (playlistButton) {
        loadPlaybackPlaylistTracks(Number(playlistButton.dataset.playbackPlaylistIndex));
        return;
      }

      const menuBtn = event.target.closest('[data-playback-home-track-menu-index]');
      if (menuBtn) {
        toggleTrackMenu(menuBtn.dataset.playbackHomeTrackMenuIndex);
        return;
      }

      const trackButton = event.target.closest('[data-playback-home-track-action][data-playback-home-track-index]');
      if (trackButton) {
        handlePlaybackHomeTrackAction(
          trackButton.dataset.playbackHomeTrackAction,
          Number(trackButton.dataset.playbackHomeTrackIndex),
        );
        return;
      }

      if (event.target.closest('button, a, input, select, textarea')) return;

      const trackRow = event.target.closest('[data-playback-home-track-row-index]');
      if (!trackRow) return;
      handlePlaybackHomeTrackAction('play-context', Number(trackRow.dataset.playbackHomeTrackRowIndex));
    });

    drawerBody?.addEventListener('keydown', (event) => {
      const menu = event.target.closest('.track-menu');
      if (!menu) return;
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      const currentIndex = items.indexOf(document.activeElement);
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const nextIndex = menuNavigationIndex(event.key, currentIndex, items.length);
        items[nextIndex]?.focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closeTrackMenu(true);
      } else if (event.key === 'Tab') {
        closeTrackMenu();
      }
    });
  }

  function setupSourceTabs() {
    const tabs = [...document.querySelectorAll('.source-tab')];
    const navigation = document.querySelector('.playback-navigation');
    if (navigation) {
      const musicToggle = document.getElementById('playbackMusicToggle');
      const appearanceToggle = document.getElementById('playbackAppearanceToggle');
      const sourceTabs = document.getElementById('playbackSourceTabs');
      const musicWorkspace = document.getElementById('playbackMusicWorkspace');
      const appearance = document.getElementById('playerAppearance');
      const account = document.querySelector('.playback-account-compact');
      const selectWorkspace = (music, focusSource = false) => {
        navigation.dataset.workspace = music ? 'music' : 'appearance';
        musicToggle.setAttribute('aria-expanded', String(music));
        appearanceToggle.setAttribute('aria-pressed', String(!music));
        musicToggle.inert = music;
        sourceTabs.inert = !music;
        musicWorkspace.inert = !music;
        appearance.inert = music;
        account.hidden = !music;
        if (focusSource) tabs.find((tab) => tab.dataset.source === playbackState.selectedSource)?.focus();
      };
      musicToggle.addEventListener('click', (event) => selectWorkspace(true, !event?.detail));
      appearanceToggle.addEventListener('click', () => selectWorkspace(false));
      selectWorkspace(true);
    }
    tabs.forEach((button, index) => {
      button.addEventListener('click', () => {
        const newSource = button.dataset.source;
        console.log('[Playback] Tab clicked:', newSource, 'Current:', playbackState.selectedSource);
        if (!newSource || newSource === playbackState.selectedSource) return;
        const wasWeSing = playbackState.selectedSource === 'wesing';
        const isWeSing = newSource === 'wesing';
        stateActions.selectSource(newSource);
        if (wasWeSing || isWeSing) void setWeSingSelected(isWeSing);
        resetPlaybackSearchResults();
        if (isWeSing) {
          // The WeSing client is the playback clock while this source is selected.
          suspendPlaybackForExternalSource();
          closeFullscreenPlayer?.();
          // The provider refresh below renders the local capture state synchronously.
          savePlaybackState();
        } else {
          stateActions.commit();
        }
        void refreshSelectedMusicProviderState();
        closePlaybackDrawer();
        if (!isWeSing) void syncPlaybackLyricWindow(true);

        console.log('[Playback] After click, selectedSource:', playbackState.selectedSource);
      });
      button.addEventListener('keydown', (event) => {
        let next;
        if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = tabs.length - 1;
        else return;
        event.preventDefault();
        tabs.forEach((tab, tabIndex) => { tab.tabIndex = tabIndex === next ? 0 : -1; });
        tabs[next].focus();
      });
    });
  }

  function setupSearchButtons() {
    document.getElementById('playbackSearchBtn')?.addEventListener('click', runPlaybackSearch);
    document.getElementById('playbackSearchClearBtn')?.addEventListener('click', clearPlaybackSearch);
    document.getElementById('playbackSearchKeyword')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') runPlaybackSearch();
    });

    document.getElementById('playbackSearchResults')?.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-playback-search-action][data-playback-search-index]');
      if (!button) return;
      await handlePlaybackSearchAction(button.dataset.playbackSearchAction, Number(button.dataset.playbackSearchIndex));
    });
  }

  function setupQueueListEvents() {
    document.getElementById('playbackQueueList')?.addEventListener('click', (event) => {
      const clearHistBtn = event.target.closest('[data-playback-clear-display-history]');
      if (clearHistBtn) {
        stateActions.clearDisplayHistory();
        stateActions.commit();
        return;
      }

      const pendingButton = event.target.closest('[data-playback-pending-action][data-playback-pending-index]');
      if (pendingButton) {
        handlePlaybackPendingAction(
          pendingButton.dataset.playbackPendingAction,
          Number(pendingButton.dataset.playbackPendingIndex),
        );
        return;
      }

      if (playbackState.selectedSource === 'wesing') return;
      const playlistJumpBtn = event.target.closest('[data-playback-playlist-jump]');
      if (playlistJumpBtn) {
        jumpToPlaylistTrack(Number(playlistJumpBtn.dataset.playbackPlaylistJump));
        return;
      }

      const button = event.target.closest('[data-playback-queue][data-playback-index]');
      if (!button) return;
      playPlaybackQueueTrack(button.dataset.playbackQueue, Number(button.dataset.playbackIndex));
    });
  }

  function setupModeButton() {
    document.getElementById('playbackModeBtn')?.addEventListener('click', () => {
      stateActions.setMode(PlaybackUtils.getNextMode(playbackState.mode));
      rebuildPlaybackShuffleOrder();
      stateActions.commit();
    });
  }

  function setupVolumeControls() {
    const audio = getPlaybackAudio();
    const volumeWrap = document.querySelector('.playback-volume-wrap');
    const volumePanel = document.getElementById('playbackVolumePanel');
    const volumeIcon = document.getElementById('playbackVolumeIcon');

    const setVolumePanelOpen = (open) => {
      if (!volumeWrap) return;
      volumeWrap.classList.toggle('open', open);
      volumePanel?.setAttribute('aria-hidden', String(!open));
      volumeIcon?.setAttribute('aria-expanded', String(open));
    };

    document.getElementById('playbackVolume')?.addEventListener('input', (event) => {
      stateActions.setVolume(Math.max(0, Math.min(1, Number(event.target.value))));
      audio.volume = playbackState.volume;
      PlaybackComponents.updateVolumeUI(playbackState.volume);
      savePlaybackState();
    });

    volumeIcon?.addEventListener('click', (event) => {
      event.stopPropagation();
      const shouldOpen = !volumeWrap?.classList.contains('open');
      setVolumePanelOpen(shouldOpen);
      if (shouldOpen) {
        document.getElementById('playbackVolume')?.focus({ preventScroll: true });
      }
    });

    volumePanel?.addEventListener('click', (event) => {
      event.stopPropagation();
    });

    if (typeof document.addEventListener === 'function') {
      document.addEventListener('click', (event) => {
        if (!event.target?.closest?.('.playback-volume-wrap')) {
          setVolumePanelOpen(false);
        }
      });

      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          setVolumePanelOpen(false);
        }
      });
    }
  }

  function setupQualityControls() {
    const qualityWrap = document.getElementById('playbackQualityWrap');
    const qualityPanel = document.getElementById('playbackQualityPanel');
    const qualityButton = document.getElementById('playbackQualityBtn');

    const focusQualityOption = (option) => {
      const options = [...(qualityPanel?.querySelectorAll('[data-playback-quality]') || [])];
      if (!options.length) return;
      const target = option || options.find((item) => item.getAttribute('aria-checked') === 'true') || options[0];
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: 'nearest' });
    };

    const setQualityPanelOpen = (open, focusOption = false) => {
      qualityWrap?.classList.toggle('open', open);
      qualityPanel?.setAttribute('aria-hidden', String(!open));
      qualityButton?.setAttribute('aria-expanded', String(open));
      if (open && focusOption) requestAnimationFrame(() => focusQualityOption());
    };

    qualityButton?.addEventListener('click', (event) => {
      event.stopPropagation();
      const open = !qualityWrap?.classList.contains('open');
      setQualityPanelOpen(open, open);
    });

    qualityButton?.addEventListener('keydown', (event) => {
      if (!['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
      event.preventDefault();
      const open = !qualityWrap?.classList.contains('open');
      setQualityPanelOpen(true, open);
      if (!open) {
        const options = [...(qualityPanel?.querySelectorAll('[data-playback-quality]') || [])];
        const selectedIndex = options.findIndex((item) => item.getAttribute('aria-checked') === 'true');
        const nextIndex =
          event.key === 'ArrowUp' ? Math.max(0, selectedIndex - 1) : Math.min(options.length - 1, selectedIndex + 1);
        focusQualityOption(options[nextIndex]);
      }
    });

    qualityPanel?.addEventListener('keydown', (event) => {
      const options = [...qualityPanel.querySelectorAll('[data-playback-quality]')];
      const currentIndex = options.indexOf(document.activeElement);
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const nextIndex = menuNavigationIndex(event.key, currentIndex, options.length);
        focusQualityOption(options[nextIndex]);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        setQualityPanelOpen(false);
        qualityButton?.focus();
      } else if (event.key === 'Tab') {
        setQualityPanelOpen(false);
      }
    });

    qualityPanel?.addEventListener('click', async (event) => {
      event.stopPropagation();
      const option = event.target.closest('[data-playback-quality]');
      if (!option) return;
      setQualityPanelOpen(false);
      await changePlaybackQuality(option.dataset.playbackQuality);
    });

    if (typeof document.addEventListener === 'function') {
      document.addEventListener('click', (event) => {
        if (!event.target?.closest?.('.playback-quality-wrap')) {
          setQualityPanelOpen(false);
        }
      });
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') setQualityPanelOpen(false);
      });
    }
  }

  function setupSeekControl() {
    const audio = getPlaybackAudio();
    document.getElementById('playbackSeek')?.addEventListener('input', (event) => {
      const track = playbackState.current;
      const hasMedia = audio.src && audio.readyState !== 0 && Number.isFinite(audio.duration);
      const duration = Math.min(PlaybackUtils.getPlaybackMediaLimit(track), hasMedia ? audio.duration : track?.durationMs / 1000);
      const value = Number(event.target.value);
      if (!track || !(duration > 0) || !Number.isFinite(value)) return;
      const time = Math.max(0, Math.min(duration, value));
      if (hasMedia) audio.currentTime = time;
      // A quality preview may have metadata before this track has started.
      if (!hasMedia || audio.dataset.trackId !== track.id) stateActions.setRestoredTime(time);
      PlaybackComponents.renderProgress(hasMedia ? audio : null, time, track);
      renderFullscreenPlayer();
      if (hasMedia) syncPlaybackLyricWindow('seeking');
      savePlaybackState();
    });
  }

  return {
    setupEventHandlers,
  };
}
