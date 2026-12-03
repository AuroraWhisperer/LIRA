import { theme } from '../shared/theme.js';
import { readQueueStyleSettings } from '../shared/queue-style-settings.js';
import { bindRangeNumber, formatRangeNumber, initParameterRanges, disposeParameterRanges } from '../shared/parameter-range.js';
import { componentField, syncComponentFieldValue, subscribeComponentFields } from './component-preview-panel.js';
import { renderComponentSaveStatus, saveComponentWithFeedback } from './component-save-feedback.js';
import { setOverlayStyle } from './theme-style-view.js';
import { renderPresetCards } from './theme-preset-cards.js';
import { ensureSavedFontOption, registerFontSelect } from '../shared/font-library.js';
import { collectQueueTheme, pickQueueSettings, queueThemeControlValues } from './queue-theme-config.js';

const RANGE_PAIRS = [
  ['themeOpacity', 'themeOpacityNumber', 100],
  ['queueSongFontSize', 'queueSongFontSizeNumber'],
  ['queueTitleFontSize', 'queueTitleFontSizeNumber'],
  ['identityQueueFontSize', 'identityQueueFontSizeNumber'],
  ['overlayRuleFontSize', 'overlayRuleFontSizeNumber'],
  ['backdropBlur', 'backdropBlurNumber'],
  ['glowIntensity', 'glowIntensityNumber'],
  ['queueScrollSpeedRange', 'queueScrollSpeed'],
  ['identityQueueScrollSpeedRange', 'identityQueueScrollSpeed'],
];

export function bindQueueTheme(root, controller) {
  const node = (id) => componentField(root, id);
  const unregisterFonts = ['overlayFontFamily', 'illustratedQueueFontFamily'].map(id => registerFontSelect(node(id)));
  const unbindRanges = RANGE_PAIRS.map(([rangeId, numberId, scale]) => bindRangeNumber(node(rangeId), node(numberId), scale));
  const edit = (event) => {
    if (event.target.type === 'number' && (!event.target.value || !event.target.checkValidity())) return;
    controller.edit(collectQueueTheme(root));
  };
  root.addEventListener('input', edit);
  root.addEventListener('change', edit);
  root.addEventListener('submit', (event) => { event.preventDefault(); void saveComponentWithFeedback(controller, '点歌板主题'); });
  for (const button of root.querySelectorAll('[data-overlay-style]')) button.addEventListener('click', () => {
    const { draft } = controller.getState();
    controller.edit({ overlayQueueStyle: button.dataset.overlayStyle,
      ...(draft.cssStyle ? { cssStyle: null } : {}), ...(draft.resourceStyle ? { resourceStyle: null } : {}) });
  });
  const presets = node('classicPresets');
  if (!presets.firstElementChild) {
    renderPresetCards('classicPresets', theme.classicThemePresets, theme.classicPresetLabels, theme.classicPresetSwatches, root);
  }
  presets.addEventListener('click', (event) => {
    const card = event.target.closest('[data-theme]');
    const preset = card && theme.classicThemePresets[card.dataset.theme];
    if (preset && controller.getState().draft.overlayQueueStyle === 'classic') controller.edit(pickQueueSettings(preset));
  });
  node('quickBeautifyBtn').addEventListener('click', () => controller.edit({ backdropBlur: '20', glowIntensity: '4',
    overlayLowPowerMode: 'false', enableGradient: 'true', gradientEnd: node('gradientEnd').value || '#2a1a2e',
    themeOpacity: '0.30', themeRadius: '14' }));
  node('resetClassicTheme').addEventListener('click', () => controller.edit(pickQueueSettings(theme.defaultThemeLook)));
  node('queueThemeDiscard')?.addEventListener('click', () => controller.discard());
  function render(state) {
    const { draft } = state;
    const active = readQueueStyleSettings(draft, draft.overlayQueueStyle);
    const fontFamily = active.style === 'identity' ? active.fontFamily : draft.overlayFontFamily;
    const controls = queueThemeControlValues(draft);
    ensureSavedFontOption(node('illustratedQueueFontFamily'), active.fontFamily);
    ensureSavedFontOption(node('overlayFontFamily'), fontFamily);
    syncComponentFieldValue(node('overlayFontFamily'), fontFamily);
    for (const [key, value] of Object.entries({ ...draft, ...controls })) {
      if (key === 'overlaySongColor' || key === 'overlayRequesterColor' || key === 'overlayFontFamily') continue;
      const control = node(key);
      if (control) syncComponentFieldValue(control, value);
    }
    for (const key of ['overlaySongColor', 'overlayRequesterColor']) {
      node(key).disabled = !draft[key];
      syncComponentFieldValue(node(`${key}Mode`), draft[key] ? 'custom' : 'inherit');
      syncComponentFieldValue(node(key), draft[key] || draft.themeText || '#fff7fb');
    }
    node('queueScrollSpeedRange').value = controls.queueScrollSpeed;
    node('identityQueueScrollSpeedRange').value = controls.identityQueueScrollSpeed;
    for (const [rangeId, numberId, scale] of RANGE_PAIRS) {
      syncComponentFieldValue(node(numberId), formatRangeNumber(node(rangeId).value, scale));
    }
    setOverlayStyle(draft.overlayQueueStyle, root, draft.resourceStyle?.preset, draft.cssStyle);
    initParameterRanges(root);
    const save = node('queueThemeSave');
    if (save) save.disabled = !state.dirty || state.saving;
    const discard = node('queueThemeDiscard');
    if (discard) discard.disabled = !state.dirty || state.saving;
    const status = node('queueThemeSaveState');
    renderComponentSaveStatus(status, state);
  }
  const unsubscribe = subscribeComponentFields(root, controller, render);
  return { dispose() {
    unsubscribe();
    unregisterFonts.forEach(dispose => dispose?.());
    unbindRanges.forEach(unbind => unbind());
    disposeParameterRanges(root);
  } };
}
