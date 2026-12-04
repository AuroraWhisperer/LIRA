// 开播配置、样式媒体选择与设置提交的应用能力。
'use strict';

const {
  DEFAULT_OPENING_STYLE, normalizeOpeningStyle,
  DEFAULT_OPENING_TRACK_MOTION, normalizeOpeningTrackMotion, cleanOpeningText,
} = require('./opening-contract');
const { normalizeSettingsPatch } = require('./settings-contract');
const { OPENING_DEFAULTS, openingStyleSettingsPatch, readBunnyOpeningSettings } = require('../../public/js/shared/opening-settings');
const { normalizeStoredFileName, normalizeStoredCharacterFileName,
  musicFileExists, characterFileExists, saveOpeningMediaFile, removeOpeningMediaFile } = require('./opening-media-store');
const { pruneUploadedMedia } = require('./uploaded-media-retention');

const DEFAULT_AUDIO_URL = '';
const DEFAULT_CHARACTER_URL = '';
const QUALITY_VALUES = new Set(['high', 'normal', 'low']);
const MAX_TEXT_LENGTHS = Object.freeze({
  title: 20,
  subtitle: 40,
  name: 32,
  footer: 48,
});

const BUNNY_SLOTS = { logo: 'openingBunnyLogo', pet: 'openingBunnyPet' };
const mediaOrdersByStore = new WeakMap();

function mediaSlotOrder({ settings }, { settingPrefix }) {
  // Each HTTP request has a fresh context, but both editors use the same settings writer.
  let slots = mediaOrdersByStore.get(settings.setMany);
  if (!slots) {
    slots = new Map();
    mediaOrdersByStore.set(settings.setMany, slots);
  }
  if (!slots.has(settingPrefix)) slots.set(settingPrefix, { issued: 0, committed: 0 });
  return slots.get(settingPrefix);
}

function beginOpeningMediaUpload(context, slot) {
  return ++mediaSlotOrder(context, slot).issued;
}

function commitOpeningMediaSelection(settings, values) {
  // Call after a settings commit so failed or unrelated edits cannot supersede an upload.
  for (const settingPrefix of Object.values(BUNNY_SLOTS)) {
    if (!Object.hasOwn(values, settingPrefix)) continue;
    const order = mediaSlotOrder({ settings }, { settingPrefix });
    order.committed = ++order.issued;
  }
}

function resolveOpeningMediaSlot(kind, style = DEFAULT_OPENING_STYLE, slot = null) {
  const normalizedStyle = normalizeOpeningStyle(style);
  if (normalizedStyle === 'bunny-loading') {
    if (kind !== 'character' || !Object.hasOwn(BUNNY_SLOTS, slot)) return null;
    return { kind: 'bunny', settingPrefix: BUNNY_SLOTS[slot] };
  }
  if (slot !== null) return null;
  if (kind === 'music') {
    const settingPrefix = style === 'classic' ? 'openingAudio' : style === 'pixel-cassette' ? 'openingPixelAudio' : null;
    return settingPrefix ? { kind, settingPrefix } : null;
  }
  if (!normalizedStyle) return null;
  return { kind, settingPrefix: normalizedStyle === 'pixel-cassette' ? 'openingPixelCharacter' : 'openingCharacter' };
}

function saveOpeningMedia(context, slot, upload, revision = beginOpeningMediaUpload(context, slot)) {
  const order = mediaSlotOrder(context, slot);
  if (revision < order.committed) return null;
  pruneUploadedMedia(context);
  const { settings, system, broadcastSnapshot } = context;
  const fileName = saveOpeningMediaFile(system.dataDir, slot.kind, upload);
  try {
    settings.setMany({
      ...(slot.kind === 'bunny' && { [slot.settingPrefix]: 'custom' }),
      [`${slot.settingPrefix}File`]: fileName,
      [`${slot.settingPrefix}Name`]: upload.name,
    });
  } catch (error) {
    try { removeOpeningMediaFile(system.dataDir, slot.kind, fileName); }
    catch (cleanupError) { console.warn('[Opening] Upload rollback failed:', cleanupError.code || 'UNKNOWN'); }
    throw error;
  }
  order.committed = revision;
  broadcastSnapshot('settings');
  return getOpeningConfig({ settings, system });
}

function clearOpeningMedia(context, slot) {
  pruneUploadedMedia(context);
  const { settings, system, broadcastSnapshot } = context;
  const values = {
    [`${slot.settingPrefix}File`]: '',
    [`${slot.settingPrefix}Name`]: '',
  };
  if (slot.kind === 'bunny' && settings.get()[slot.settingPrefix] === 'custom') {
    values[slot.settingPrefix] = settings.defaults[slot.settingPrefix];
  }
  settings.setMany(values);
  const order = mediaSlotOrder(context, slot);
  order.committed = ++order.issued;
  broadcastSnapshot('settings');
  return getOpeningConfig({ settings, system });
}

function updateOpeningStyleSettings({ settings, system, broadcastSnapshot }, style, patch) {
  let values;
  try {
    values = openingStyleSettingsPatch(style, patch);
  } catch (error) {
    throw Object.assign(error, { statusCode: 400 });
  }
  const normalized = normalizeSettingsPatch(values, settings.defaults);
  if (normalized.error) throw Object.assign(new Error(normalized.error), { statusCode: 400 });
  settings.setMany(normalized.values);
  commitOpeningMediaSelection(settings, normalized.values);
  broadcastSnapshot('settings');
  return getOpeningConfig({ settings, system });
}

function bunnyMedia(settings, dataDir, prefix) {
  const file = normalizeStoredCharacterFileName(settings[`${prefix}File`], 'bunny');
  if (!characterFileExists(dataDir, file)) return { url: '', name: '' };
  return { url: `/opening-character/${encodeURIComponent(file)}`, name: cleanOpeningText(settings[`${prefix}Name`], 160) || file };
}

function getOpeningConfig({ settings: settingsStore, system }) {
  const settings = settingsStore.get();
  const dataDir = system?.dataDir;
  const audioFile = normalizeStoredFileName(settings.openingAudioFile);
  const hasUploadedAudio = musicFileExists(dataDir, audioFile);
  const characterFile = normalizeStoredCharacterFileName(settings.openingCharacterFile);
  const hasUploadedCharacter = characterFileExists(dataDir, characterFile);
  const pixelCharacterFile = normalizeStoredCharacterFileName(settings.openingPixelCharacterFile);
  const hasUploadedPixelCharacter = characterFileExists(dataDir, pixelCharacterFile);
  const volume = Number(settings.openingAudioVolume);
  const footer = cleanOpeningText(settings.openingFooter, MAX_TEXT_LENGTHS.footer);
  const classic = {
    enabled: parseBoolean(settings.openingEnabled, false),
    style: normalizeOpeningStyle(settings.openingStyle) || DEFAULT_OPENING_STYLE,
    title: cleanOpeningText(settings.openingTitle, MAX_TEXT_LENGTHS.title) || '唱一首，在一首，给你的歌',
    subtitle: cleanOpeningText(settings.openingSubtitle, MAX_TEXT_LENGTHS.subtitle) || '开播准备中',
    name: cleanOpeningText(settings.openingName, MAX_TEXT_LENGTHS.name),
    footer: footer && footer !== 'SINGING LIVE' ? footer : '欢迎来到直播间',
    quality: QUALITY_VALUES.has(settings.openingQuality) ? settings.openingQuality : OPENING_DEFAULTS.quality,
    trackMotion: normalizeOpeningTrackMotion(settings.openingTrackMotion) || DEFAULT_OPENING_TRACK_MOTION,
    showNotes: true,
    showEq: true,
    audio: 'browser',
    volume: Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 0.35,
    audioUrl: hasUploadedAudio ? `/opening-media/${encodeURIComponent(audioFile)}` : DEFAULT_AUDIO_URL,
    audioName: hasUploadedAudio ? cleanOpeningText(settings.openingAudioName, 160) || audioFile : '',
    hasUploadedAudio,
    characterUrl: hasUploadedCharacter
      ? `/opening-character/${encodeURIComponent(characterFile)}`
      : DEFAULT_CHARACTER_URL,
    characterName: hasUploadedCharacter ? cleanOpeningText(settings.openingCharacterName, 160) || characterFile : '',
    hasUploadedCharacter,
    pixelCharacterUrl: hasUploadedPixelCharacter
      ? `/opening-character/${encodeURIComponent(pixelCharacterFile)}` : DEFAULT_CHARACTER_URL,
    pixelCharacterName: hasUploadedPixelCharacter
      ? cleanOpeningText(settings.openingPixelCharacterName, 160) || pixelCharacterFile : '',
    hasUploadedPixelCharacter,
  };
  const pixelAudioFile = normalizeStoredFileName(settings.openingPixelAudioFile);
  const pixelAudioExists = musicFileExists(dataDir, pixelAudioFile);
  const pixelVolume = Number(settings.openingPixelAudioVolume ?? 0.35);
  const pixel = { ...classic, style: 'pixel-cassette',
    quality: QUALITY_VALUES.has(settings.openingPixelQuality) ? settings.openingPixelQuality : OPENING_DEFAULTS.quality,
    volume: Number.isFinite(pixelVolume) ? Math.max(0, Math.min(1, pixelVolume)) : 0.35,
    audioUrl: pixelAudioExists ? `/opening-media/${encodeURIComponent(pixelAudioFile)}` : '',
    audioName: pixelAudioExists ? cleanOpeningText(settings.openingPixelAudioName, 160) || pixelAudioFile : '',
    hasUploadedAudio: pixelAudioExists,
  };
  const logo = bunnyMedia(settings, dataDir, BUNNY_SLOTS.logo);
  const pet = bunnyMedia(settings, dataDir, BUNNY_SLOTS.pet);
  const bunny = {
    enabled: classic.enabled, style: 'bunny-loading', ...readBunnyOpeningSettings(settings),
    audio: 'none', audioUrl: '',
    bunnyLogoUrl: logo.url, bunnyLogoName: logo.name,
    bunnyPetUrl: pet.url, bunnyPetName: pet.name,
  };
  const styles = { classic: { ...classic, style: 'classic' }, 'pixel-cassette': pixel, 'bunny-loading': bunny };
  return { ...(styles[classic.style] || classic), styles };
}

function parseBoolean(value, fallback) {
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return fallback;
}

module.exports = {
  getOpeningConfig,
  resolveOpeningMediaSlot,
  beginOpeningMediaUpload,
  commitOpeningMediaSelection,
  saveOpeningMedia,
  clearOpeningMedia,
  updateOpeningStyleSettings,
};
