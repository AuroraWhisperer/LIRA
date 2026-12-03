'use strict';

import { getQualityOptions, getSourceName, preferredPlatforms } from '../utils.js';

const qualityFields = [
  ['qq', 'playbackQqQuality'],
  ['netease', 'playbackNeteaseQuality'],
];

export function bindMusicSettings(stateActions, changePlaybackQuality) {
  const platform = document.getElementById('playbackImportPlatform');
  if (!platform) return;
  platform.addEventListener('change', () => {
    stateActions.setImportPlatform(platform.value);
    stateActions.commit();
  });
  platform.disabled = false;

  for (const [source, id] of qualityFields) {
    const select = document.getElementById(id);
    select.innerHTML = getQualityOptions(source).map(({ id, label }) => `<option value="${id}">${label}</option>`).join('');
    select.addEventListener('change', () => changePlaybackQuality(select.value, source));
    select.disabled = false;
  }
}

export function renderMusicSettings(state) {
  const platform = document.getElementById('playbackImportPlatform');
  if (!platform) return;
  if (platform.value !== state.importPlatform) platform.value = state.importPlatform;
  const [first, second] = preferredPlatforms(state);
  const order = second ? `先搜${getSourceName(first)}，需要时再搜${getSourceName(second)}。` : '仅搜索酷狗音乐。';
  const hint = document.getElementById('playbackImportPlatformHint');
  const text = state.importPlatform === 'auto' ? `${order}全民 K 歌沿用最近选择的在线平台。` : order;
  if (hint.textContent !== text) hint.textContent = text;
  for (const [source, id] of qualityFields) {
    const select = document.getElementById(id);
    const quality = state.qualityPreferences[source];
    if (select.value !== quality) select.value = quality;
  }
}
