import { GIFT_WISH_RIBBON_FIELDS } from './gift-wish-ribbon-appearance.js';

const settingFields = (prefix, types) => Object.fromEntries(Object.entries(types).map(([field, type]) =>
  [field, { key: `${prefix}${field[0].toUpperCase()}${field.slice(1)}`, type }]));

// Only the wire keys and value types are needed by standalone browser sources.
const fieldsByType = {
  'heart-box-collection': settingFields('heartBoxCollection', { showRewards: 'boolean', backgroundStyle: 'string' }),
  'live-rankings': settingFields('liveRankings', {
    range: 'string', columns: 'string', theme: 'string', fontSize: 'number', showAvatar: 'boolean', accent: 'string',
  }),
  'gift-wishes': settingFields('giftWish', {
    period: 'string', showCompleted: 'boolean', limit: 'number', gap: 'number',
    ...Object.fromEntries(Object.entries(GIFT_WISH_RIBBON_FIELDS).map(([field, definition]) =>
      [field, typeof definition.default])),
  }),
  games: settingFields('game', { showTitle: 'boolean', showDanmaku: 'boolean', opacity: 'number' }),
  wheel: settingFields('wheel', { showResult: 'boolean', textColor: 'string', labelFontSize: 'number', opacity: 'number' }),
};

export const SHARED_SCENE_SETTING_FIELDS = Object.freeze(Object.fromEntries(
  Object.entries(fieldsByType).map(([type, fields]) =>
    [type, Object.fromEntries(Object.entries(fields).map(([field, { key }]) => [field, key]))]),
));

export function readSceneAppearanceSettings(type, settings = {}, defaults) {
  const appearance = {};
  for (const [field, definition] of Object.entries(fieldsByType[type])) {
    const raw = settings[definition.key];
    const unset = raw == null || raw === 'null';
    if (unset && !defaults) continue;
    const value = unset ? defaults[definition.key] : raw;
    if (definition.type === 'boolean') appearance[field] = value === true || value === 'true';
    else if (definition.type === 'number') appearance[field] = Number(value);
    else appearance[field] = value;
  }
  if (type === 'gift-wishes' && settings.giftWishRibbonDecorationStyle && settings.giftWishRibbonDecorationStyle !== 'null') {
    // An explicit choice also supersedes the old per-layer "show decorations" toggle.
    appearance.ribbonDecorations = appearance.ribbonDecorationStyle !== 'none';
  }
  return appearance;
}
