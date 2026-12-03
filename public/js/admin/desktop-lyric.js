// 编写人：Aurora
// 桌面歌词设置
'use strict';

import { bindTabNavigation } from '../shared/tab-navigation.js';
import { DESKTOP_LYRIC_DEFAULTS } from '../lyrics/desktop-lyric-defaults.js';
import { SCENE_EXTRA_COMPONENTS } from '../shared/scene-extra-components.js';
import * as sharedUtils from '../shared/utils.js';
import { formsService } from './forms.js';
import { stateService } from './state.js';
import { desktopLyricPreview } from './desktop-lyric-preview.js';
import { ensureSavedFontOption } from '../shared/font-library.js';
import { populateDesktopLyricFonts } from '../lyrics/desktop-lyric-fonts.js';
import { createLyricSourceControls } from './lyric-source-controls.js';
import { syncDesktopLyricKaraokeColorControls } from './desktop-lyric-controls.js';
import { groupDesktopLyricParameters } from './desktop-lyric-parameter-layout.js';
import { createAdvancedLyricEditor } from './advanced-lyric-editor.js';
import { createFloatingLyricEditor } from './floating-lyric-editor.js';
import { createComponentConfigController } from './component-config-controller.js';
import { draftSaveDecision, trackUnsavedItem } from '../shared/unsaved-changes.js';
import { saveComponentSettings, confirmComponentSettings } from './component-settings-save.js';
import { renderSaveStatus } from '../shared/save-status.js';

export function createDesktopLyric({
  utils = sharedUtils,
  forms = formsService,
  state = stateService,
  preview = desktopLyricPreview,
  saveSettings = saveComponentSettings,
  confirmSettings = confirmComponentSettings,
} = {}) {
  const AUTOSAVE_DELAY_MS = 500;
  const { setValue, api, dangerConfirm } = utils;
  const lyricSourceControls = createLyricSourceControls({ api, state });
  let initialized = false;
  let syncParameterLayout = () => {};
  let advancedEditor = null;
  let syncEditorMode = () => {};
  const CHECKBOX_KEYS = new Set([
    'desktopLyricStrokeEnabled',
    'desktopLyricShadowEnabled',
    'desktopLyricShowTranslation',
    'desktopLyricShowRoma',
    'desktopLyricKaraokeEnabled',
    'desktopLyricWordBounceEnabled',
    'desktopLyricHidePassedLines',
    'desktopLyricTraditionalMode',
    'desktopLyricHideOnPause',
    'desktopLyricCurrentLineEnhanced',
    'desktopLyricShowTitleWhenNoLyric',
    'desktopLyricSpringAnimation',
    'desktopLyricBlurEffect',
    'desktopLyricScaleEffect',
    'desktopLyricBackgroundEnabled',
  ]);
  // 第五项把内部小数换算为数值框中的百分数。
  const RANGE_PAIRS = [
    ['desktopLyricFontSize', 24, 72, 56],
    ['desktopLyricLetterSpacing', -0.1, 2, 0],
    ['desktopLyricLineHeight', 1, 2, 1.4, 100],
    ['desktopLyricLineGap', 0, 120, 24],
    ['desktopLyricStrokeWidth', 0, 6, 3],
    ['desktopLyricShadowIntensity', 0, 1, 0.35, 100],
    ['desktopLyricShadowBlur', 0, 30, 8],
    ['desktopLyricShadowOffsetX', -20, 20, 0],
    ['desktopLyricShadowOffsetY', -20, 20, 3],
    ['desktopLyricTranslationScale', 0.4, 1, 0.65, 100],
    ['desktopLyricInterludeOffsetEm', -10, 10, 0],
    ['desktopLyricOpacity', 0, 1, 0.95, 100],
    ['desktopLyricBaseOpacity', 0, 1, 0.38, 100],
    ['desktopLyricTranslationOpacity', 0, 1, 0.72, 100],
    ['desktopLyricTimeOffsetMs', -5000, 5000, 0],
    ['desktopLyricScale', 0.5, 2, 1, 100],
    ['desktopLyricAlignPosition', 0, 1, 0.5, 100],
    ['desktopLyricTranslateX', -500, 500, 0],
    ['desktopLyricTranslateY', -500, 500, 0],
    ['desktopLyricPerspective', 200, 2000, 800],
    ['desktopLyricRotateX', -45, 45, 0],
    ['desktopLyricRotateY', -45, 45, 0],
    ['desktopLyricBgOpacity', 0, 1, 0.15, 100],
    ['desktopLyricGlobalOpacity', 0, 1, 1, 100],
    ['desktopLyricBrightness', 0.2, 2, 1, 100],
    ['desktopLyricContrast', 0.2, 2, 1, 100],
    ['desktopLyricSaturation', 0, 2, 1, 100],
  ];
  function initDesktopLyricForm() {
    const form = document.getElementById('desktopLyricForm');
    if (!form || initialized) return;
    initialized = true;
    advancedEditor = createAdvancedLyricEditor(document.getElementById('advancedLyricEditor'));
    const floatingEditor = createFloatingLyricEditor(document.getElementById('desktopLyricFloatingPanel'), state);
    const page = document.getElementById('desktopLyricPage');
    const autosaveState = document.getElementById('desktopLyricAutosaveState');
    let editorMode = 'basic';
    let positioning = false;
    const modeTabs = [...document.querySelectorAll('#desktopLyricForm [data-lyric-editor]')];
    syncEditorMode = () => {
      for (const tab of modeTabs) {
        const active = tab.dataset.lyricEditor === editorMode;
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
        document.getElementById(tab.getAttribute('aria-controls')).hidden = !active;
      }
      if (editorMode === 'advanced') advancedEditor.activate();
      const floating = editorMode === 'floating';
      if (autosaveState) autosaveState.hidden = floating;
      if (!floating) {
        page?.classList.toggle('is-advanced', editorMode === 'advanced');
        preview.setPreviewLayer?.(editorMode);
      }
    };
    bindTabNavigation(modeTabs, tab => {
      if (editorMode === tab.dataset.lyricEditor) return;
      editorMode = tab.dataset.lyricEditor;
      syncEditorMode();
      if (editorMode === 'floating') void floatingEditor?.open();
    });
    const groups = document.getElementById('desktopLyricSettingGroups');
    if (groups) {
      const fields = new Map();
      for (const key of Object.keys(DESKTOP_LYRIC_DEFAULTS)) {
        const input = document.getElementById(key);
        const label = input?.closest('.desktop-lyric-control');
        if (label) fields.set(key, { input, label });
      }
      syncParameterLayout = groupDesktopLyricParameters(groups, fields);
      groups.append(document.getElementById('desktopLyricResetBtn').closest('.desktop-lyric-reset-group'));
      syncParameterLayout();
    }
    lyricSourceControls.init();
    const releaseFonts = populateDesktopLyricFonts(document.getElementById('desktopLyricFontFamily'));
    preview.init(form, { readSettings: collectDesktopLyric,
      onPositionChange: (position, commit) => {
        positioning = !commit;
        advancedEditor.setPosition(position, commit);
      } });

    // Range ↔ Number 双向绑定
    if (forms.bindRangePair) {
      RANGE_PAIRS.forEach(([key, minimum, maximum, fallback, displayScale = 1]) => {
        const step = SCENE_EXTRA_COMPONENTS.lyrics.fields[key].step;
        const range = document.getElementById(key), number = document.getElementById(`${key}Number`);
        if (range) range.step = String(step);
        if (number) number.step = String(step * displayScale);
        forms.bindRangePair(key, `${key}Number`, minimum, maximum, fallback, displayScale);
      });
    }

    let autosaveTimer = null;
    let pendingInput = false;
    let pendingSave = false;
    let editingForm = false;
    const currentSettings = state.getAppState()?.settings;
    let settingsLoaded = Boolean(currentSettings);
    let renderedValues = collectDesktopLyric();
    const lyricKeys = new Set([...Object.keys(DESKTOP_LYRIC_DEFAULTS), ...Object.keys(renderedValues)]);
    const project = settings => Object.fromEntries(Object.entries(settings || {}).filter(([key]) => lyricKeys.has(key)));
    const controller = createComponentConfigController({
      initial: project(currentSettings),
      persist: async (_draft, patch) => project(await saveSettings(patch)),
      confirm: async () => project(await confirmSettings()),
    });

    trackUnsavedItem(autosaveState, '桌面歌词设置', () => controller.getStatus().dirty);
    const stopController = controller.subscribe(config => {
      if (!settingsLoaded) return;
      if (!editingForm) loadDesktopLyricSettings(config.draft);
      renderedValues = collectDesktopLyric();
      if (config.error) renderSaveStatus(autosaveState, 'error', config.error);
      else if (config.saving) renderSaveStatus(autosaveState, 'saving');
      else if (config.dirty) renderSaveStatus(autosaveState, 'pending');
      else renderSaveStatus(autosaveState, config.applied ? 'saved' : 'idle');
    });

    const editForm = () => {
      const values = collectDesktopLyric();
      // Compare with the rendered form so defaults and unrelated settings are never submitted.
      const patch = Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== renderedValues[key]));
      // Range pairs may clamp the saved value while the user is still typing the number.
      editingForm = true;
      try { controller.edit(patch); } finally { editingForm = false; }
    };

    const saveDesktopLyric = async () => {
      const decision = draftSaveDecision(form.ownerDocument);
      if (decision && !await decision) return;
      if (!settingsLoaded) return;
      editForm();
      if (controller.getStatus().saving) {
        pendingSave = true;
        return;
      }
      if (!controller.getStatus().dirty) return;
      await controller.save();
      if (pendingSave) {
        pendingSave = false;
        void saveDesktopLyric();
      }
    };

    const scheduleAutosave = (immediate = false) => {
      syncParameterLayout();
      syncEditorMode();
      clearTimeout(autosaveTimer);
      if (!settingsLoaded) {
        pendingInput = true;
        renderSaveStatus(autosaveState, 'loading');
        return;
      }
      editForm();
      if (positioning) return;
      if (immediate) void saveDesktopLyric();
      else autosaveTimer = setTimeout(() => void saveDesktopLyric(), AUTOSAVE_DELAY_MS);
    };

    const receiveSettings = event => {
      const first = !settingsLoaded;
      settingsLoaded = true;
      if (!controller.receive(project(event.detail)) && first) {
        loadDesktopLyricSettings(controller.getState().draft);
        renderedValues = collectDesktopLyric();
      }
      if (pendingInput) {
        pendingInput = false;
        autosaveTimer = setTimeout(() => void saveDesktopLyric(), AUTOSAVE_DELAY_MS);
      }
    };
    window.addEventListener('app:settings-state', receiveSettings);

    form.addEventListener('input', () => scheduleAutosave());
    form.addEventListener('change', () => scheduleAutosave(true));
    document.getElementById('desktopLyricResetBtn')?.addEventListener('click', async () => {
      if (!await dangerConfirm({ title: '恢复基础歌词默认设置？',
        message: '将恢复基础歌词的外观、显示行为和共用时间偏移。高级歌词外观和音乐来源设置会保留。',
        confirmLabel: '恢复基础默认' })) return;
      loadDesktopLyricSettings(DESKTOP_LYRIC_DEFAULTS, {
        includeWeSing: false,
        includeAdvanced: false,
      });
      scheduleAutosave(true);
    });
    document.getElementById('advancedLyricEditor')?.addEventListener('lyric:reset-advanced', async () => {
      if (!await dangerConfirm({ title: '恢复高级歌词默认设置？',
        message: '将恢复高级歌词的排版、配色和动效。已保存的搭配会保留。',
        confirmLabel: '恢复高级默认' })) return;
      advancedEditor.reset();
    });
    syncEditorMode();
    window.addEventListener('pagehide', () => {
      clearTimeout(autosaveTimer);
      pendingSave = false;
      stopController();
      controller.reset();
      window.removeEventListener('app:settings-state', receiveSettings);
      releaseFonts?.();
      advancedEditor?.dispose();
      floatingEditor?.dispose();
    }, { once: true });
  }

  function selectedWeSingLyricSource() {
    return document.querySelector('input[name="weSingLyricSource"]:checked')?.value || 'netease';
  }

  function checkedValue(id) {
    return document.getElementById(id)?.checked ? 'true' : 'false';
  }

  function collectDesktopLyric() {
    const settings = {
      ...advancedEditor?.read(),
      weSingLyricSource: selectedWeSingLyricSource(),
      weSingSmartLyricMatch: checkedValue('weSingSmartLyricMatch'),
    };
    Object.entries(DESKTOP_LYRIC_DEFAULTS).forEach(([key, fallback]) => {
      if (key === 'desktopLyricFallbackFontFamily') return;
      if (key === 'desktopLyricTextAlign') {
        settings[key] = selectedTextAlign();
        return;
      }
      if (key === 'desktopLyricKaraokeMode') {
        settings[key] = selectedKaraokeMode();
        return;
      }
      if (key === 'desktopLyricKaraokeEnabled') {
        settings[key] = selectedKaraokeMode() === 'off' ? 'false' : 'true';
        return;
      }
      const input = document.getElementById(key);
      settings[key] = document.getElementById(`${key}Inherited`)?.checked
        ? '' : input ? (CHECKBOX_KEYS.has(key) ? String(input.checked) : input.value) : fallback;
    });
    return settings;
  }

  function selectedTextAlign() {
    return document.querySelector('input[name="desktopLyricTextAlign"]:checked')?.value || 'left';
  }

  function selectedKaraokeMode() {
    return (
      document.querySelector('input[name="desktopLyricKaraokeMode"]:checked')?.value ||
      DESKTOP_LYRIC_DEFAULTS.desktopLyricKaraokeMode
    );
  }

  function loadDesktopLyricSettings(settings, options = {}) {
    if (!settings) return;

    if (options.includeWeSing !== false) loadWeSingLyricSettings(settings);
    if (options.includeAdvanced !== false) advancedEditor?.load(settings);
    const karaokeMode = ['off', 'continuous', 'discrete'].includes(settings.desktopLyricKaraokeMode)
      ? settings.desktopLyricKaraokeMode
      : settings.desktopLyricKaraokeEnabled === 'false'
        ? 'off'
        : 'continuous';
    Object.entries(DESKTOP_LYRIC_DEFAULTS).forEach(([key, fallback]) => {
      const nextValue = settings[key] ?? fallback;
      if (key === 'desktopLyricTextAlign') {
        const textAlign = ['left', 'center', 'right', 'justify'].includes(nextValue) ? nextValue : fallback;
        document.querySelectorAll('input[name="desktopLyricTextAlign"]').forEach((input) => {
          input.checked = input.value === textAlign;
        });
        return;
      }
      if (key === 'desktopLyricKaraokeMode') {
        document.querySelectorAll('input[name="desktopLyricKaraokeMode"]').forEach((input) => {
          input.checked = input.value === karaokeMode;
        });
        return;
      }
      const input = document.getElementById(key);
      if (key === 'desktopLyricKaraokeEnabled') {
        if (input) input.checked = karaokeMode !== 'off';
        return;
      }
      if (CHECKBOX_KEYS.has(key)) {
        if (input) input.checked = nextValue !== 'false';
        return;
      }
      if (key === 'desktopLyricFontFamily') {
        ensureSavedFontOption(document.getElementById('desktopLyricFontFamily'), nextValue);
      }
      setValue(key, nextValue);
      const rangePair = RANGE_PAIRS.find(([rangeKey]) => rangeKey === key);
      if (rangePair) {
        const displayValue = Number(nextValue) * (rangePair[4] || 1);
        setValue(`${key}Number`, String(Number(displayValue.toFixed(6))));
      }
    });
    forms.refreshParameterRanges?.(document.getElementById('desktopLyricForm'));
    syncDesktopLyricKaraokeColorControls(settings);
    syncParameterLayout();
    preview.applySettings({ ...settings, ...collectDesktopLyric() });
    syncEditorMode();
  }

  function loadWeSingLyricSettings(settings) {
    if (!settings) return;

    const selectedSource = settings.weSingLyricSource === 'qq' ? 'qq' : 'netease';
    document.querySelectorAll('input[name="weSingLyricSource"]').forEach((input) => {
      input.checked = input.value === selectedSource;
    });
    const smartLyricMatch = document.getElementById('weSingSmartLyricMatch');
    if (smartLyricMatch) smartLyricMatch.checked = settings.weSingSmartLyricMatch !== 'false';
  }

  return {
    initDesktopLyricForm,
    collectDesktopLyric,
    loadDesktopLyricSettings,
  };
}
export const desktopLyric = createDesktopLyric();
