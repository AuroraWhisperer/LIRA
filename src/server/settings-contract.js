'use strict';

const { cleanText } = require('../shared/utils');
const { isAccountAvatar } = require('../shared/account-avatar');
const { normalizeRoomInput } = require('../bilibili/room-input');
const { BLINDBOX_STYLE_IDS } = require('../../public/js/shared/blindbox-styles.js');
const { CASTLE_FIELDS } = require('../../public/js/shared/blindbox-castle-appearance.js');
const {
  INTERACTION_APPEARANCE_DEFAULTS,
  normalizeInteractionAppearanceValue,
} = require('../../public/js/shared/interaction-appearance.js');
const { parseCustomReplyRules } = require('../bilibili/custom-reply-service');
const { normalizeFrameSettingValue } = require('../bilibili/gift/frame-config');
const { normalizeGiftMotionSetting } = require('../bilibili/gift/motion-config');
const { GIFT_MOTION_DEFAULTS } = require('../../public/js/shared/gift-motion-settings.js');
const { SHARED_SCENE_SETTING_FIELDS, SHARED_SCENE_SETTING_DEFAULTS } = require('../../public/js/shared/scene-shared-appearance.js');
const { normalizeSceneExtraConfig } = require('./scene-extra-config');
const { normalizeGuardThanksSettingValue } = require('../bilibili/gift/guard-thanks-config');
const {
  normalizeGiftBlindBoxConfig,
  normalizeGiftBlindBoxCustomConfigV2,
} = require('../bilibili/gift/blind-box-config');
const { normalizeOpeningStyle, normalizeOpeningTrackMotion } = require('./opening-contract');
const { BUNNY_SETTING_FIELDS } = require('../../public/js/shared/opening-settings.js');
const { normalizeWeSingCachePath, normalizeWeSingLyricOffsetMs } = require('../music/wesing-cache');
const { CLOCK_SETTING_KEYS, normalizeClockSettingValue } = require('./clock-contract');
const { NOW_PLAYING_SETTING, normalizeNowPlayingSetting } = require('./now-playing-settings');
const { LYRIC_VISUAL_DEFAULTS, ADVANCED_LYRIC_PRESETS_SETTING, normalizeLyricVisualSetting,
  normalizeAdvancedLyricPresets } = require('../../public/js/shared/advanced-lyric-appearance.js');
const { CLOUD_SETTING_KEYS, hasCloudSettingChanges } = require('../shared/cloud-settings');
const { SONG_REQUEST_CONTROL_KEYS, normalizeSongRequestSettingValue, serializeSongRequestSettings } = require('../shared/song-request-settings');
const CLOUD_BOOLEAN_KEYS = new Set([
  'danmakuMonitoringEnabled',
  'giftMonitoringEnabled',
  'giftEffectDanmakuEnabled',
  'enableBilibili',
  'paused',
  'onlyFromLibrary',
  'allowDuplicate',
  'guardPriorityEnabled',
]);
const JSON_SETTING_KEYS = new Set(['checkinBlessings', 'fortunePool']);
const FRAME_SETTING_KEYS = new Set([
  'giftFrameEnabled',
  'giftFrameThresholdRmb',
  'giftFrameStyleTriggers',
]);
const GUARD_THANKS_SETTING_KEYS = new Set(['guardThanksEnabled', 'guardThanksTextMode', 'guardThanksStyle',
  'guardThanksAuroraEnabled', 'guardThanksAuroraTextMode', 'guardThanksClassicEnabled', 'guardThanksClassicTextMode', 'guardThanksNauticalEnabled']);
const DANMAKU_OVERLAY_STYLES = new Set(['bubble', 'signal', 'minimal', 'ranked', 'transparent', 'identity', 'outline']);

function normalizeSettingValue(key, rawValue, defaultValue) {
  if (key === 'songBoardCategory') {
    if (rawValue === defaultValue) return defaultValue;
    try { return normalizeSceneExtraConfig('songlist', { category: rawValue }).category.trim(); }
    catch { return null; }
  }
  if (key === 'accountAvatar') return isAccountAvatar(rawValue) ? rawValue : null;
  if (Object.hasOwn(SHARED_SCENE_SETTING_DEFAULTS, key)) {
    if (rawValue === 'null' && defaultValue === 'null') return rawValue;
    const [type, fields] = Object.entries(SHARED_SCENE_SETTING_FIELDS).find(([, fields]) => Object.values(fields).includes(key));
    const field = Object.keys(fields).find(field => fields[field] === key);
    try { return String(normalizeSceneExtraConfig(type, { [field]: rawValue })[field]); }
    catch (_) { return null; }
  }
  if (Object.hasOwn(LYRIC_VISUAL_DEFAULTS, key)) return normalizeLyricVisualSetting(key, rawValue);
  if (key === 'desktopLyricLineGap' || key === 'desktopLyricWordBounceEnabled') {
    try { return normalizeSceneExtraConfig('lyrics', { [key]: rawValue })[key]; }
    catch (_) { return null; }
  }
  if (key === ADVANCED_LYRIC_PRESETS_SETTING) return normalizeAdvancedLyricPresets(rawValue);
  if (Object.hasOwn(GIFT_MOTION_DEFAULTS, key)) return normalizeGiftMotionSetting(key, rawValue);
  if (key === NOW_PLAYING_SETTING) return normalizeNowPlayingSetting(rawValue);
  if (SONG_REQUEST_CONTROL_KEYS.includes(key)) return normalizeSongRequestSettingValue(key, rawValue);
  if (key === 'identityQueueMedalStyle') return ['level', 'level-name'].includes(rawValue) ? rawValue : null;
  if (key === 'queueLivePinMode') return ['pin', 'keep'].includes(rawValue) ? rawValue : null;
  if (key === 'queueLivePinModeConfigured') return ['false', 'true'].includes(rawValue) ? rawValue : null;
  if (key === 'queueRequestRequesterColor' || key === 'queueRequestSongColor') {
    return typeof rawValue === 'string' && /^#[0-9a-f]{6}$/i.test(rawValue) ? rawValue.toLowerCase() : null;
  }
  if (key === 'blindboxStyle') {
    return typeof rawValue === 'string' && BLINDBOX_STYLE_IDS.includes(rawValue.trim())
      ? rawValue.trim() : null;
  }
  if (Object.hasOwn(CASTLE_FIELDS, key)) {
    try { return String(normalizeSceneExtraConfig('blindbox', { [key]: rawValue })[key]); }
    catch { return null; }
  }
  if (['blindboxWinnersOnly', 'blindboxHeartBoxOnly', 'blindboxCompact', 'blindboxAutoPages', 'blindboxShowCastlesRemaining', 'blindboxShowOpenedSinceCastle'].includes(key)) {
    return [true, false, 'true', 'false'].includes(rawValue) ? String(rawValue) : null;
  }
  if (key === 'blindboxCastleMultiplier' || key === 'blindboxCastlesRemaining') {
    if (!['string', 'number'].includes(typeof rawValue)) return null;
    const raw = String(rawValue).trim();
    if (key === 'blindboxCastleMultiplier' && raw === '') return '';
    const value = Number(raw);
    if (raw === '' || !Number.isFinite(value)) return null;
    if (key === 'blindboxCastlesRemaining') return Number.isInteger(value) && value >= 0 && value <= 99999 ? String(value) : null;
    return value >= 0.01 && value <= 1000 && Math.abs(value * 100 - Math.round(value * 100)) < 0.000001 ? String(value) : null;
  }
  if (key === 'blindboxOverlayTop') {
    const value = Number(rawValue);
    return ['string', 'number'].includes(typeof rawValue) && String(rawValue).trim() !== ''
      && Number.isInteger(value) && value >= -1 && value <= 10 ? String(value) : null;
  }
  if (Object.hasOwn(INTERACTION_APPEARANCE_DEFAULTS, key)) return normalizeInteractionAppearanceValue(key, rawValue);
  if (key === 'weSingCachePath' || key === 'weSingLyricOffsetMs') {
    try {
      return key === 'weSingCachePath'
        ? normalizeWeSingCachePath(rawValue)
        : String(normalizeWeSingLyricOffsetMs(rawValue));
    } catch (_) {
      return null;
    }
  }
  if (CLOUD_BOOLEAN_KEYS.has(key)) {
    if (rawValue === true || rawValue === 1 || rawValue === 'true' || rawValue === '1') return 'true';
    if (rawValue === false || rawValue === 0 || rawValue === 'false' || rawValue === '0') return 'false';
    return null;
  }
  if (key === 'songCooldownMode') return ['off', 'hours', 'days'].includes(rawValue) ? rawValue : null;
  if (key === 'queueLimit' || key === 'userCooldownSeconds' || key === 'songCooldownValue') {
    if (key === 'userCooldownSeconds' && rawValue === '') return '0';
    if (typeof rawValue !== 'number' && typeof rawValue !== 'string') return null;
    if (typeof rawValue === 'string' && !/^\s*[0-9]+\s*$/u.test(rawValue)) return null;
    const number = Number(rawValue);
    const min = key === 'userCooldownSeconds' ? 0 : 1;
    const max = key === 'queueLimit' ? 300 : key === 'songCooldownValue' ? 999 : 3600;
    return Number.isInteger(number) && number >= min && number <= max ? String(number) : null;
  }
  if (FRAME_SETTING_KEYS.has(key)) return normalizeFrameSettingValue(key, rawValue);
  if (GUARD_THANKS_SETTING_KEYS.has(key)) return normalizeGuardThanksSettingValue(key, rawValue);
  if (CLOCK_SETTING_KEYS.has(key)) return normalizeClockSettingValue(key, rawValue);
  if (key === 'danmakuOverlayStyle') {
    const value = String(rawValue || '').trim();
    return DANMAKU_OVERLAY_STYLES.has(value) ? value : null;
  }
  if (key === 'danmakuFullscreenDurationSeconds') {
    const value = normalizeFullscreenDurationSeconds(rawValue);
    return value === null ? null : String(value);
  }
  if (key === 'openingTrackMotion') return normalizeOpeningTrackMotion(rawValue);
  if (key === 'openingStyle') return normalizeOpeningStyle(rawValue);
  // Upload and clear commit the selected file and its display name together.
  if (/^openingBunny(?:Logo|Pet)(?:File|Name)$/.test(key)) return null;
  if (Object.hasOwn(BUNNY_SETTING_FIELDS, key)) {
    const field = BUNNY_SETTING_FIELDS[key];
    if (typeof rawValue === 'string' && !rawValue.trim()) return null;
    try { return String(normalizeSceneExtraConfig('opening', { [field]: rawValue })[field]); }
    catch { return null; }
  }
  if (key === 'openingPixelQuality') return ['normal', 'high', 'low'].includes(rawValue) ? rawValue : null;
  if (['openingPixelShowNotes', 'openingPixelShowEq'].includes(key)) {
    return [true, false, 'true', 'false'].includes(rawValue) ? String(rawValue) : null;
  }
  if (key === 'openingPixelAudioVolume') {
    const value = Number(rawValue);
    return ['string', 'number'].includes(typeof rawValue) && String(rawValue).trim() !== ''
      && Number.isFinite(value) && value >= 0 && value <= 1 ? String(value) : null;
  }
  if (key === 'roomId') {
    const value = normalizeRoomInput(rawValue);
    return String(rawValue || '').trim() && !value ? null : value;
  }
  if (key === 'customReplyRules') return JSON.stringify(parseCustomReplyRules(rawValue));
  if (key === 'songRequestBlacklist') {
    if (typeof rawValue !== 'string') return null;
    return [...new Set(rawValue.split(/\r\n?|\n/).map(cleanText).filter(Boolean))].join('\n');
  }
  if (key === 'giftBlindBoxConfig') {
    try {
      const input = typeof rawValue === 'string' ? JSON.parse(rawValue) : rawValue;
      return JSON.stringify(normalizeGiftBlindBoxConfig(input));
    } catch {
      return null;
    }
  }
  if (key === 'giftBlindBoxCustomConfigV2') {
    if (rawValue === null || rawValue === 'null') return 'null';
    try {
      const input = typeof rawValue === 'string' ? JSON.parse(rawValue) : rawValue;
      return JSON.stringify(normalizeGiftBlindBoxCustomConfigV2(input));
    } catch {
      return null;
    }
  }
  if (JSON_SETTING_KEYS.has(key)) {
    if (rawValue === null || rawValue === undefined) return String(rawValue);
    return typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue);
  }
  return String(rawValue);
}

function normalizeFullscreenDurationSeconds(rawValue) {
  let value;
  if (typeof rawValue === 'number') value = rawValue;
  else if (typeof rawValue === 'string' && /^\d+$/.test(rawValue.trim())) value = Number(rawValue.trim());
  else return null;
  return Number.isSafeInteger(value) && value >= 2 && value <= 30 ? value : null;
}

function normalizeSettingsPatch(input, defaults) {
  const values = {};
  for (const [key, rawValue] of Object.entries(input || {})) {
    if (!Object.prototype.hasOwnProperty.call(defaults, key)) continue;
    const value = normalizeSettingValue(key, rawValue, defaults[key]);
    if (value === null) return { error: `设置 ${key} 的值无效。` };
    values[key] = value;
  }
  return { values };
}

function normalizeCloudSettingsSnapshot(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('云端同步设置格式无效。');
  const values = {};
  const effectEnabled = normalizeSettingValue('giftEffectDanmakuEnabled', input.giftEffectDanmakuEnabled ?? false);
  if (effectEnabled === null) throw new Error('云端弹幕礼物特效开关无效。');
  values.giftEffectDanmakuEnabled = effectEnabled;
  for (const key of CLOUD_SETTING_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) throw new Error(`云端同步设置缺少 ${key}。`);
    const value = normalizeSettingValue(key, input[key]);
    if (value === null) throw new Error(`云端同步设置 ${key} 的值无效。`);
    values[key] = value;
  }
  for (const key of ['danmakuMonitoringEnabled', 'giftMonitoringEnabled', 'songCooldownMode', 'songCooldownValue', 'guardPriorityEnabled', ...SONG_REQUEST_CONTROL_KEYS]) {
    if (!Object.hasOwn(input, key)) continue;
    const value = normalizeSettingValue(key, input[key]);
    if (value === null) throw new Error(`云端同步设置 ${key} 的值无效。`);
    values[key] = value;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'giftBlindBoxConfig')) {
    const value = normalizeSettingValue('giftBlindBoxConfig', input.giftBlindBoxConfig);
    if (value === null) throw new Error('INVALID_GIFT_BLIND_BOX_CONFIG');
    values.giftBlindBoxConfig = value;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'giftBlindBoxCustomConfigV2')) {
    const value = normalizeSettingValue('giftBlindBoxCustomConfigV2', input.giftBlindBoxCustomConfigV2);
    if (value === null) throw new Error('INVALID_GIFT_BLIND_BOX_CONFIG');
    values.giftBlindBoxCustomConfigV2 = value;
  }
  return values;
}

function serializeCloudSettings(settings) {
  const values = {
    ...serializeSongRequestSettings(settings),
    giftEffectDanmakuEnabled: settings.giftEffectDanmakuEnabled === 'true',
    roomId: normalizeRoomInput(settings.roomId),
    enableBilibili: settings.enableBilibili === 'true',
    danmakuMonitoringEnabled: (settings.danmakuMonitoringEnabled ?? settings.enableBilibili) === 'true',
    giftMonitoringEnabled: (settings.giftMonitoringEnabled ?? settings.enableBilibili) === 'true',
    paused: settings.paused === 'true',
    queueLimit: Number(settings.queueLimit),
    userCooldownSeconds: Number(settings.userCooldownSeconds),
    songCooldownMode: settings.songCooldownMode || 'off',
    songCooldownValue: Number(settings.songCooldownValue || 1),
    onlyFromLibrary: settings.onlyFromLibrary === 'true',
    allowDuplicate: settings.allowDuplicate === 'true',
    guardPriorityEnabled: settings.guardPriorityEnabled === 'true',
    giftBlindBoxConfig: normalizeGiftBlindBoxConfig(JSON.parse(settings.giftBlindBoxConfig)),
  };
  const customConfigV2 = JSON.parse(settings.giftBlindBoxCustomConfigV2 || 'null');
  if (Array.isArray(customConfigV2)) {
    values.giftBlindBoxCustomConfigV2 = normalizeGiftBlindBoxCustomConfigV2(customConfigV2);
  }
  return values;
}

module.exports = {
  hasCloudSettingChanges,
  normalizeCloudSettingsSnapshot,
  normalizeSettingsPatch,
  serializeCloudSettings,
};
