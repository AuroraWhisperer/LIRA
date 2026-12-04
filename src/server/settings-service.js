'use strict';

const { normalizeSettingsPatch } = require('./settings-contract');
const { needsClockStyleOptionsUpdate, mergeClockStyleOptions } = require('./clock-contract');
const { commitOpeningMediaSelection } = require('./opening-service');

// The API context is rebuilt per request. Its setter belongs to the live settings store.
const updateWritersByStore = new WeakMap();
const unpublishedSettingsByStore = new WeakMap();
const MAX_RECENT_UPDATE_WRITERS = 32;

function pendingPublication(setMany, authorize) {
  const pending = unpublishedSettingsByStore.get(setMany);
  if (!pending) return;
  try {
    if (pending.authorize !== authorize) pending.authorize();
    return pending.reason;
  } catch (error) {
    if (error?.code !== 'REQUEST_AUTHORIZATION_CHANGED') throw error;
  }
}

function updateWriteOrder(settings, values, edit) {
  if (!edit || !Object.hasOwn(values, 'enableAutoUpdate') || Object.keys(values).length !== 1) return;
  const match = /^([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\/([1-9]\d{0,14})$/.exec(edit);
  if (!match) return;
  let writers = updateWritersByStore.get(settings.setMany);
  if (!writers) {
    writers = new Map();
    updateWritersByStore.set(settings.setMany, writers);
  }
  return { writers, writer: match[1], revision: Number(match[2]) };
}

async function applySettingsPatch({ settings, weSing, bilibili, broadcastSnapshot, cloudSync, authorize = () => {}, updateEdit }, patch, base) {
  const result = normalizeSettingsPatch(patch, settings.defaults);
  if (result.error) return result;
  if (base !== undefined && (!base || typeof base !== 'object' || Array.isArray(base)
    || Object.keys(result.values).some(key => !Object.hasOwn(base, key))
    || Object.keys(base).some(key => !Object.hasOwn(result.values, key)
      || (base[key] !== null && typeof base[key] !== 'string')))) {
    return { error: '设置原值格式无效。' };
  }

  const weSingSettings = {};
  if (Object.hasOwn(result.values, 'weSingCachePath')) weSingSettings.cachePath = result.values.weSingCachePath;
  if (Object.hasOwn(result.values, 'weSingLyricOffsetMs')) {
    weSingSettings.lyricOffsetMs = result.values.weSingLyricOffsetMs;
  }
  let preparedWeSing;
  if (Object.keys(weSingSettings).length > 0) {
    try {
      preparedWeSing = await weSing.prepareConfiguration(weSingSettings);
    } catch (error) {
      return { error: error.message || String(error) };
    }
  }

  authorize();
  // Compare after asynchronous preparation, immediately before the synchronous commit.
  if (base !== undefined) {
    const current = settings.get();
    const stale = Object.entries(result.values).some(([key, value]) => {
      const saved = current[key] ?? settings.defaults[key];
      return saved !== base[key] && saved !== value;
    });
    if (stale) return { statusCode: 409, code: 'SETTINGS_CONFLICT',
      error: '同一参数已在其他入口保存，请选择保存本机修改或放弃修改。' };
  }
  const values = needsClockStyleOptionsUpdate(result.values)
    ? mergeClockStyleOptions(settings.get(), result.values) : result.values;
  const avatarOnly = Object.hasOwn(values, 'accountAvatar') && Object.keys(values).length === 1;
  const order = updateWriteOrder(settings, values, updateEdit);
  const superseded = order && order.writers.get(order.writer) >= order.revision;
  if (superseded && !unpublishedSettingsByStore.has(settings.setMany)) return { changedKeys: [] };
  let cloudChanged = false;
  const changedKeys = superseded ? [] : settings.setMany(values, { onCloudChange() { cloudChanged = true; } });
  if (!superseded) commitOpeningMediaSelection(settings, values);
  if (order && !superseded) {
    order.writers.delete(order.writer);
    order.writers.set(order.writer, order.revision);
    // Only overlapping requests from recent admin documents can still arrive.
    if (order.writers.size > MAX_RECENT_UPDATE_WRITERS) order.writers.delete(order.writers.keys().next().value);
  }
  // Record the commit before an asynchronous capture apply lets a second save confirm it.
  if (changedKeys.length) {
    // An avatar save can confirm a wider commit that still belongs to this authorization.
    const reason = avatarOnly
      ? pendingPublication(settings.setMany, authorize) ?? 'settings:account-avatar'
      : 'settings';
    unpublishedSettingsByStore.set(settings.setMany, { authorize, reason });
  }
  try {
    if (preparedWeSing) await preparedWeSing.apply();
  } finally {
    authorize();
    // Capture can change runtime state after another save already published the database commit.
    if (preparedWeSing) unpublishedSettingsByStore.set(settings.setMany, { authorize, reason: 'settings' });
  }
  const reason = pendingPublication(settings.setMany, authorize);
  if (!avatarOnly || reason === 'settings') bilibili.configure(false, { onlyIfNeeded: reason !== 'settings' });
  if (reason) broadcastSnapshot(reason);
  unpublishedSettingsByStore.delete(settings.setMany);
  if (cloudChanged) cloudSync?.request?.('settings');
  return { changedKeys };
}

module.exports = { applySettingsPatch };
