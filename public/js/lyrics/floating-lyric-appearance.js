import { parseHexColor } from '../shared/color-value.js';
import { findSharedFont } from '../shared/font-catalog.js';

export const FLOATING_LYRIC_DEFAULTS = Object.freeze({
  orientation: 'horizontal',
  layout: 'double',
  alignment: 'stagger',
  fontFamily: 'system',
  fontSize: 34,
  fontWeight: '700',
  traditionalMode: false,
  sungColor: '#ffd17a',
  unsungColor: '#f7f7f2',
  strokeColor: '#19212b',
  strokeWidth: 2,
  shadow: true,
  opacity: 1,
  dimNextLine: false,
  showTranslation: true,
  showRoma: false,
  hideOnPause: false,
  alwaysOnTop: true,
  coverTaskbar: false,
  scalePercent: 100,
  width: 680,
  height: 440,
});

export function normalizeFloatingLyricAppearance(input) {
  const defaults = FLOATING_LYRIC_DEFAULTS;
  const values = input || {};
  function number(key, min, max) {
    const value = values[key];
    const n = typeof value === 'string' && value.trim() ? Number(value) : value;
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : defaults[key];
  }
  function flag(key) {
    if (values[key] === true || values[key] === 'true') return true;
    if (values[key] === false || values[key] === 'false') return false;
    return defaults[key];
  }
  const family = typeof values.fontFamily === 'string' ? values.fontFamily.trim() : '';
  // The shared local-font menu emits one quoted, CSS-escaped family name.
  const localFamily = /^"(?:[^"\\\u0000-\u001f\u007f]|\\["\\]){1,200}"$/u.test(family);
  const weight = String(values.fontWeight);
  return {
    orientation: values.orientation === 'vertical' ? 'vertical' : defaults.orientation,
    layout: values.layout === 'single' ? 'single' : defaults.layout,
    alignment: ['center', 'left', 'right'].includes(values.alignment) ? values.alignment : defaults.alignment,
    fontFamily: findSharedFont(family)?.value || (localFamily ? family : defaults.fontFamily),
    fontSize: number('fontSize', 24, 72),
    fontWeight: ['400', '600', '700', '900'].includes(weight) ? weight : defaults.fontWeight,
    traditionalMode: flag('traditionalMode'),
    sungColor: parseHexColor(values.sungColor)?.hex || defaults.sungColor,
    unsungColor: parseHexColor(values.unsungColor)?.hex || defaults.unsungColor,
    strokeColor: parseHexColor(values.strokeColor)?.hex || defaults.strokeColor,
    strokeWidth: number('strokeWidth', 0, 5),
    shadow: flag('shadow'),
    opacity: number('opacity', 0.3, 1),
    dimNextLine: flag('dimNextLine'),
    showTranslation: flag('showTranslation'),
    showRoma: flag('showRoma'),
    hideOnPause: flag('hideOnPause'),
    alwaysOnTop: flag('alwaysOnTop'),
    coverTaskbar: flag('coverTaskbar'),
    scalePercent: Math.round(number('scalePercent', 50, 200)),
    width: Math.round(number('width', 480, 1600)),
    height: Math.round(number('height', 320, 1600)),
  };
}
