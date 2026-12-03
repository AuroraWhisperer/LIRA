'use strict';

import { readApiResponse } from '../shared/json-response.js';
import { localOverlayOrigin, toast } from '../shared/utils.js';
import { bindCopyUrl } from '../shared/copy-url.js';
import { renderSaveStatus } from '../shared/save-status.js';
import { openComponentPreview } from './component-preview-dialog.js';
import { mountOpeningStylePicker } from './opening-style-picker.js';
import { mountBunnyOpeningSettings } from './bunny-opening-settings.js';
import { requestOpeningSettings } from './opening-settings-api.js';
import { refreshOnPanelReturn } from './panel-visibility.js';
import { stateService } from './state.js';
import { draftSaveDecision, trackUnsavedItem } from '../shared/unsaved-changes.js';
import {
  OPENING_DEFAULTS,
  OPENING_STYLE_SETTING_KEYS,
  openingStyleSettingsPatch,
} from '../shared/opening-settings.js';

const QUALITY_VALUES = new Set(['high', 'normal', 'low']);
const TRACK_MOTION_VALUES = new Set(['heart', 'barber', 'progress']);
const SETTINGS_ENDPOINT = '/api/' + 'settings';
const OPENING_CONFIG_ENDPOINT = '/api/opening/config';
const OPENING_AUDIO_ENDPOINT = '/api/opening/music';
const OPENING_CHARACTER_ENDPOINT = '/api/opening/character';
const MAX_CHARACTER_UPLOAD_BYTES = 16 * 1024 * 1024;
const CHARACTER_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp']);

function readStartAnimationConfig(root = document) {
  const value = (id, fallback) => root.getElementById(id)?.value ?? fallback;
  const volume = Number(value('openingAudioVolume', String(Math.round(OPENING_DEFAULTS.volume * 100))));
  const trackMotion = value('openingTrackMotion', OPENING_DEFAULTS.trackMotion);
  return {
    enabled: Boolean(root.getElementById('openingEnabled')?.checked),
    style: value('openingStyle', OPENING_DEFAULTS.style),
    title: value('openingTitle', OPENING_DEFAULTS.title).trim(),
    subtitle: value('openingSubtitle', OPENING_DEFAULTS.subtitle).trim(),
    name: value('openingName', OPENING_DEFAULTS.name).trim(),
    footer: value('openingFooter', OPENING_DEFAULTS.footer).trim(),
    quality: QUALITY_VALUES.has(value('openingQuality', OPENING_DEFAULTS.quality))
      ? value('openingQuality', OPENING_DEFAULTS.quality)
      : OPENING_DEFAULTS.quality,
    trackMotion: TRACK_MOTION_VALUES.has(trackMotion) ? trackMotion : OPENING_DEFAULTS.trackMotion,
    showNotes: true,
    showEq: true,
    volume: Number.isFinite(volume) ? Math.max(0, Math.min(1, volume / 100)) : OPENING_DEFAULTS.volume,
  };
}

function buildOpeningSourceUrl(origin) {
  return new URL('/opening', origin).toString();
}

function openingSettingsPayload(config) {
  const style = config.style || OPENING_DEFAULTS.style;
  return {
    openingEnabled: config.enabled ? 'true' : 'false',
    openingStyle: style,
    ...openingStyleSettingsPatch(style, Object.fromEntries(Object.keys(OPENING_STYLE_SETTING_KEYS[style]).filter(key => Object.hasOwn(config, key))
      .map(key => [key, typeof config[key] === 'boolean' || key === 'volume' ? String(config[key]) : config[key]]))),
  };
}

function setFormConfig(root, config) {
  const setValue = (id, value) => {
    const element = root.getElementById(id);
    if (element && value !== undefined && value !== null) element.value = String(value);
  };
  const setChecked = (id, value) => {
    const element = root.getElementById(id);
    if (element) element.checked = Boolean(value);
  };
  setChecked('openingEnabled', config.enabled);
  setValue('openingStyle', config.style || OPENING_DEFAULTS.style);
  setValue('openingTitle', config.title);
  setValue('openingSubtitle', config.subtitle);
  setValue('openingName', config.name);
  setValue('openingFooter', config.footer === 'SINGING LIVE' ? OPENING_DEFAULTS.footer : config.footer);
  setValue('openingQuality', config.quality);
  setValue(
    'openingTrackMotion',
    TRACK_MOTION_VALUES.has(config.trackMotion) ? config.trackMotion : OPENING_DEFAULTS.trackMotion,
  );
  setValue('openingAudioVolume', volumePercent(config.volume));
}

function volumePercent(value) {
  const normalized = Number(value);
  if (!Number.isFinite(normalized)) return Math.round(OPENING_DEFAULTS.volume * 100);
  return Math.round(Math.max(0, Math.min(1, normalized)) * 100);
}

function updateVolumeOutput(root, config) {
  const output = root.getElementById('openingAudioVolumeValue');
  if (output) output.textContent = `${volumePercent(config.volume)}%`;
}

function openingSettingsSignature(settings = {}) {
  return JSON.stringify(Object.keys(settings).filter(key => key.startsWith('opening')).sort().map(key => [key, settings[key]]));
}

let initialized = false;

function initStartAnimation() {
  if (initialized) return;
  const form = document.getElementById('openingAnimationForm');
  if (!form) return;
  initialized = true;

  const root = document;
  const urlNode = document.getElementById('openingUrl');
  const previewButton = document.getElementById('openingPreviewBtn');
  const titleCount = document.getElementById('openingTitleCount');
  const audioName = document.getElementById('openingAudioName');
  const audioStatus = document.getElementById('openingAudioStatus');
  const characterName = document.getElementById('openingCharacterName');
  const characterStatus = document.getElementById('openingCharacterStatus');
  const configStatus = document.getElementById('openingConfigStatus');
  const reloadButton = document.getElementById('openingReload');
  const saveStatus = document.getElementById('openingSaveStatus');
  const retrySaveButton = document.getElementById('openingRetrySave');
  const origin = localOverlayOrigin(location);
  const sourceUrl = buildOpeningSourceUrl(origin);
  let persistTimer = null;
  let hydrated = false;
  let loading = false;
  let characterNames = {};
  let saveInFlight = null;
  let saveQueued = false;
  let savedSettings = {};
  let activeStyle = 'classic';
  let styleConfigs = {};
  let pendingSettings = {};
  trackUnsavedItem(form, '开播动画设置', () => hydrated && (saveInFlight ||
    Object.entries(pendingSettings).some(([key, value]) => value !== savedSettings[key])));
  let receivedSettingsSignature = openingSettingsSignature(stateService.getAppState()?.settings);
  let settingsRefreshPending = false;
  let picker;
  const bunnyHost = root.getElementById('openingBunnySettings');
  let bunnyEditor;

  const setSaveState = (state) => {
    renderSaveStatus(saveStatus, state === 'auto' ? 'idle' : state);
    if (retrySaveButton) {
      retrySaveButton.hidden = state !== 'error';
      retrySaveButton.disabled = state !== 'error';
    }
  };

  const updateMediaConfig = (config) => {
    characterNames = { classic: config.styles?.classic?.characterName ?? config.characterName ?? '',
      'pixel-cassette': config.styles?.['pixel-cassette']?.pixelCharacterName ?? config.pixelCharacterName ?? '' };
    for (const [style, value] of Object.entries(config.styles || { [config.style]: config })) {
      if (style === 'bunny-loading') {
        styleConfigs[style] = value;
        bunnyEditor?.receive(value);
      } else styleConfigs[style] = { ...styleConfigs[style], audioName: value.audioName };
    }
    if (audioName) audioName.textContent = styleConfigs[activeStyle]?.audioName || '未上传音乐';
  };

  const render = () => {
    const config = readStartAnimationConfig(root);
    const pixelStyle = config.style === 'pixel-cassette';
    const bunnyStyle = config.style === 'bunny-loading';
    if (bunnyHost) {
      bunnyHost.hidden = !bunnyStyle;
      const profile = styleConfigs['bunny-loading'];
      if (bunnyStyle && profile && !bunnyEditor) {
        bunnyEditor = mountBunnyOpeningSettings(bunnyHost, { initial: profile, request: requestOpeningSettings, inlinePreview: true });
      }
    }
    for (const id of ['openingEffectsSection', 'openingMusicSection']) {
      const section = root.getElementById(id);
      if (section) section.hidden = bunnyStyle;
    }
    for (const id of ['openingCopyHeading', 'openingCopyFields']) {
      const field = root.getElementById(id);
      if (field) field.hidden = pixelStyle || bunnyStyle;
    }
    const pixelHint = root.getElementById('openingPixelHint');
    if (pixelHint) pixelHint.hidden = !pixelStyle;
    const trackField = root.getElementById('openingTrackMotionField');
    if (trackField) trackField.hidden = pixelStyle;
    const characterSection = root.getElementById('openingCharacterSection');
    if (characterSection) characterSection.hidden = bunnyStyle;
    if (characterName) characterName.textContent = characterNames[config.style]
      || (pixelStyle ? '未上传大头贴' : '未上传人物图');
    const characterHeading = root.getElementById('openingCharacterHeading');
    if (characterHeading) characterHeading.textContent = pixelStyle ? '大头贴图片' : '人物图片';
    const clearCharacter = root.getElementById('openingResetCharacter');
    if (clearCharacter) clearCharacter.textContent = pixelStyle ? '清除大头贴' : '清除人物图';
    if (titleCount) titleCount.textContent = `${Array.from(config.title).length}/20`;
    updateVolumeOutput(root, config);
    if (urlNode) urlNode.textContent = sourceUrl;
    picker?.render();
    return config;
  };

  function persist() {
    if (!hydrated) return Promise.resolve(false);
    saveQueued = true;
    saveInFlight ||= Promise.resolve().then(savePending);
    return saveInFlight;
  }

  async function savePending() {
    setSaveState('saving');
    try {
      while (saveQueued) {
        const decision = draftSaveDecision(root);
        if (decision && !await decision) return false;
        saveQueued = false;
        const submitted = Object.fromEntries(Object.entries(pendingSettings)
          .filter(([key, value]) => value !== savedSettings[key]));
        pendingSettings = {};
        if (!Object.keys(submitted).length) continue;
        try {
          const response = await fetch(SETTINGS_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(submitted),
          });
          if (!response.ok) throw new Error('配置保存失败');
        } catch (error) {
          pendingSettings = { ...submitted, ...pendingSettings };
          throw error;
        }
        Object.assign(savedSettings, submitted);
      }
      setSaveState(Object.keys(pendingSettings).length ? 'pending' : 'saved');
      return true;
    } catch (error) {
      setSaveState('error');
      toast(error.message || '配置保存失败，请重试。');
      return false;
    } finally {
      saveInFlight = null;
      if (settingsRefreshPending) void refreshSharedSettings();
    }
  }

  const schedulePersist = (controlId, config) => {
    // Both style panels reuse the classic control IDs, but own different settings.
    const field = Object.keys(OPENING_STYLE_SETTING_KEYS.classic)
      .find(key => OPENING_STYLE_SETTING_KEYS.classic[key] === controlId);
    const setting = field ? OPENING_STYLE_SETTING_KEYS[activeStyle][field] : controlId;
    const payload = openingSettingsPayload(config);
    if (!Object.hasOwn(payload, setting)) return;
    if (activeStyle !== 'bunny-loading') styleConfigs[activeStyle] = { ...styleConfigs[activeStyle], ...config };
    pendingSettings[setting] = payload[setting];
    setSaveState(saveInFlight ? 'saving' : 'pending');
    window.clearTimeout(persistTimer);
    persistTimer = window.setTimeout(persist, 220);
  };

  const updateLoadState = () => {
    for (const control of form.elements) control.disabled = !hydrated;
    const enabled = root.getElementById('openingEnabled');
    if (enabled) enabled.disabled = !hydrated;
    if (previewButton) previewButton.disabled = !hydrated;
    picker?.setReady(hydrated);
    const loadState = root.getElementById('openingLoadState');
    if (loadState) loadState.hidden = hydrated;
    const saveFeedback = root.getElementById('openingSaveFeedback');
    if (saveFeedback) saveFeedback.hidden = !hydrated;
    if (reloadButton) {
      reloadButton.hidden = hydrated || loading;
      reloadButton.disabled = loading;
    }
  };

  function applySavedConfig(config) {
    activeStyle = Object.hasOwn(OPENING_STYLE_SETTING_KEYS, config.style) ? config.style : 'classic';
    styleConfigs = config.styles || { classic: config,
      'pixel-cassette': { ...OPENING_DEFAULTS, style: 'pixel-cassette' } };
    setFormConfig(root, { ...config, ...styleConfigs[activeStyle], style: activeStyle });
    updateMediaConfig(config);
    savedSettings = openingSettingsPayload(readStartAnimationConfig(root));
  }

  const loadSavedConfig = async () => {
    if (loading || hydrated) return;
    loading = true;
    if (configStatus) configStatus.textContent = '正在读取开播配置…';
    updateLoadState();
    try {
      const response = await fetch(OPENING_CONFIG_ENDPOINT, {
        cache: 'no-store',
      });
      const payload = await readApiResponse(response, '开播配置读取失败');
      if (!payload.data) throw new Error('开播配置读取失败');
      applySavedConfig(payload.data);
      hydrated = true;
    } catch {
      if (configStatus) configStatus.textContent = '开播配置读取失败，请重新读取后再编辑。';
    } finally {
      loading = false;
      updateLoadState();
      render();
      if (settingsRefreshPending) void refreshSharedSettings();
    }
  };

  const handleConfigChange = (event) => {
    if (!hydrated || (bunnyEditor && bunnyHost.contains(event.target))) return;
    if (event?.target?.id === 'openingStyle' && event.target.value !== activeStyle) {
      const enabled = root.getElementById('openingEnabled').checked;
      activeStyle = event.target.value;
      setFormConfig(root, { ...styleConfigs[activeStyle], enabled, style: activeStyle });
      if (audioName) audioName.textContent = styleConfigs[activeStyle]?.audioName || '未上传音乐';
      if (audioStatus) audioStatus.textContent = '';
      if (characterStatus) characterStatus.textContent = '支持 PNG、JPG、WebP，最大 16 MB。';
    }
    schedulePersist(event.target.id, render());
  };
  let refreshing = false;
  async function refreshSharedSettings() {
    if (!hydrated || refreshing || saveInFlight || Object.keys(pendingSettings).length) return;
    refreshing = true;
    settingsRefreshPending = false;
    const before = JSON.stringify(readStartAnimationConfig(root));
    try {
      const response = await fetch(OPENING_CONFIG_ENDPOINT, { cache: 'no-store' });
      const payload = await readApiResponse(response, '开播设置同步失败');
      if (!payload.data) throw new Error('开播设置同步失败');
      if (saveInFlight || Object.keys(pendingSettings).length
        || before !== JSON.stringify(readStartAnimationConfig(root))) return;
      applySavedConfig(payload.data);
      render();
    } catch { toast('开播设置同步失败，已保留当前输入，请重新切回页面重试。'); }
    finally {
      refreshing = false;
      if (settingsRefreshPending) void refreshSharedSettings();
    }
  }
  function requestSettingsRefresh() {
    settingsRefreshPending = true;
    return refreshSharedSettings();
  }
  const stopFocusRefresh = refreshOnPanelReturn(form, () => {
    if (hydrated) void requestSettingsRefresh();
  });
  window.addEventListener('pagehide', stopFocusRefresh, { once: true });
  window.addEventListener('pagehide', () => bunnyEditor?.dispose(), { once: true });
  window.addEventListener('app:settings-state', (event) => {
    const signature = openingSettingsSignature(event.detail);
    if (signature === receivedSettingsSignature) return;
    receivedSettingsSignature = signature;
    void requestSettingsRefresh();
  });
  picker = mountOpeningStylePicker({
    beforeSelect() {
      if (Object.keys(pendingSettings).length) void persist();
    },
    onBuiltin(style) {
      const select = root.getElementById('openingStyle');
      select.value = style;
      handleConfigChange({ target: select });
    },
  });
  form.addEventListener('input', handleConfigChange);
  form.addEventListener('change', handleConfigChange);
  document.getElementById('openingEnabled')?.addEventListener('change', handleConfigChange);
  reloadButton?.addEventListener('click', () => { void loadSavedConfig(); });
  retrySaveButton?.addEventListener('click', () => {
    window.clearTimeout(persistTimer);
    void persist();
  });
  previewButton?.addEventListener('click', async () => {
    if (!hydrated) return;
    try {
      if (picker.isImported()) await picker.useImported();
      else if (await persist() && (!bunnyEditor || await bunnyEditor.flush())) openComponentPreview({ id: 'opening' });
    } catch (error) { toast(error.message); }
  });

  document.getElementById('openingAudioFile')?.addEventListener('change', async (event) => {
    if (!hydrated) return;
    const file = event.target.files?.[0];
    if (!file) return;
    if (audioStatus) audioStatus.textContent = '正在上传歌曲…';
    const body = new FormData();
    body.append('file', file, file.name);
    try {
      const response = await fetch(activeStyle === 'pixel-cassette' ? `${OPENING_AUDIO_ENDPOINT}?style=pixel-cassette` : OPENING_AUDIO_ENDPOINT, {
        method: 'POST',
        body,
      });
      const payload = await readApiResponse(response, '歌曲上传失败');
      if (audioStatus) audioStatus.textContent = '歌曲已保存到开播音乐文件夹。';
      updateMediaConfig(payload.data);
      render();
    } catch (error) {
      if (audioStatus) audioStatus.textContent = error.message || '歌曲上传失败，请重试。';
    } finally {
      event.target.value = '';
    }
  });

  document.getElementById('openingCharacterFile')?.addEventListener('change', async (event) => {
    if (!hydrated) return;
    const file = event.target.files?.[0];
    if (!file) return;
    const extension = file.name.split('.').pop()?.toLowerCase() || '';
    if (!CHARACTER_EXTENSIONS.has(extension)) {
      if (characterStatus) characterStatus.textContent = '请选择 PNG、JPG 或 WebP 图片。';
      event.target.value = '';
      return;
    }
    if (file.size > MAX_CHARACTER_UPLOAD_BYTES) {
      if (characterStatus) characterStatus.textContent = '图片不能超过 16 MB。';
      event.target.value = '';
      return;
    }
    const imageLabel = activeStyle === 'pixel-cassette' ? '大头贴' : '人物图';
    if (characterStatus) characterStatus.textContent = `正在上传${imageLabel}…`;
    const body = new FormData();
    body.append('file', file, file.name);
    try {
      const style = readStartAnimationConfig(root).style;
      const endpoint = style === 'pixel-cassette' ? `${OPENING_CHARACTER_ENDPOINT}?style=pixel-cassette` : OPENING_CHARACTER_ENDPOINT;
      const response = await fetch(endpoint, {
        method: 'POST',
        body,
      });
      const payload = await readApiResponse(response, '人物图片上传失败');
      if (characterStatus) characterStatus.textContent = `${imageLabel}已保存。`;
      updateMediaConfig(payload.data);
      render();
    } catch (error) {
      if (characterStatus) characterStatus.textContent = error.message || '人物图片上传失败，请重试。';
    } finally {
      event.target.value = '';
    }
  });

  document.getElementById('openingResetCharacter')?.addEventListener('click', async () => {
    if (!hydrated) return;
    try {
      const style = readStartAnimationConfig(root).style;
      const endpoint = style === 'pixel-cassette' ? `${OPENING_CHARACTER_ENDPOINT}?style=pixel-cassette` : OPENING_CHARACTER_ENDPOINT;
      const response = await fetch(endpoint, {
        method: 'DELETE',
      });
      const payload = await readApiResponse(response, '清除人物图失败');
      if (characterStatus) characterStatus.textContent = style === 'pixel-cassette' ? '已清除大头贴。' : '已清除人物图。';
      updateMediaConfig(payload.data);
      render();
    } catch (error) {
      if (characterStatus) characterStatus.textContent = error.message || '清除人物图失败。';
    }
  });

  document.getElementById('openingResetAudio')?.addEventListener('click', async () => {
    if (!hydrated) return;
    try {
      const response = await fetch(activeStyle === 'pixel-cassette' ? `${OPENING_AUDIO_ENDPOINT}?style=pixel-cassette` : OPENING_AUDIO_ENDPOINT, {
        method: 'DELETE',
      });
      const payload = await readApiResponse(response, '清除音乐失败');
      if (audioStatus) audioStatus.textContent = '已清除音乐。';
      updateMediaConfig(payload.data);
      render();
    } catch (error) {
      if (audioStatus) audioStatus.textContent = error.message || '清除音乐失败。';
    }
  });

  bindCopyUrl(document.getElementById('openingCopyUrl'), { onCopied: () => toast('开播动画浏览器源地址已复制') });
  setSaveState('auto');
  render();
  loadSavedConfig();
}

export {
  OPENING_DEFAULTS,
  buildOpeningSourceUrl,
  initStartAnimation,
  readStartAnimationConfig,
  openingSettingsPayload,
  volumePercent,
};
