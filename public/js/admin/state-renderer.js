'use strict';

import { refreshParameterRanges } from '../shared/parameter-range.js';
import { MAX_LIBRARY_SONGS } from '../shared/song-library-limits.js';
import { isComponentFieldEditing } from './component-preview-panel.js';
import { receiveComponentSettings, projectComponentDrafts } from './component-settings-sync.js';
import { songs } from './songs.js';
import { renderSongCooldownControls } from './song-cooldown-settings.js';
import { renderQueueState, applyAdminQueueFontPreview } from './queue.js';
import { renderSuperChatQueue } from './superchat.js';
import { renderLiveStatus, renderConnectionStatus } from './topbar-status.js';
export { renderConnectionStatus };

export function createAdminStateRenderer({
  renderQueue = renderQueueState,
  renderSuperChats = renderSuperChatQueue,
  renderSettings = fillSettings,
  renderQueueStyle = applyAdminQueueFontPreview,
  renderGifts,
  renderLive = renderLiveStatus,
  renderCategories = songs.renderCategoryFilter,
  renderSongCount = (count) => {
    document.getElementById('songCount').textContent = `歌库共 ${count || 0} 首`;
  },
} = {}) {
  let queueSettingsSignature;
  return function renderAdminState({ state, changedKeys = Object.keys(state) }) {
    const changed = new Set(changedKeys);
    // Settings must hydrate before the gift view reads its form controls.
    if (changed.has('settings')) {
      const settings = state.settings || {};
      receiveComponentSettings(settings);
      const projected = projectComponentDrafts(settings);
      renderSettings(settings, projected);
      renderQueueStyle(projected);
    }
    if (changed.has('queue') || changed.has('settings')) {
      const settings = state.settings || {};
      const signature = JSON.stringify([
        settings.paused, settings.danmakuMonitoringEnabled, settings.queueLivePinMode, settings.queueLivePinModeConfigured,
      ]);
      if (changed.has('queue') || signature !== queueSettingsSignature) {
        renderQueue(state.queue, settings);
        queueSettingsSignature = signature;
      }
    }
    if (changed.has('superChats')) renderSuperChats(state.superChats || []);
    if (changed.has('liveStatus')) renderLive(state.liveStatus || {});
    if (changed.has('categories')) renderCategories(state.categories || []);
    if (changed.has('songCount')) renderSongCount(state.songCount);
    if (changed.has('enabledSongCount') || changed.has('settings') && state.enabledSongCount !== undefined) {
      const range = document.getElementById('songRequestNumberRange');
      range.hidden = state.settings?.songRequestNumberEnabled !== 'true';
      const lastNumber = Math.min(state.enabledSongCount, MAX_LIBRARY_SONGS);
      range.textContent = lastNumber ? `当前可选 1～${lastNumber} 号` : '暂无可点歌曲';
    }
    if (
      ['gifts', 'giftSprint', 'liveStatus', 'bilibiliDiagnostics', 'settings', 'blindBoxMapping'].some((key) =>
        changed.has(key),
      )
    ) {
      renderGifts(state, changedKeys);
    }
  };
}

export function fillSettings(settings, projected = settings) {
  const ranges = [];
  for (const [key, inputValue] of Object.entries(projected || {})) {
    const element = document.getElementById(key);
    // These forms own their drafts and hydrate through their component controller.
    if (!element || element.closest('#openingAnimationForm, #displayForm, #themeForm, #guardThanksPanel, #desktopLyricForm')) continue;
    if (element.dataset.preserveDirty === 'true' && element.dataset.dirty === 'true') continue;
    if (!isComponentFieldEditing(element)) {
      const next = element.dataset.emptyUnlimited === 'true' && Number(inputValue) === 0 ? '' : inputValue;
      if (element.value !== String(next)) {
        element.value = next;
        if (element.type === 'range') ranges.push(element);
      }
    }
  }
  refreshParameterRanges(ranges);
  renderSongCooldownControls();
  for (const key of ['danmakuMonitoringEnabled', 'giftMonitoringEnabled']) {
    const toggle = document.getElementById(key);
    if (toggle && !toggle.disabled) toggle.checked = (settings[key] ?? settings.enableBilibili) !== 'false';
  }
  const giftToggle = document.getElementById('giftDetectToggle');
  if (giftToggle) giftToggle.checked = settings.enableGiftSprint !== 'false';
  const autoUpdateToggle = document.getElementById('autoUpdateToggle');
  const autoUpdateLabel = document.getElementById('autoUpdateLabel');
  if (autoUpdateToggle) {
    autoUpdateToggle.checked = settings.enableAutoUpdate === 'true';
    if (autoUpdateLabel) autoUpdateLabel.textContent = autoUpdateToggle.checked ? '已开启' : '已关闭';
  }
}
