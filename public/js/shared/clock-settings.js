import { normalizeStyleParameters, styleParameterDefaults } from './component-style-parameters.js';

export const CLOCK_STYLE_LABELS = Object.freeze({
  peach: '今天也要闪闪发光', starlight: '今晚与星星一起值班', soda: '今天也要元气满满',
  'timeline-horizontal': '', 'timeline-vertical': '', digital: '', minimal: '', orbit: '', flip: '', 'moonlit-fan': '',
});
export const FLIP_PALETTES = Object.freeze({
  light: ['#e4e4e4', '#ffffff', '#303030'], dark: ['#757575', '#353535', '#ffffff'],
  lilac: ['#cb69e3', '#ffffff', '#bc59d6'],
});
export const CLOCK_FLIP_COLORS = Object.freeze({
  flipFrameColor: FLIP_PALETTES.light[0],
  flipFaceColor: FLIP_PALETTES.light[1],
  flipTextColor: FLIP_PALETTES.light[2],
});
export const CLOCK_APPEARANCE_KEYS = Object.freeze({ showDate: 'clockShowDate', showSeconds: 'clockShowSeconds',
  hourFormat: 'clockHourFormat', label: 'clockLabel', flipFrameColor: 'clockFlipFrameColor',
  flipFaceColor: 'clockFlipFaceColor', flipTextColor: 'clockFlipTextColor', moonMode: 'clockMoonMode',
  moonIntervalSeconds: 'clockMoonIntervalSeconds' });

export function clockStyleOptions(config, saved = {}) {
  const appearance = Object.fromEntries(Object.keys(CLOCK_APPEARANCE_KEYS).map(key => [key, config[key]]));
  const defaultLabel = !config.label || config.label === CLOCK_STYLE_LABELS[config.style];
  return Object.fromEntries(Object.keys(CLOCK_STYLE_LABELS).map(style => [style, {
    ...appearance, ...(defaultLabel ? { label: CLOCK_STYLE_LABELS[style] } : {}), ...saved[style],
  }]));
}

export function clockAppearanceChange(config, patch) {
  return { ...patch, ...(config.styleOptions && !config.resourceStyle && !config.mediaStyle && !config.cssStyle ? { styleOptions: { ...config.styleOptions,
    [config.style]: { ...config.styleOptions[config.style], ...patch } } } : {}) };
}

export function hasNativeClockProfiles(config) {
  return config.styleOptions && Object.hasOwn(config, 'hourFormat') && Object.hasOwn(CLOCK_STYLE_LABELS, config.style)
    && !config.resourceStyle && !config.mediaStyle && !config.cssStyle;
}

function clockFields(source) {
  return Object.fromEntries(Object.entries(source || {}).filter(([key]) => Object.hasOwn(CLOCK_APPEARANCE_KEYS, key)));
}

// In a tagged map, null removes a group and an empty map resets the style. Old maps replace the style.
function isClockEffectPatch(style, effects) {
  return Object.hasOwn(CLOCK_STYLE_LABELS, style) && effects?.patch && typeof effects.patch === 'object'
    && !Array.isArray(effects.patch) && Object.keys(effects).length === 1;
}

export function clockGroupRemoval(draft, group) {
  if (hasNativeClockProfiles(draft)) return { styleParameters: { [draft.style]: { patch: { [group]: null } } } };
}

function clockEffectPatch(before = {}, after) {
  const patch = {};
  for (const name of Object.keys(before)) {
    if (!Object.hasOwn(after, name)) patch[name] = null;
  }
  for (const [name, settings] of Object.entries(after)) {
    const previous = { ...styleParameterDefaults(name), ...before[name] };
    const changed = Object.entries(settings).filter(([key, value]) => value !== previous[key]);
    if (changed.length || !before[name]) patch[name] = Object.fromEntries(changed);
  }
  return patch;
}

export function normalizeClockPreviewParameters(parameters) {
  const deltas = Object.entries(parameters || {}).filter(([style, effects]) => isClockEffectPatch(style, effects));
  if (!deltas.length) return normalizeStyleParameters('clock', parameters);
  const values = { ...parameters };
  for (const [style, { patch }] of deltas) {
    values[style] = Object.fromEntries(Object.entries(patch).map(([group, fields]) => [group, fields === null ? {} : fields]));
  }
  const normalized = normalizeStyleParameters('clock', values);
  // Validation fills defaults. Keep only the keys actually sent, including explicit group removals.
  for (const [style, { patch }] of deltas) {
    const checked = {};
    for (const [name, fields] of Object.entries(patch)) {
      checked[name] = fields === null ? null : Object.fromEntries(Object.keys(fields).map(key => [key, normalized[style][name][key]]));
    }
    normalized[style] = { patch: checked };
  }
  return normalized;
}

function mergeClockEffects(current, changes) {
  const merged = { ...current };
  for (const [style, effects] of Object.entries(changes)) {
    if (!isClockEffectPatch(style, effects)) {
      merged[style] = effects;
      continue;
    }
    const groups = Object.keys(effects.patch).length ? { ...merged[style] } : {};
    for (const [name, fields] of Object.entries(effects.patch)) {
      if (fields === null) delete groups[name];
      else groups[name] = { ...styleParameterDefaults(name), ...groups[name], ...fields };
    }
    merged[style] = groups;
  }
  return merged;
}

// Local controls edit a full draft. Across the relay only the edited profile fields travel.
export function clockPreviewPatch(draft, change) {
  if (!hasNativeClockProfiles(draft)) return change;
  const { styleOptions, styleParameters, ...patch } = change;
  const flat = clockFields(patch);
  for (const key of Object.keys(flat)) delete patch[key];
  const options = {};
  for (const [name, profile] of Object.entries(styleOptions || { [change.style ?? draft.style]: flat })) {
    const fields = Object.entries(profile).filter(([key, value]) => value !== draft.styleOptions[name]?.[key]);
    if (fields.length) options[name] = Object.fromEntries(fields);
  }
  if (Object.keys(options).length) patch.styleOptions = options;
  if (styleParameters) {
    const edited = {};
    for (const [style, groups] of Object.entries(styleParameters)) {
      const previous = draft.styleParameters?.[style];
      if (JSON.stringify(groups) === JSON.stringify(previous)) continue;
      if (!Object.hasOwn(CLOCK_STYLE_LABELS, style) || isClockEffectPatch(style, groups)) {
        edited[style] = groups;
      } else if (!Object.keys(groups).length) {
        edited[style] = { patch: {} };
      } else {
        const fields = clockEffectPatch(previous, groups);
        if (Object.keys(fields).length) edited[style] = { patch: fields };
      }
    }
    if (Object.keys(edited).length) patch.styleParameters = edited;
  }
  return patch;
}

export function mergeClockPreviewPatch(draft, change) {
  if (!hasNativeClockProfiles(draft)) {
    if (Object.entries(change.styleParameters || {}).some(([style, groups]) => isClockEffectPatch(style, groups))) {
      return { ...change, styleParameters: mergeClockEffects(draft.styleParameters, change.styleParameters) };
    }
    return change;
  }
  const style = change.style ?? draft.style;
  const patch = { ...change };
  if (change.styleOptions) {
    const profiles = Object.entries(change.styleOptions).map(([name, fields]) =>
      [name, { ...draft.styleOptions[name], ...fields }]);
    patch.styleOptions = { ...draft.styleOptions, ...Object.fromEntries(profiles) };
  } else {
    // Older previews can send just the flat fields of the selected clock.
    const fields = clockFields(change);
    if (Object.keys(fields).length) patch.styleOptions = { ...draft.styleOptions, [style]: { ...draft.styleOptions[style], ...fields } };
  }
  if (change.styleParameters) patch.styleParameters = mergeClockEffects(draft.styleParameters, change.styleParameters);
  const selected = change.style ? (patch.styleOptions || draft.styleOptions)[style] : change.styleOptions?.[style];
  return { ...clockFields(selected), ...patch };
}

export function clockProfileEditor(controller) {
  return controller.editClockProfile ?? ((change, options) =>
    controller.edit(mergeClockPreviewPatch(controller.getState().draft, change), options));
}

export function readClockMoonConfig(source) {
  const interval = String(source.moonIntervalSeconds ?? '').trim();
  const seconds = /^\d+$/.test(interval) ? Number(interval) : NaN;
  return {
    moonMode: ['light', 'dark', 'auto'].includes(source.moonMode) ? source.moonMode : 'light',
    moonIntervalSeconds: Number.isInteger(seconds) && seconds >= 1 && seconds <= 86400 ? seconds : 30,
  };
}

export function clockSettingsPayload(config) {
  return { ...(config.styleParameters === undefined ? {} : { clockStyleParameters: JSON.stringify(config.styleParameters) }),
    ...(config.styleOptions === undefined ? {} : { clockStyleOptions: JSON.stringify(config.styleOptions) }),
    clockStyle: config.style, clockShowDate: config.showDate ? 'true' : 'false',
    clockShowSeconds: config.showSeconds ? 'true' : 'false', clockHourFormat: config.hourFormat,
    clockLabel: config.label, clockFlipFrameColor: config.flipFrameColor || CLOCK_FLIP_COLORS.flipFrameColor,
    clockFlipFaceColor: config.flipFaceColor || CLOCK_FLIP_COLORS.flipFaceColor,
    clockFlipTextColor: config.flipTextColor || CLOCK_FLIP_COLORS.flipTextColor,
    clockMoonMode: config.moonMode ?? 'light', clockMoonIntervalSeconds: String(config.moonIntervalSeconds ?? 30) };
}

export function clockConfigFromSettings(settings) {
  const style = Object.hasOwn(CLOCK_STYLE_LABELS, settings.clockStyle) ? settings.clockStyle : 'peach';
  let styleParameters;
  if (settings.clockStyleParameters !== undefined) {
    try { styleParameters = normalizeStyleParameters('clock', JSON.parse(settings.clockStyleParameters)); }
    catch { styleParameters = {}; }
  }
  const config = { ...(styleParameters === undefined ? {} : { styleParameters }), style, showDate: settings.clockShowDate !== 'false', showSeconds: settings.clockShowSeconds !== 'false',
    hourFormat: settings.clockHourFormat === '12' ? '12' : '24', label: settings.clockLabel || CLOCK_STYLE_LABELS[style],
    flipFrameColor: settings.clockFlipFrameColor || CLOCK_FLIP_COLORS.flipFrameColor,
    flipFaceColor: settings.clockFlipFaceColor || CLOCK_FLIP_COLORS.flipFaceColor,
    flipTextColor: settings.clockFlipTextColor || CLOCK_FLIP_COLORS.flipTextColor,
    ...readClockMoonConfig({ moonMode: settings.clockMoonMode, moonIntervalSeconds: settings.clockMoonIntervalSeconds }) };
  if (settings.clockStyleOptions === undefined) return config;
  let stored;
  try { stored = JSON.parse(settings.clockStyleOptions); } catch { stored = {}; }
  const options = clockStyleOptions(config, stored || {});
  return { ...config, ...options[style], styleOptions: options };
}
