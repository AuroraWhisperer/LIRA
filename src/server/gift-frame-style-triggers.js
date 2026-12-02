'use strict';

// 组合根使用：列出消费礼物事件的全屏礼物感谢导入样式，并把升级前共用的开关迁移为各样式独立设置。
const { listComponentMediaStyleIds } = require('../storage/component-style-store');
const { DEFAULT_FRAME_SETTINGS, normalizeFrameSettingValue, normalizeThresholdRmb } = require('../bilibili/gift/frame-config');
const {
  GIFT_FRAME_STYLE_TRIGGERS_KEY,
  MAX_GIFT_FRAME_STYLE_TRIGGERS,
  readGiftFrameStyleTrigger,
  writeGiftFrameStyleTrigger,
} = require('../../public/js/shared/gift-frame-style-triggers.js');

// Removed library cards stay listed: existing scenes may still play them.
function listGiftFrameTriggerStyleIds(dataDir) {
  if (!dataDir) return [];
  return listComponentMediaStyleIds(dataDir, 'gift-frame');
}

// Idempotent: runs only while the key is still unset; an unreadable library is retried next start.
function migrateGiftFrameStyleTriggers(settingsStore, dataDir) {
  const settings = settingsStore.getSettings();
  if (settings[GIFT_FRAME_STYLE_TRIGGERS_KEY] !== '') return false;
  let ids;
  try { ids = listGiftFrameTriggerStyleIds(dataDir); } catch { return false; }
  const enabled = settings.giftFrameEnabled === 'true' ? 'true' : 'false';
  const thresholdRmb = normalizeThresholdRmb(settings.giftFrameThresholdRmb) ?? DEFAULT_FRAME_SETTINGS.giftFrameThresholdRmb;
  const triggers = Object.fromEntries([...new Set(ids)].slice(-MAX_GIFT_FRAME_STYLE_TRIGGERS)
    .map((id) => [id, { enabled, thresholdRmb }]));
  settingsStore.setSetting(GIFT_FRAME_STYLE_TRIGGERS_KEY, JSON.stringify(triggers));
  return true;
}

// Merge at the settings owner. Other cards or canvases may have saved since this editor opened.
function patchGiftFrameStyleTrigger(context, id, patch) {
  const ids = listGiftFrameTriggerStyleIds(context.system.dataDir);
  if (!ids.includes(id)) throw Object.assign(new Error('找不到此礼物样式。'), { statusCode: 404 });
  if (!patch || typeof patch !== 'object' || !Object.keys(patch).length
    || Object.keys(patch).some(key => !['enabled', 'thresholdRmb'].includes(key))
    || Object.hasOwn(patch, 'enabled') && typeof patch.enabled !== 'boolean'
    || Object.hasOwn(patch, 'thresholdRmb') && !['number', 'string'].includes(typeof patch.thresholdRmb)) {
    throw Object.assign(new Error('礼物触发设置无效。'), { statusCode: 400 });
  }
  const settings = context.settings.get();
  const next = { ...readGiftFrameStyleTrigger(settings, id), ...patch };
  const key = GIFT_FRAME_STYLE_TRIGGERS_KEY;
  const value = normalizeFrameSettingValue(key, writeGiftFrameStyleTrigger(settings, ids, id, next));
  if (value === null) throw Object.assign(new Error('请检查触发金额或已配置的样式数量。'), { statusCode: 400 });
  context.settings.setMany({ [key]: value });
  return readGiftFrameStyleTrigger({ [key]: value }, id);
}

module.exports = { listGiftFrameTriggerStyleIds, migrateGiftFrameStyleTriggers, patchGiftFrameStyleTrigger };
