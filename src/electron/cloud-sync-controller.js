'use strict';

const { isDeepStrictEqual } = require('node:util');
const { createCancellableDelay } = require('../shared/cancellable-delay');
const { isRetryableAuthError } = require('./license/license-response-utils');
const { createCloudSettingsSyncController } = require('./cloud-settings-sync-controller');
const { createCloudSongSyncController } = require('./cloud-song-sync-controller');
const { createCloudBilibiliSyncController } = require('./cloud-bilibili-sync-controller');
const { createCloudPlannerSyncController } = require('./cloud-planner-sync-controller');
const { createGiftInteractionController, assertGiftInteractionResult } = require('./gift-interaction-controller');

const DEFAULT_INTERVAL_MS = 600_000;
const STREAM_RETRY_MIN_MS = 1_000;
const STREAM_RETRY_MAX_MS = 60_000;
const VALID_SCOPES = new Set(['settings', 'songs', 'bilibili']);

function createCloudSyncController(options = {}) {
  const licenseManager = options.licenseManager;
  const runtime = options.runtime;
  const bilibiliAuth = options.bilibiliAuth;
  if (!licenseManager || !runtime || !bilibiliAuth || typeof runtime.prepareCloudRoomAccount !== 'function') {
    throw new Error('Cloud sync controller dependencies are required.');
  }
  const suppliedTimers = options.timers || {};
  const now = options.now || Date.now;
  const timers = {
    setTimeout: suppliedTimers.setTimeout || setTimeout,
    clearTimeout: suppliedTimers.clearTimeout || clearTimeout,
  };
  const intervalMs = Math.max(5_000, Number(options.intervalMs) || DEFAULT_INTERVAL_MS);
  const revisions = { settings: null, songs: null, bilibili: null };
  let songUpdatedAt = null;
  const dirty = new Set();
  const dirtyGenerations = { settings: 0, songs: 0, bilibili: 0 };
  const uncertainWrites = { settings: new Map(), songs: new Map(), bilibili: new Map() };
  const planner = createCloudPlannerSyncController({ licenseManager, isCurrent, enqueue });
  const settingsSync = createCloudSettingsSyncController({
    runtime,
    licenseManager,
    isCurrent,
    shouldApply,
    writeScope,
    readCloudState,
    seedScope,
    queueMenuUpload: () => markDirty('settings'),
    getDirtyGeneration: () => dirtyGenerations.settings,
    getRevision: () => revisions.settings,
    recordRevision: (revision) => { revisions.settings = revision; },
    confirmState: (values) => giftInteraction.confirmState(values),
  });
  const songSync = createCloudSongSyncController({
    runtime,
    licenseManager,
    isCurrent,
    shouldApply,
    writeScope,
    seedScope,
  });
  const bilibiliSync = createCloudBilibiliSyncController({
    runtime,
    licenseManager,
    bilibiliAuth,
    isCurrent,
    shouldApply,
    writeScope,
    recordRevision: (revision) => { revisions.bilibili = revision; },
  });
  let timer = null;
  let disposed = false;
  let active = false;
  let lifecycleGeneration = 0;
  let accountKey = null;
  let requestController = null;
  let operation = Promise.resolve();
  let pendingSync = null;
  let streamAbortController = null;
  let streamOpen = false;
  let readBeforeStreamOpen = false;
  let reconciled = false;
  const streamReconnect = createCancellableDelay(timers);
  let streamRetryMs = STREAM_RETRY_MIN_MS;
  let streamRetryNotBefore = 0;
  let retryNotBefore = 0;
  let retryError = null;
  const giftInteraction = createGiftInteractionController({
    prepareWork() {
      if (!isAuthorized() || !prepareAccount() || !active) return null;
      return { generation: lifecycleGeneration, accountKey, signal: requestController?.signal };
    },
    enqueue,
    write: writeGiftInteraction,
    isCurrent,
    async refresh() {
      if (!isAuthorized()) {
        giftInteraction.fail({ code: 'LICENSE_NOT_AUTHORIZED' });
        return;
      }
      const pending = start();
      const work = { generation: lifecycleGeneration, accountKey, signal: requestController?.signal };
      try {
        await pending;
      } catch (error) {
        if (isCurrent(work)) giftInteraction.fail(error);
      }
    },
  });

  async function writeGiftInteraction(work, intent) {
    const value = Object.hasOwn(intent, 'value') ? intent.value : intent.enabled;
    try {
      if (!isCurrent(work)) throw Object.assign(new Error(), { code: 'CLOUD_SETTINGS_CHANGED' });
      if (retryNotBefore > now()) throw retryError;
      // Omit the untouched flag: the server preserves its current value.
      const patch = { [intent.key]: value };
      let result = await flushSettings(work, patch);
      if (isCurrent(work) && result && !isDeepStrictEqual(result.values[intent.key], value)) {
        // Readback settled an earlier settings mutation. Send the explicit change with its confirmed IDs.
        result = await flushSettings(work, patch);
      }
      return isCurrent(work) ? result.values : null;
    } catch (error) {
      if (isCurrent(work) && retryNotBefore <= now()) rememberRetry(error);
      throw error;
    }
  }

  const removeLocalListener = runtime.onCloudSyncRequested?.((scope) => {
    markDirty(scope);
  });
  const removeLicenseListener = licenseManager.onStateChanged?.((snapshot) => {
    if (snapshot?.state === licenseManager.LicenseState.AUTHORIZED) {
      start().catch((error) => {
        void error;
      });
    } else {
      stop();
    }
  });

  function isAuthorized() {
    return !disposed && licenseManager.getState() === licenseManager.LicenseState.AUTHORIZED;
  }

  function isCurrent(work) {
    return (
      active &&
      isAuthorized() &&
      work.accountKey === accountKey &&
      accountKey === getAccountKey() &&
      work.generation === lifecycleGeneration &&
      !work.signal?.aborted
    );
  }

  function getAccountKey() {
    const identity = licenseManager.getCloudSyncIdentity?.();
    const accountName = String(identity?.accountName || '')
      .trim()
      .toLowerCase();
    const streamerId = identity?.streamerId;
    if (!accountName || !Number.isSafeInteger(streamerId) || streamerId <= 0) return null;
    try {
      return JSON.stringify([new URL(licenseManager.getRemoteBaseUrl()).origin, accountName, streamerId]);
    } catch {
      return null;
    }
  }

  function prepareAccount() {
    const nextAccountKey = getAccountKey();
    if (!nextAccountKey) {
      stop();
      return false;
    }
    if (accountKey === nextAccountKey) return true;
    if (accountKey !== null) stop();
    const roomChanged = runtime.prepareCloudRoomAccount(nextAccountKey);
    if (accountKey !== null) {
      dirty.clear();
      for (const scope of VALID_SCOPES) revisions[scope] = null;
      songUpdatedAt = null;
    } else if (roomChanged) {
      dirty.delete('settings');
    }
    const pendingSettings = settingsSync.getPending(nextAccountKey);
    if (pendingSettings) {
      runtime.applyCloudSettingsSnapshot(pendingSettings.values, nextAccountKey);
      markScopeDirty('settings');
    }
    if (songSync.restorePending(nextAccountKey)) markScopeDirty('songs');
    if (bilibiliSync.getPendingLogout(nextAccountKey)) markScopeDirty('bilibili');
    accountKey = nextAccountKey;
    retryNotBefore = 0;
    retryError = null;
    streamRetryNotBefore = 0;
    giftInteraction.reset();
    return true;
  }

  function clearTimer() {
    if (!timer) return;
    timers.clearTimeout(timer);
    timer = null;
  }

  function rememberRetry(error) {
    if (!(error?.retryAfterMs > 0)) return;
    retryNotBefore = Math.max(retryNotBefore, now() + error.retryAfterMs);
    retryError = error;
  }

  function clearStreamReconnectTimer() {
    streamReconnect.cancel();
  }

  function schedule() {
    clearTimer();
    if (!active || !isAuthorized()) return;
    const scheduled = timers.setTimeout(
      () => {
        if (timer !== scheduled) return;
        timer = null;
        syncNow().catch((error) => {
          void error;
        });
      },
      Math.min(2 ** 31 - 1, Math.max(intervalMs, retryNotBefore - now())),
    );
    timer = scheduled;
    timer.unref?.();
  }

  function enqueue(task) {
    const next = operation.then(task, task);
    operation = next.catch((error) => {
      void error;
    });
    return next;
  }

  function hasNewCloudRevision(event) {
    return Object.entries(event?.scopes || {}).some(([scope, revision]) => {
      if (!VALID_SCOPES.has(scope)) return false;
      const incoming = Number(revision);
      const current = revisions[scope];
      return Number.isSafeInteger(incoming) && incoming >= 0 && (current === null || incoming > current);
    });
  }

  function waitForStreamReconnect(delay) {
    streamReconnect.schedule(() => {
      streamRetryNotBefore = 0;
      startEventStream({ reconnect: true });
    }, delay);
  }

  function startEventStream({ reconnect = false } = {}) {
    if (
      streamAbortController ||
      streamReconnect.isPending() ||
      !active ||
      !isAuthorized() ||
      typeof licenseManager.watchCloudStateChangesInternal !== 'function'
    ) {
      return;
    }
    if (streamRetryNotBefore > now()) {
      waitForStreamReconnect(streamRetryNotBefore - now());
      return;
    }
    const controller = new AbortController();
    streamAbortController = controller;
    let retryAfterMs = 0;
    let openedAt = null;
    licenseManager
      .watchCloudStateChangesInternal({
        signal: controller.signal,
        onOpen() {
          if (streamAbortController !== controller || controller.signal.aborted) return;
          streamOpen = true;
          openedAt = now();
          if (reconnect || readBeforeStreamOpen) {
            readBeforeStreamOpen = false;
            syncNow().catch((error) => {
              void error;
            });
          }
        },
        onChange(event) {
          if (streamAbortController !== controller || controller.signal.aborted) return;
          if (event?.scopes?.planner !== undefined) planner.observe(event.scopes.planner);
          if (!hasNewCloudRevision(event)) return;
          if (pendingSync) {
            pendingSync.localOnly = false;
            mergePendingRevisions(pendingSync, event);
            return;
          }
          syncNow(event).catch((error) => {
            void error;
          });
        },
      })
      .catch((error) => {
        retryAfterMs = error?.retryAfterMs || 0;
      })
      .finally(() => {
        if (streamAbortController !== controller) return;
        streamOpen = false;
        streamAbortController = null;
        if (controller.signal.aborted || !active || !isAuthorized()) return;
        // A successful handshake followed by immediate EOF is still a failed stream.
        if (openedAt !== null && now() - openedAt >= STREAM_RETRY_MAX_MS) streamRetryMs = STREAM_RETRY_MIN_MS;
        const delay = Math.max(streamRetryMs, retryAfterMs);
        streamRetryNotBefore = now() + delay;
        streamRetryMs = Math.min(STREAM_RETRY_MAX_MS, streamRetryMs * 2);
        waitForStreamReconnect(delay);
      });
  }

  function stopEventStream() {
    streamOpen = false;
    readBeforeStreamOpen = false;
    clearStreamReconnectTimer();
    streamAbortController?.abort();
    streamAbortController = null;
    streamRetryMs = STREAM_RETRY_MIN_MS;
  }

  // A dropped reply can follow a committed write. Verify that owner's current
  // content before replaying. An SSE echo alone must never drive another write.
  async function writeScope(scope, work, mutationId, send, readBack, stillWanted, readbackData) {
    const alreadyAttempted = work.attempted?.has(scope);
    work.attempted?.add(scope);
    const uncertain = uncertainWrites[scope];
    const previous = uncertain.get(work.accountKey);
    function confirmedResult(result) {
      // Settings finish in flushSettings, after assigned draft IDs reach local storage.
      if (scope !== 'settings' && isCurrent(work)) uncertain.delete(work.accountKey);
      return result;
    }
    if (previous) {
      if (previous.mutationId === mutationId) {
        const generation = dirtyGenerations[scope];
        const confirmed = await readBack(previous.errorCode, previous.readbackData);
        if (!isCurrent(work) || generation !== dirtyGenerations[scope] || !stillWanted()) return false;
        if (confirmed) return confirmedResult(confirmed);
      }
      if (work.notificationOnly || alreadyAttempted) return false;
    }
    work.cloudState = null;
    const attempt = { mutationId, readbackData };
    uncertain.set(work.accountKey, attempt);
    try {
      return confirmedResult(await send());
    } catch (error) {
      attempt.errorCode = error?.code;
      if (isCurrent(work) && error?.code !== 'INVALID_RESPONSE' && !isRetryableAuthError(error)) {
        uncertain.delete(work.accountKey);
      }
      throw error;
    }
  }

  async function flushSettings(work, giftPatch) {
    const previous = uncertainWrites.settings.get(work.accountKey);
    if (previous) {
      // Resolve IDs from the prior write before taking the next mutation's wire snapshot.
      await settingsSync.recoverSupersededDraftIds(previous, work);
      if (!isCurrent(work)) return false;
    }
    const generation = dirtyGenerations.settings;
    const pending = settingsSync.getPending(work.accountKey);
    const values = settingsSync.uploadValues(pending, work.accountKey);
    const result = await settingsSync.upload(values, pending, generation, work, giftPatch);
    if (!isCurrent(work)) return false;
    if (giftPatch) assertGiftInteractionResult(result);
    if (!result) return false;
    if (!giftPatch) giftInteraction.confirmState(result.values);
    await settingsSync.acceptUpload(result, pending, generation, work, values);
    if (!isCurrent(work)) return false;
    uncertainWrites.settings.delete(work.accountKey);
    revisions.settings = result.revision;
    if (generation === dirtyGenerations.settings && !settingsSync.getPending(work.accountKey)) {
      dirty.delete('settings');
    }
    return result;
  }

  async function flushScope(scope, work) {
    if (!dirty.has(scope) || !isCurrent(work)) return false;
    if (scope === 'settings') return flushSettings(work);
    const dirtyGeneration = dirtyGenerations[scope];
    const result = scope === 'songs' ? await songSync.upload(work) : await bilibiliSync.upload(work);
    if (!result || !isCurrent(work)) return false;
    if (Number.isSafeInteger(result.revision) && result.revision >= 0) {
      if (scope === 'songs') recordSongSnapshot(result);
      else revisions[scope] = result.revision;
    }
    if (dirtyGenerations[scope] === dirtyGeneration
      && (scope !== 'songs' || !songSync.hasPending(work.accountKey))
      && (scope !== 'bilibili' || !bilibiliSync.getPendingLogout(work.accountKey)))
      dirty.delete(scope);
    return result;
  }

  async function flushDirty(work, verifyUncertain = false) {
    let conflict = null;
    let acknowledged = true;
    for (const scope of VALID_SCOPES) {
      if (!isCurrent(work)) return;
      if (!dirty.has(scope)) continue;
      if (uncertainWrites[scope].has(work.accountKey) !== verifyUncertain) {
        acknowledged = false;
        continue;
      }
      try {
        const result = await flushScope(scope, work);
        if (!Number.isSafeInteger(result?.revision) || result.revision < 0 || (scope === 'settings' && !result.values))
          acknowledged = false;
      } catch (error) {
        acknowledged = false;
        // Menu-only notifications cannot protect a previous account's settings from restoration.
        if (scope === 'settings' && error?.code === 'CLOUD_SETTINGS_NOT_READY' && isCurrent(work)) dirty.delete(scope);
        // Other failed uploads remain dirty for the next scheduled or explicit retry.
        if (error?.retryAfterMs > 0) throw error;
        if (error?.code === 'INVALID_GIFT_BLIND_BOX_CONFIG') conflict = error;
        void error;
      }
    }
    if (conflict) throw conflict;
    return acknowledged;
  }

  async function seedScope(scope, work) {
    if (!isCurrent(work) || work.attempted.has(scope)) return;
    markScopeDirty(scope);
    try {
      await flushScope(scope, work);
    } catch (error) {
      // The dirty scope remains protected from cloud pulls until retry succeeds.
      if (error?.retryAfterMs > 0 || error?.code === 'INVALID_GIFT_BLIND_BOX_CONFIG') throw error;
      void error;
    }
  }

  function recordSongSnapshot({ revision, updatedAt }) {
    revisions.songs = revision;
    songUpdatedAt = typeof updatedAt === 'string' ? updatedAt : null;
  }

  function shouldApply(scope, cloudRevision, work, updatedAt) {
    if (!isCurrent(work) || dirty.has(scope)) return false;
    if (scope === 'settings' && settingsSync.getPending(work.accountKey)) return false;
    if (scope === 'songs' && songSync.hasPending(work.accountKey)) return false;
    if (scope === 'bilibili' && bilibiliSync.getPendingLogout(work.accountKey)) return false;
    const current = revisions[scope];
    // Settings also carry a read-only mapping summary which can be refreshed at the same revision.
    if (scope === 'settings') return current === null || cloudRevision >= current;
    if (scope === 'songs') {
      // A restored library can have an older revision or a different timestamp, including null for legacy databases.
      const hasUpdatedAt = updatedAt === null || typeof updatedAt === 'string';
      return cloudRevision !== current || (hasUpdatedAt && updatedAt !== songUpdatedAt);
    }
    return current === null || Number(cloudRevision) > current;
  }

  function markScopeDirty(scope) {
    dirtyGenerations[scope] += 1;
    dirty.add(scope);
  }

  async function readCloudState(work) {
    if (!streamOpen) readBeforeStreamOpen = true;
    const state = await licenseManager.getCloudState({ signal: work.signal });
    if (!isCurrent(work)) return null;
    for (const scope of VALID_SCOPES) {
      const snapshot = state?.[scope];
      if (
        !snapshot ||
        Array.isArray(snapshot) ||
        typeof snapshot.initialized !== 'boolean' ||
        !Number.isSafeInteger(snapshot.revision) ||
        snapshot.revision < 0 ||
        (scope === 'settings' &&
          snapshot.initialized &&
          (!snapshot.values || typeof snapshot.values !== 'object' || Array.isArray(snapshot.values)))
      ) {
        throw Object.assign(new Error('Invalid cloud state snapshot.'), { code: 'INVALID_RESPONSE' });
      }
    }
    return state;
  }

  async function runSync(work, localOnly) {
    if (!isCurrent(work)) return false;
    let recheckPlanner = !localOnly && !work.notificationOnly;
    if (retryNotBefore > now()) {
      if (recheckPlanner) planner.observe(null, true);
      if (!timer) schedule();
      return false;
    }
    // An upload may skip its own read, but must never postpone the periodic recovery read.
    const uploadOnly = localOnly && streamOpen && reconciled && timer !== null;
    if (!uploadOnly && !work.notificationOnly) clearTimer();
    try {
      if (settingsSync.getPending(work.accountKey) && !dirty.has('settings')) markScopeDirty('settings');
      if (songSync.hasPending(work.accountKey) && !dirty.has('songs')) markScopeDirty('songs');
      if (bilibiliSync.getPendingLogout(work.accountKey) && !dirty.has('bilibili')) markScopeDirty('bilibili');
      const acknowledged = await flushDirty(work);
      if (!isCurrent(work)) return false;
      if (uploadOnly && streamOpen && acknowledged && !dirty.size) return true;
      let state = await readCloudState(work);
      if (!isCurrent(work)) return false;
      if (dirty.size) {
        work.cloudState = state;
        await flushDirty(work, true);
        if (!isCurrent(work)) return false;
        // A replay after readback may have advanced the summary we just read.
        if (!work.cloudState) state = await readCloudState(work);
        if (!isCurrent(work)) return false;
      }
      planner.observe(state?.planner?.revision, recheckPlanner);
      recheckPlanner = false;
      await settingsSync.reconcile(state?.settings, work);
      let songError;
      try {
        const songSnapshot = await songSync.reconcile(state.songs, work);
        if (songSnapshot && isCurrent(work)) recordSongSnapshot(songSnapshot);
      } catch (error) {
        if (!isCurrent(work) || error?.retryAfterMs > 0) throw error;
        // Report the song failure after the independent Bilibili scope has had its turn.
        songError = error;
      }
      await bilibiliSync.reconcile(state.bilibili, work);
      if (songError) throw songError;
      if (!isCurrent(work)) return false;
      reconciled = true;
      return true;
    } catch (error) {
      if (isCurrent(work)) {
        reconciled = false;
        rememberRetry(error);
      }
      if (isCurrent(work)) giftInteraction.fail(error);
      throw error;
    } finally {
      if (recheckPlanner && isCurrent(work)) planner.observe(null, true);
      if (isCurrent(work) && (!timer || retryNotBefore > now())) schedule();
    }
  }

  function mergePendingRevisions(pending, event) {
    for (const [scope, revision] of Object.entries(event?.scopes || {})) {
      if (!VALID_SCOPES.has(scope) || !Number.isSafeInteger(Number(revision)) || Number(revision) < 0) continue;
      pending.scopes[scope] = Math.max(pending.scopes[scope] ?? 0, Number(revision));
    }
  }

  function syncNow(event, localOnly = false) {
    if (pendingSync) {
      if (!localOnly) pendingSync.localOnly = false;
      if (!event) pendingSync.force = true;
      else mergePendingRevisions(pendingSync, event);
      return pendingSync.promise;
    }
    const work = {
      generation: lifecycleGeneration,
      accountKey,
      signal: requestController?.signal,
    };
    const pending = { force: !event, scopes: {}, localOnly };
    mergePendingRevisions(pending, event);
    pendingSync = pending;
    pending.promise = enqueue(() => {
      if (pendingSync === pending) pendingSync = null;
      // An earlier upload/read may already have consumed this SSE revision.
      if (!pending.force && !hasNewCloudRevision(pending)) return false;
      work.notificationOnly = !pending.force;
      work.attempted = new Set();
      return runSync(work, pending.localOnly);
    });
    return pending.promise;
  }

  function activate() {
    if (!active) {
      requestController = new AbortController();
      active = true;
      planner.start({ generation: lifecycleGeneration, accountKey, signal: requestController.signal });
    }
    startEventStream();
  }

  async function start() {
    if (!isAuthorized() || !prepareAccount()) return false;
    activate();
    return syncNow();
  }

  function stop() {
    reconciled = false;
    active = false;
    lifecycleGeneration += 1;
    pendingSync = null;
    settingsSync.reset();
    requestController?.abort();
    requestController = null;
    clearTimer();
    stopEventStream();
    planner.stop();
    runtime.setBlindBoxMappingState?.(null);
    runtime.applyCloudFixedReplySettingsSnapshot?.(null);
    giftInteraction.stop();
  }

  function markDirty(scope) {
    if (disposed || !VALID_SCOPES.has(scope)) return;
    if (scope !== 'songs' && !isAuthorized() && (!accountKey || accountKey !== getAccountKey())) return;
    if (isAuthorized() && !prepareAccount()) return;
    markScopeDirty(scope);
    if (isAuthorized()) {
      const sync = active ? syncNow(null, true) : start();
      sync.catch((error) => {
        void error;
      });
    }
  }

  function whenIdle() {
    return operation;
  }

  function prepareBilibiliWork() {
    if (!isAuthorized() || !prepareAccount()) throw Object.assign(new Error(), { code: 'LICENSE_NOT_AUTHORIZED' });
    activate();
    return { generation: lifecycleGeneration, accountKey, signal: requestController.signal };
  }

  async function loginBilibili() {
    const work = prepareBilibiliWork();
    const pending = bilibiliSync.getPendingLogout(work.accountKey);
    try {
      const result = await bilibiliAuth.login({ signal: work.signal });
      if (!isCurrent(work)) return { cancelled: true, snapshot: null, state: { loggedIn: false } };
      if (result?.state?.loggedIn) {
        if (pending) runtime.acknowledgePendingCloudBilibiliLogout(work.accountKey, pending.mutationId);
        markScopeDirty('bilibili');
      }
      return result;
    } finally {
      // A new owner's first pull may have yielded to this operation's cleanup.
      if (isAuthorized()) start().catch((error) => { void error; });
    }
  }

  async function logoutBilibili() {
    const work = prepareBilibiliWork();
    // Commit intent before clearing the only local Cookie/snapshot copy.
    const pending = runtime.capturePendingCloudBilibiliLogout(work.accountKey);
    markScopeDirty('bilibili');
    try {
      return await bilibiliSync.clearLocalLogout(work, pending);
    } finally {
      if (isAuthorized()) start().catch((error) => { void error; });
    }
  }

  function prepareSongWork() {
    if (!isAuthorized()) throw Object.assign(new Error(), { code: 'LICENSE_NOT_AUTHORIZED' });
    if (!prepareAccount()) throw Object.assign(new Error(), { code: 'CLOUD_SONGS_CHANGED' });
    activate();
    return { generation: lifecycleGeneration, accountKey, signal: requestController.signal };
  }

  function getLocalSongCount() {
    if (!isAuthorized()) throw Object.assign(new Error(), { code: 'LICENSE_NOT_AUTHORIZED' });
    if (!prepareAccount()) throw Object.assign(new Error(), { code: 'CLOUD_SONGS_CHANGED' });
    return { count: runtime.getCloudSongCount(accountKey), generation: lifecycleGeneration };
  }

  async function syncSongs(songs, expectedGeneration) {
    const work = prepareSongWork();
    if (expectedGeneration !== undefined && expectedGeneration !== work.generation) {
      throw Object.assign(new Error(), { code: 'CLOUD_SONGS_CHANGED' });
    }
    const currentLibrary = songs === undefined;
    // Protect the local library from an already-running cloud pull immediately.
    if (currentLibrary) {
      runtime.assertCloudSongAccount(work.accountKey);
      markScopeDirty('songs');
    }
    return enqueue(async () => {
      if (!isCurrent(work)) throw Object.assign(new Error(), { code: 'CLOUD_SONGS_CHANGED' });
      if (retryNotBefore > now()) throw retryError;
      try {
        // Earlier queued work may have flushed this scope. Read a fresh snapshot
        // here, after confirmation and after that work has finished.
        if (currentLibrary) markScopeDirty('songs');
        const result = currentLibrary
          ? await flushScope('songs', work)
          : await licenseManager.syncSongs(songs, { signal: work.signal });
        if (!result || !isCurrent(work)) throw Object.assign(new Error(), { code: 'CLOUD_SONGS_CHANGED' });
        return result;
      } catch (error) {
        if (isCurrent(work)) rememberRetry(error);
        throw error;
      } finally {
        if (isCurrent(work)) schedule();
      }
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stop();
    removeLocalListener?.();
    removeLicenseListener?.();
    giftInteraction.dispose();
  }

  return {
    dispose,
    planner: planner.api,
    getGiftInteractionState: giftInteraction.getState,
    onGiftInteractionStateChanged: giftInteraction.subscribe,
    refreshGiftInteractionState: giftInteraction.refresh,
    setGiftInteraction: giftInteraction.set,
    setGiftThanksTemplates: giftInteraction.setTemplates,
    setGiftThanksReplies: giftInteraction.setReplies,
    markDirty,
    loginBilibili,
    logoutBilibili,
    start,
    stop,
    syncNow,
    getLocalSongCount,
    syncCurrentSongs: (generation) => syncSongs(undefined, generation),
    syncSongs,
    whenIdle,
  };
}

module.exports = { createCloudSyncController };
