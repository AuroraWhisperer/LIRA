'use strict';

const { isDeepStrictEqual } = require('node:util');
const { normalizeGiftBlindBoxCustomConfigV2 } = require('../bilibili/gift/blind-box-config');

function matchesSubmittedSetting(key, submitted, stored) {
  if (key === 'giftBlindBoxCustomConfigV2') {
    if (!Array.isArray(submitted) || !Array.isArray(stored) || submitted.length !== stored.length) return false;
    // Drafts are legal in requests. A stored V2 box has a unique server-assigned identity.
    try {
      if (!normalizeGiftBlindBoxCustomConfigV2(stored).every(box => box.customId)) return false;
    } catch { return false; }
    return submitted.every((box, index) =>
      isDeepStrictEqual(box.customId ? box : { ...box, customId: stored[index].customId }, stored[index]));
  }
  if (isDeepStrictEqual(submitted, stored)) return true;
  if (!Array.isArray(submitted) || !Array.isArray(stored)) return false;
  if (key === 'menuCommands') {
    return isDeepStrictEqual([...new Set(submitted.map(command => command.trim()))], stored);
  }
  if (key === 'giftBlindBoxConfig') {
    // All strings in the legacy box DTO are names. The server stores them in NFC.
    return isDeepStrictEqual(JSON.parse(JSON.stringify(submitted).normalize('NFC')), stored);
  }
  return false;
}

function seedSettings({ menuCommands, ...settings }) { return settings; }

function sharedDrafts(submitted, pending) {
  const current = new Map(pending?.values.giftBlindBoxCustomConfigV2?.map(box => [box.name, box]));
  return submitted?.giftBlindBoxCustomConfigV2?.filter(box => !box.customId && isDeepStrictEqual(box, current.get(box.name))) || [];
}

function matchesSubmittedValues(submitted, stored, allowMissingMenu = false) {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false;
  return Object.entries(submitted).every(([key, value]) => {
    if (!Object.hasOwn(stored, key)) return allowMissingMenu && key === 'menuCommands';
    return matchesSubmittedSetting(key, value, stored[key]);
  });
}

function createCloudSettingsSyncController({
  runtime,
  licenseManager,
  isCurrent,
  shouldApply,
  writeScope,
  readCloudState,
  seedScope,
  queueMenuUpload,
  getDirtyGeneration,
  getRevision,
  recordRevision,
  confirmState,
}) {
  let lastMenuUploadSignature = null;

  function getPending(accountKey) {
    return runtime.getPendingCloudSettings?.(accountKey) || null;
  }

  function uploadValues(pending, accountKey) {
    const current = runtime.getCloudSettingsSnapshot(accountKey);
    if (!pending) return current;
    return {
      ...pending.values,
      ...(current.menuCommands === undefined ? {} : { menuCommands: current.menuCommands }),
    };
  }

  function mergeSupersededDraftIds(submitted, settings, previousMutation, work) {
    if (!isCurrent(work)) return;
    const pending = getPending(work.accountKey);
    if (!pending || pending.mutationId === previousMutation) return;
    const drafts = new Map(sharedDrafts(submitted, pending).map(box => [box.name, box]));
    const assigned = settings.values.giftBlindBoxCustomConfigV2?.filter(({ customId, ...row }) =>
      customId && isDeepStrictEqual(row, drafts.get(row.name)));
    if (assigned?.length) {
      return runtime.applyCloudSettingsSnapshot({ giftBlindBoxCustomConfigV2: assigned }, work.accountKey, undefined,
        { pendingMutationId: pending.mutationId });
    }
  }

  async function recoverSupersededDraftIds(previous, work) {
    const submitted = previous.readbackData?.submitted;
    const pending = getPending(work.accountKey);
    if (pending?.mutationId === previous.mutationId || !sharedDrafts(submitted, pending).length) return;
    const settings = (work.cloudState || await readCloudState(work))?.settings;
    if (settings?.initialized && matchesSubmittedValues(submitted, settings.values, previous.mutationId === undefined)) {
      await mergeSupersededDraftIds(submitted, settings, previous.mutationId, work);
    }
  }

  async function acceptUpload(result, pending, generation, work, localValues) {
    runtime.applyCloudFixedReplySettingsSnapshot?.(result?.values, result?.revision);
    if (!isCurrent(work)) return;
    if (getPending(work.accountKey)?.mutationId !== pending?.mutationId) {
      return mergeSupersededDraftIds(localValues, result, pending?.mutationId, work);
    }
    if (!pending && generation !== getDirtyGeneration()
      && !isDeepStrictEqual(seedSettings(localValues), seedSettings(runtime.getCloudSettingsSnapshot(work.accountKey)))) return;
    await runtime.applyCloudSettingsSnapshot(result.values, work.accountKey, result.blindBoxMapping ?? null);
    if (!isCurrent(work)) return;
    if (pending && runtime.acknowledgePendingCloudSettings(work.accountKey, pending.mutationId) === false) return;
    if (generation === getDirtyGeneration() && Array.isArray(result.values.menuCommands)) {
      const menu = runtime.getCloudSettingsSnapshot(work.accountKey).menuCommands;
      if (Array.isArray(menu) && !matchesSubmittedSetting('menuCommands', menu, result.values.menuCommands)) queueMenuUpload();
    }
  }

  async function upload(localValues, pending, generation, work, giftPatch) {
    const values = giftPatch ? { ...localValues, ...giftPatch } : localValues;
    const requestOptions = { signal: work.signal };
    const stillWanted = () => generation === getDirtyGeneration()
      && pending?.mutationId === getPending(work.accountKey)?.mutationId;
    function put(submitted) {
      // Keep the exact wire values, including the menu in effect before a lost reply.
      const requested = !pending && submitted !== localValues ? localValues : undefined;
      const attempt = structuredClone({ submitted, requested });
      return writeScope('settings', work, pending?.mutationId, async () => {
        if (Array.isArray(submitted.menuCommands)) lastMenuUploadSignature = JSON.stringify(submitted.menuCommands);
        const result = await licenseManager.updateCloudSettings(submitted, requestOptions);
        if (!Number.isSafeInteger(result?.revision) || result.revision < 0
          || !matchesSubmittedValues(submitted, result.values)) {
          throw Object.assign(new Error('Invalid cloud settings acknowledgement.'), { code: 'INVALID_RESPONSE' });
        }
        return result;
      }, async (_errorCode, previous) => {
        const settings = (work.cloudState || await readCloudState(work))?.settings;
        // Read back the menu and IDs that went over the wire, even if the live menu has changed.
        const sameAttempt = previous && (pending ||
          isDeepStrictEqual(seedSettings(localValues), seedSettings(previous.requested ?? previous.submitted)));
        const expected = sameAttempt ? previous.submitted : submitted;
        // Older servers omit the menu projection. A read can settle a seed this way, never a pending edit.
        return settings?.initialized && matchesSubmittedValues(expected, settings.values, !pending) ? settings : null;
      }, stillWanted, attempt);
    }
    try {
      return await put(values);
    } catch (error) {
      if (error?.code !== 'INVALID_GIFT_BLIND_BOX_CONFIG' || !isCurrent(work)) throw error;
      const state = await licenseManager.getCloudState(requestOptions);
      if (!isCurrent(work) || !stillWanted()) throw error;
      const remote = state?.settings?.values?.giftBlindBoxCustomConfigV2;
      const local = values.giftBlindBoxCustomConfigV2;
      if (!state?.settings?.initialized || !Array.isArray(remote) || !Array.isArray(local)) throw error;
      const activeIds = new Set(remote.map(box => box.customId));
      // Retired server identities cannot be recreated. Keep current edits and new drafts.
      const repaired = local.filter(box => !box.customId || activeIds.has(box.customId));
      if (repaired.length === local.length) throw error;
      return put({ ...values, giftBlindBoxCustomConfigV2: repaired });
    }
  }

  async function reconcile(state, work) {
    if (!isCurrent(work)) return;
    runtime.applyCloudFixedReplySettingsSnapshot?.(state?.values, state?.revision);
    if (state?.initialized) confirmState(state.values);
    if (!state?.initialized) {
      runtime.acceptCloudSettingsAccount?.(work.accountKey);
      await seedScope('settings', work);
      return;
    }
    if (!shouldApply('settings', state.revision, work)) return;
    if (state.revision === getRevision()) {
      runtime.setBlindBoxMappingState?.(state.blindBoxMapping || null);
      return;
    }
    const values = state.values || {};
    const isMissingBlindBoxConfig = !Object.prototype.hasOwnProperty.call(values, 'giftBlindBoxConfig');
    await runtime.applyCloudSettingsSnapshot(values, work.accountKey, state.blindBoxMapping ?? null);
    if (!shouldApply('settings', state.revision, work)) return;
    recordRevision(Number(state.revision) || 0);
    const menuCommands = runtime.getCloudSettingsSnapshot().menuCommands;
    const menuSignature = Array.isArray(menuCommands) ? JSON.stringify(menuCommands) : null;
    const menuChanged = menuSignature !== null && menuSignature !== JSON.stringify(values.menuCommands)
      && menuSignature !== lastMenuUploadSignature;
    if (isMissingBlindBoxConfig || menuChanged) await seedScope('settings', work);
  }

  return {
    getPending,
    uploadValues,
    acceptUpload,
    recoverSupersededDraftIds,
    upload,
    reconcile,
    reset() { lastMenuUploadSignature = null; },
  };
}

module.exports = { createCloudSettingsSyncController };
