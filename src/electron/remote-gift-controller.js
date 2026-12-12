'use strict';

const { createCancellableDelay } = require('../shared/cancellable-delay');
const { canonicalizeProcessedGiftEvent } = require('../shared/processed-gift-contract');
const { bootstrapGiftHistory } = require('./remote-gift-history');
const { syncRetainedGifts } = require('./remote-gift-retention');

const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 60_000;
const RECONCILE_INTERVAL_MS = 10_000;
const {
  normalizeResolvedSource,
  hasHistoryCapability,
  requiresProjectionReplacement,
  validateEpochAwareCursorPage,
  giftSyncStalledError,
  requiresProjectionRebuild,
  createRemoteGiftSourceKey,
} = require('./remote-gift-recovery-rules');
const GiftSyncState = Object.freeze({
  SOURCE_SWITCHING: 'SOURCE_SWITCHING',
  BOOTSTRAPPING: 'BOOTSTRAPPING',
  CATCHING_UP: 'CATCHING_UP',
  LIVE: 'LIVE',
  OFFLINE: 'OFFLINE',
  LEGACY_PARTIAL: 'LEGACY_PARTIAL',
  ERROR: 'ERROR',
});

function createRemoteGiftController(options = {}) {
  const licenseManager = options.licenseManager;
  const runtime = options.runtime;
  if (
    !licenseManager ||
    !runtime?.resolveGiftSource ||
    !runtime?.getGiftSyncState ||
    !runtime?.commitGiftHistoryPage ||
    !runtime?.restartGiftHistoryBootstrap ||
    !runtime?.commitGiftCatchUpPage ||
    !runtime?.commitLegacyGiftPage ||
    !runtime?.resetGiftProjectionForRebuild
  ) {
    throw new Error('Remote gift controller dependencies are required.');
  }
  const suppliedTimers = options.timers || {};
  const timers = {
    setTimeout: suppliedTimers.setTimeout || setTimeout,
    clearTimeout: suppliedTimers.clearTimeout || clearTimeout,
  };
  const now = typeof options.now === 'function' ? options.now : nowIso;

  let active = false;
  let disposed = false;
  let controllerGeneration = 0;
  let authorizationEpoch = 0;
  let currentSource = null;
  let currentState = null;
  let syncState = GiftSyncState.OFFLINE;
  let expectedSyncEpoch = null;
  let latestCursor = null;
  let dirty = false;
  let epochValidated = false;
  let legacyMode = false;
  let retentionMode = false;
  let supportsBlindBoxViewers = false;
  let retentionRefreshedAt = 0;
  let lastMaintenanceDay = '';
  let initializing = false;
  let projectionNeedsRebuild = false;
  let operation = Promise.resolve();
  let reconcileTask = null;
  let reconcileGeneration = null;
  let generationController = null;
  let streamController = null;
  const reconnect = createCancellableDelay(timers);
  let pendingRecovery = null;
  let reconnectDelayMs = RECONNECT_MIN_MS;
  let streamRetryMs = RECONNECT_MIN_MS;
  let retryNotBefore = 0;
  let retrySourceKey = null;
  let reconcileTimer = null;
  let notificationSource = null;

  function isAuthorized() {
    return !disposed && licenseManager.getState() === licenseManager.LicenseState.AUTHORIZED;
  }

  function getAuthorizationEpoch() {
    const value = Number(licenseManager.getAuthorizationEpoch?.());
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  function authorizedSourceKey() {
    return createRemoteGiftSourceKey(licenseManager.getRemoteBaseUrl?.(), licenseManager.getCloudSyncIdentity?.());
  }

  function enqueue(task) {
    const next = operation.then(task, task);
    operation = next.catch(() => {});
    return next;
  }

  function start() {
    if (disposed) return Promise.resolve(false);
    beginGeneration();
    return queueInitialization(controllerGeneration);
  }

  function queueInitialization(generation) {
    return enqueue(() => initializeGeneration(generation));
  }

  function resume() {
    return start();
  }

  function beginGeneration() {
    active = true;
    controllerGeneration += 1;
    reconcileTask = null;
    reconcileGeneration = null;
    abortRemoteWork();
    generationController = new AbortController();
    authorizationEpoch = getAuthorizationEpoch();
    currentSource = null;
    currentState = null;
    expectedSyncEpoch = null;
    latestCursor = null;
    dirty = true;
    epochValidated = false;
    legacyMode = false;
    retentionMode = false;
    retentionRefreshedAt = 0;
    lastMaintenanceDay = '';
    projectionNeedsRebuild = false;
    setSyncState(GiftSyncState.SOURCE_SWITCHING);
  }

  async function initializeGeneration(generation) {
    initializing = true;
    try {
      if (!isGenerationActive(generation) || !isAuthorized()) return false;
      const sourceKey = authorizedSourceKey();
      const sourceFence = captureFence();
      const source = await runtime.resolveGiftSource(sourceKey);
      if (!ensureFenceCurrent(sourceFence)) return false;
      currentSource = normalizeResolvedSource(source, sourceKey);
      currentState = runtime.getGiftSyncState(currentSource.id);
      publishContext();
      if (waitForReconnectDeadline(generation, queueInitialization)) return false;

      const discoveryFence = captureFence();
      const discovery = await licenseManager.getGiftEventsInternal({
        limit: 200,
        signal: generationController.signal,
      });
      if (!ensureFenceCurrent(discoveryFence)) return false;

      if (!hasHistoryCapability(discovery)) {
        legacyMode = true;
        expectedSyncEpoch = null;
        latestCursor = Number(discovery.nextCursor);
        if (currentState.finalCursor !== null) {
          startEventStream(generation);
          return await catchUpLegacy();
        }
        currentState = runtime.commitLegacyGiftPage({
          sourceId: currentSource.id,
          projectionGeneration: currentState.projectionGeneration,
          events: discovery.events,
          nextCursor: discovery.nextCursor,
        });
        if (!ensureFenceCurrent(discoveryFence)) return false;
        dirty = false;
        startEventStream(generation);
        setSyncState(GiftSyncState.LEGACY_PARTIAL);
        return true;
      }

      return await initializeCurrent(discovery, generation);
    } catch (error) {
      return await handleGenerationError(error, generation);
    } finally {
      initializing = false;
    }
  }

  async function initializeCurrent(discovery, generation) {
    abortEventStream();
    legacyMode = false;
    epochValidated = false;
    projectionNeedsRebuild = false;
    expectedSyncEpoch = discovery.syncEpoch;
    latestCursor = discovery.latestCursor;
    supportsBlindBoxViewers = Array.isArray(discovery.blindBoxViewers);
    retentionMode = discovery.giftRetentionVersion === 1;
    if (retentionMode) {
      if (currentState.bootstrapComplete && !requiresProjectionReplacement(currentState, discovery)) {
        if (!(await catchUpCurrent())) return false;
      }
      const full = !runtime.getGiftRetentionProgress(currentSource.id).active ||
        requiresProjectionReplacement(currentState, discovery);
      if (!(await synchronizeRetention(full))) return false;
    } else if (requiresProjectionReplacement(currentState, discovery)) {
      currentState = runtime.resetGiftProjectionForRebuild(currentSource.id);
    }
    if (!currentState.bootstrapComplete) {
      const bootstrapped = await bootstrapHistory(discovery);
      if (!bootstrapped) return false;
    }
    return finishCurrentInitialization(generation, false);
  }

  async function rebuildCurrentGeneration(generation) {
    if (!isGenerationActive(generation) || !currentSource) return false;
    if (!ensureFenceCurrent(captureFence())) return false;
    if (waitForReconnectDeadline(generation, requestReconcile)) return false;
    abortEventStream();
    if (!retentionMode) currentState = runtime.resetGiftProjectionForRebuild(currentSource.id);
    dirty = true;
    epochValidated = false;
    projectionNeedsRebuild = false;
    const fence = captureFence();
    const discovery = await licenseManager.getGiftEventsInternal({
      limit: 200,
      signal: generationController.signal,
    });
    if (!ensureFenceCurrent(fence) || !hasHistoryCapability(discovery)) {
      return false;
    }
    expectedSyncEpoch = discovery.syncEpoch;
    latestCursor = discovery.latestCursor;
    supportsBlindBoxViewers = Array.isArray(discovery.blindBoxViewers);
    retentionMode = discovery.giftRetentionVersion === 1;
    const bootstrapped = retentionMode ? await synchronizeRetention(true) : await bootstrapHistory(discovery);
    if (!bootstrapped) return false;
    return finishCurrentInitialization(generation, true);
  }

  async function finishCurrentInitialization(generation, rebuilding) {
    startEventStream(generation);
    const caughtUp = !projectionNeedsRebuild && await catchUpCurrent();
    if (!isGenerationActive(generation)) return false;
    if (projectionNeedsRebuild) {
      if (!rebuilding) return rebuildCurrentGeneration(generation);
      setSyncState(GiftSyncState.ERROR);
      return false;
    }
    if (!caughtUp) return false;
    updateLiveState();
    return true;
  }

  async function handleGenerationError(error, generation) {
    let failure = error;
    if (!isGenerationActive(generation) || isAbortError(error)) return false;
    if (!ensureFenceCurrent(captureFence())) return false;
    if (requiresProjectionRebuild(error) && currentSource) {
      projectionNeedsRebuild = true;
      epochValidated = false;
      dirty = true;
      try {
        return await rebuildCurrentGeneration(generation);
      } catch (rebuildError) {
        if (!isGenerationActive(generation) || isAbortError(rebuildError)) {
          return false;
        }
        failure = rebuildError;
      }
    }
    setSyncState(GiftSyncState.ERROR);
    if (failure?.retryable === true) {
      abortEventStream();
      epochValidated = false;
      dirty = true;
      scheduleReconnect(generation, queueInitialization, failure?.retryAfterMs);
    }
    return false;
  }

  function bootstrapHistory(discovery) {
    setSyncState(GiftSyncState.BOOTSTRAPPING);
    const fence = captureFence();
    return bootstrapGiftHistory({
      state: currentState,
      discovery,
      signal: generationController.signal,
      isCurrent: () => ensureFenceCurrent(fence),
      readPage: input => licenseManager.getGiftHistoryInternal(input),
      restart: () => (currentState = runtime.restartGiftHistoryBootstrap(fence.sourceId, fence.projectionGeneration)),
      commitPage: page => (currentState = runtime.commitGiftHistoryPage({
        sourceId: fence.sourceId,
        projectionGeneration: fence.projectionGeneration,
        records: page.events,
        nextPageToken: page.nextPageToken,
        hasMore: page.hasMore,
        recoveryCursor: page.recoveryCursor,
        syncEpoch: page.syncEpoch,
      })),
    });
  }

  async function synchronizeRetention(full) {
    let updating = false;
    function beginUpdate() {
      if (updating) return;
      updating = true;
      clearReconnectTimer();
      abortEventStream();
      epochValidated = false;
      setSyncState(GiftSyncState.BOOTSTRAPPING);
    }
    // A clear/restore invalidates the old ledger, including its local derived
    // state. Keep the established epoch replacement path; ordinary retention
    // and expired cursors within the same epoch preserve the previous view.
    if (currentState.syncEpoch && currentState.syncEpoch !== expectedSyncEpoch) {
      beginUpdate();
      currentState = runtime.resetGiftProjectionForRebuild(currentSource.id);
      full = true;
    }
    const fence = captureFence();
    const result = await syncRetainedGifts({
      runtime, licenseManager, sourceId: currentSource.id,
      projectionGeneration: currentState.projectionGeneration,
      syncEpoch: expectedSyncEpoch, full, signal: generationController.signal,
      isCurrent: () => ensureFenceCurrent(fence), beginUpdate,
    });
    if (!result || !ensureFenceCurrent(fence)) return false;
    if (updating) currentState = runtime.getGiftSyncState(currentSource.id);
    retentionRefreshedAt = Date.parse(now());
    publishContext();
    return updating ? 'updated' : 'current';
  }

  async function catchUpCurrent() {
    if (!currentState?.bootstrapComplete) return false;
    setSyncState(GiftSyncState.CATCHING_UP);
    do {
      dirty = false;
      publishContext();
      let hasMore = true;
      while (hasMore && active && isAuthorized()) {
        if (reconnect.isPending()) return false;
        const fence = captureFence();
        const previousCursor = currentState.finalCursor;
        const blindBoxEvents = supportsBlindBoxViewers ? runtime.listMissingBlindBoxViewers(fence.sourceId) : [];
        const page = await licenseManager.getGiftEventsInternal({
          after: previousCursor,
          limit: 200,
          syncEpoch: currentState.syncEpoch,
          signal: generationController.signal,
          ...(blindBoxEvents.length ? { blindBoxEvents } : {}),
        });
        if (!ensureFenceCurrent(fence) || projectionNeedsRebuild) return false;
        if (page.syncEpoch !== currentState.syncEpoch || page.nextCursor < currentState.finalCursor) {
          const mismatch = new Error('GIFT_SYNC_STATE_MISMATCH');
          mismatch.code = 'SYNC_EPOCH_MISMATCH';
          throw mismatch;
        }
        validateEpochAwareCursorPage(page, previousCursor);
        supportsBlindBoxViewers = Array.isArray(page.blindBoxViewers);
        latestCursor = page.latestCursor;
        hasMore = page.hasMore;
        currentState = runtime.commitGiftCatchUpPage({
          sourceId: currentSource.id,
          projectionGeneration: fence.projectionGeneration,
          events: page.events,
          ...(page.blindBoxViewers?.length ? { blindBoxViewers: page.blindBoxViewers } : {}),
          nextCursor: page.nextCursor,
          syncEpoch: page.syncEpoch,
          validatedAt: hasMore ? null : normalizeNow(now()),
        });
        if (!ensureFenceCurrent(fence)) return false;
      }
    } while (dirty && active && isAuthorized());
    return active && isAuthorized();
  }

  async function catchUpLegacy() {
    if (!legacyMode || currentState?.finalCursor === null) return false;
    do {
      dirty = false;
      let hasMore = true;
      while (hasMore && active && isAuthorized()) {
        if (reconnect.isPending()) return false;
        const fence = captureFence();
        const previousCursor = currentState.finalCursor;
        const page = await licenseManager.getGiftEventsInternal({
          after: previousCursor,
          limit: 200,
          signal: generationController.signal,
        });
        if (!ensureFenceCurrent(fence)) return false;
        // The existing cursor response also advertises capabilities. Reuse it
        // to bootstrap an upgraded source before committing any epochless page.
        if (hasHistoryCapability(page)) return initializeCurrent(page, fence.controllerGeneration);
        if (page.hasMore && page.nextCursor <= previousCursor) {
          throw giftSyncStalledError();
        }
        hasMore = page.hasMore;
        currentState = runtime.commitLegacyGiftPage({
          sourceId: currentSource.id,
          projectionGeneration: fence.projectionGeneration,
          events: page.events,
          nextCursor: page.nextCursor,
        });
        if (!ensureFenceCurrent(fence)) return false;
      }
    } while (dirty && active && isAuthorized());
    reconnectDelayMs = RECONNECT_MIN_MS;
    setSyncState(GiftSyncState.LEGACY_PARTIAL);
    return true;
  }

  function startEventStream(generation) {
    if (streamController || !isGenerationActive(generation)) return;
    if (waitForReconnectDeadline(generation, startEventStream)) return;
    const controller = new AbortController();
    streamController = controller;
    const streamFence = captureFence();
    const isCurrent = () =>
      streamController === controller && !controller.signal.aborted && ensureFenceCurrent(streamFence);
    const generationSignal = generationController.signal;
    const abortFromGeneration = () => controller.abort();
    generationSignal.addEventListener('abort', abortFromGeneration, {
      once: true,
    });
    let openedAt = null;
    let task;
    try {
      task = licenseManager.watchGiftEventsInternal({
        signal: controller.signal,
        onOpen(metadata = {}) {
          if (!isCurrent()) return;
          openedAt = Date.parse(now());
          const streamEpoch = metadata.syncEpoch || null;
          if (!legacyMode && expectedSyncEpoch && streamEpoch !== expectedSyncEpoch) {
            epochValidated = false;
            projectionNeedsRebuild = true;
            dirty = true;
            setSyncState(GiftSyncState.CATCHING_UP);
            if (!initializing) {
              requestReconcile(generation);
            }
            return;
          }
          epochValidated = legacyMode ? false : Boolean(streamEpoch);
          publishContext();
          if (!initializing) requestReconcile(generation);
        },
        onEffect(input) {
          if (isCurrent()) runtime.publishGiftEffect?.(input, isCurrent);
        },
        onEvent(input) {
          if (!isCurrent()) return;
          let event;
          try {
            event = canonicalizeProcessedGiftEvent(input);
          } catch {
            return;
          }
          if (event.phase === 'progress' && syncState === GiftSyncState.LIVE) {
            const fence = captureFence();
            enqueue(async () => {
              if (!ensureFenceCurrent(fence)) return false;
              await runtime.importProcessedGiftEvent?.(event, currentSource.id);
              return ensureFenceCurrent(fence);
            });
            return;
          }
          if (event.phase === 'final') {
            if (commitFinalImmediately(event)) return;
            if (!isCurrent()) return;
          }
          dirty = true;
          if (legacyMode) publishContext();
          else setSyncState(GiftSyncState.CATCHING_UP);
          requestReconcile(generation);
        },
      });
    } catch (error) {
      task = Promise.reject(error);
    }
    let retryAfterMs = 0;
    void Promise.resolve(task)
      .catch((error) => {
        retryAfterMs = error?.retryAfterMs || 0;
      })
      .finally(() => {
        generationSignal.removeEventListener('abort', abortFromGeneration);
        if (streamController !== controller) return;
        streamController = null;
        if (controller.signal.aborted) return;
        if (!ensureFenceCurrent(streamFence)) return;
        epochValidated = false;
        dirty = true;
        setSyncState(GiftSyncState.OFFLINE);
        if (openedAt !== null && Date.parse(now()) - openedAt >= RECONNECT_MAX_MS) streamRetryMs = RECONNECT_MIN_MS;
        const delay = Math.max(streamRetryMs, retryAfterMs);
        streamRetryMs = Math.min(RECONNECT_MAX_MS, streamRetryMs * 2);
        scheduleReconnect(generation, startEventStream, delay);
      });
  }

  // A healthy live event can commit without waiting for an HTTP round trip.
  function commitFinalImmediately(event) {
    if (
      event.phase !== 'final' ||
      legacyMode ||
      initializing ||
      syncState !== GiftSyncState.LIVE ||
      dirty ||
      reconcileTask ||
      !epochValidated ||
      !currentState?.bootstrapComplete ||
      !Number.isSafeInteger(currentState.finalCursor)
    ) {
      return false;
    }

    const fence = captureFence();
    if (!ensureFenceCurrent(fence)) return false;
    if (event.cursor <= currentState.finalCursor) return true;
    if (event.cursor !== currentState.finalCursor + 1) return false;

    let nextState;
    try {
      nextState = runtime.commitGiftCatchUpPage({
        sourceId: fence.sourceId,
        projectionGeneration: fence.projectionGeneration,
        events: [event],
        nextCursor: event.cursor,
        syncEpoch: currentState.syncEpoch,
      });
    } catch {
      // Delivery can throw after the transaction has already saved its cursor.
      if (ensureFenceCurrent(fence)) currentState = runtime.getGiftSyncState(fence.sourceId);
      return false;
    }
    // Post-commit consumers may stop or switch the active source.
    if (!ensureFenceCurrent(fence)) return true;
    currentState = nextState;
    latestCursor = event.cursor;
    // Preserve the last HTTP validation time and the existing reconcile deadline.
    publishContext();
    return true;
  }

  async function reconcileDirtyState() {
    if (!active || !currentSource) return false;
    if (projectionNeedsRebuild) return rebuildCurrentGeneration(controllerGeneration);
    if (legacyMode) return catchUpLegacy();
    if (!currentState?.bootstrapComplete) return false;
    const stream = epochValidated ? streamController : null;
    const fence = captureFence();
    let caughtUp;
    try {
      caughtUp = await catchUpCurrent();
    } catch (error) {
      if (!stream || !error?.retryable || error.status) throw error;
      if (error.code !== 'NETWORK_UNAVAILABLE' && error.code !== 'REQUEST_TIMEOUT') throw error;
      if (!ensureFenceCurrent(fence)) return false;
      if (streamController !== stream) {
        // A replacement handshake may already have joined this pending pull.
        return Boolean(streamController) && dirty && (epochValidated || projectionNeedsRebuild);
      }
      // A successful catch-up resets the backoff. Give its validated stream the first retry.
      if (reconnectDelayMs !== RECONNECT_MIN_MS) throw error;
      dirty = true;
      setSyncState(GiftSyncState.CATCHING_UP);
      scheduleReconnect(fence.controllerGeneration, requestReconcile);
      return false;
    }
    if (projectionNeedsRebuild) return rebuildCurrentGeneration(fence.controllerGeneration);
    if (caughtUp && retentionMode && Date.parse(now()) - retentionRefreshedAt >= 10 * 60_000) {
      const result = await synchronizeRetention(false);
      if (!result) return false;
      if (result === 'updated') {
        startEventStream(controllerGeneration);
        const settled = !projectionNeedsRebuild && await catchUpCurrent();
        if (projectionNeedsRebuild) return rebuildCurrentGeneration(fence.controllerGeneration);
        if (!settled) return false;
      }
    }
    if (caughtUp && retentionMode) {
      const day = normalizeNow(now()).slice(0, 10);
      if (day !== lastMaintenanceDay) {
        runtime.pruneLocalGiftRetention(currentSource.id);
        lastMaintenanceDay = day;
      }
    }
    updateLiveState();
    return caughtUp;
  }

  async function reconcileSafely(generation) {
    try {
      return await reconcileDirtyState();
    } catch (error) {
      return handleGenerationError(error, generation);
    }
  }

  function requestReconcile(generation) {
    clearReconcileTimer();
    dirty = true;
    if (reconnect.isPending()) return Promise.resolve(false);
    if (reconcileTask && reconcileGeneration === generation) return reconcileTask;
    const task = enqueue(async () => {
      try {
        let result = false;
        do {
          if (!isGenerationActive(generation)) return false;
          result = await reconcileSafely(generation);
        } while (result && dirty && isGenerationActive(generation));
        return result;
      } finally {
        if (reconcileTask === task) {
          reconcileTask = null;
          reconcileGeneration = null;
        }
      }
    });
    reconcileTask = task;
    reconcileGeneration = generation;
    return task;
  }

  function updateLiveState() {
    if (
      active &&
      !legacyMode &&
      currentState?.bootstrapComplete &&
      epochValidated &&
      !dirty &&
      currentState.finalCursor === latestCursor
    ) {
      reconnectDelayMs = RECONNECT_MIN_MS;
      setSyncState(GiftSyncState.LIVE);
    } else if (active && !legacyMode && streamController && syncState !== GiftSyncState.OFFLINE) {
      setSyncState(GiftSyncState.CATCHING_UP);
    } else if (active && !legacyMode) {
      setSyncState(GiftSyncState.OFFLINE);
    }
  }

  function scheduleReconcile() {
    clearReconcileTimer();
    if (!active || !isAuthorized()) return;
    const fence = captureFence();
    const timer = timers.setTimeout(() => {
      if (reconcileTimer !== timer) return;
      reconcileTimer = null;
      if (!ensureFenceCurrent(fence)) return;
      requestReconcile(fence.controllerGeneration).catch((error) => {
        void error;
      });
    }, RECONCILE_INTERVAL_MS);
    reconcileTimer = timer;
    timer.unref?.();
  }

  function clearReconcileTimer() {
    if (!reconcileTimer) return;
    timers.clearTimeout(reconcileTimer);
    reconcileTimer = null;
  }

  function scheduleReconnect(generation, recover, retryAfterMs = 0) {
    clearReconnectTimer();
    if (!isGenerationActive(generation) || !isAuthorized()) return;
    const time = Date.parse(now());
    const delay = Math.max(reconnectDelayMs, retryAfterMs, remainingReconnectDelay(time));
    retryNotBefore = time + delay;
    retrySourceKey = currentSource?.sourceKey;
    reconnectDelayMs = Math.min(RECONNECT_MAX_MS, reconnectDelayMs * 2);
    armReconnect(generation, recover, delay);
  }

  function armReconnect(generation, recover, delay) {
    pendingRecovery = recover;
    reconnect.schedule(() => {
      pendingRecovery = null;
      retryNotBefore = 0;
      if (!ensureFenceCurrent(captureFence()) || !isGenerationActive(generation)) return;
      if (projectionNeedsRebuild) requestReconcile(generation);
      else recover(generation);
    }, delay);
  }

  function remainingReconnectDelay(time = Date.parse(now())) {
    return retrySourceKey === currentSource?.sourceKey ? Math.max(0, retryNotBefore - time) : 0;
  }

  // Retention and same-source resumes cancel the timer, but the source still owns its Retry-After.
  function waitForReconnectDeadline(generation, recover) {
    const remaining = remainingReconnectDelay();
    if (!remaining) return false;
    armReconnect(generation, recover, remaining);
    return true;
  }

  function clearReconnectTimer() {
    pendingRecovery = null;
    reconnect.cancel();
  }

  function abortRemoteWork() {
    clearReconnectTimer();
    clearReconcileTimer();
    generationController?.abort();
    generationController = null;
    abortEventStream();
    reconnectDelayMs = RECONNECT_MIN_MS;
    streamRetryMs = RECONNECT_MIN_MS;
  }

  function abortEventStream() {
    streamController?.abort();
    streamController = null;
  }

  function stop() {
    if (disposed) return;
    active = false;
    controllerGeneration += 1;
    reconcileTask = null;
    reconcileGeneration = null;
    abortRemoteWork();
    dirty = false;
    epochValidated = false;
    legacyMode = false;
    projectionNeedsRebuild = false;
    currentSource = null;
    currentState = null;
    expectedSyncEpoch = null;
    latestCursor = null;
    setSyncState(GiftSyncState.OFFLINE);
  }

  function setSyncState(nextState) {
    syncState = nextState;
    if (nextState === GiftSyncState.LIVE || nextState === GiftSyncState.LEGACY_PARTIAL) {
      scheduleReconcile();
    } else {
      clearReconcileTimer();
    }
    publishContext();
    if (nextState === GiftSyncState.LIVE) {
      options.onGiftNotificationSource?.(getNotificationSource());
    } else if (!notificationSource?.isCurrent()) {
      notificationSource = null;
      options.onGiftNotificationSource?.(null);
    }
  }

  function getNotificationSource() {
    if (notificationSource?.isCurrent()) return notificationSource;
    if (legacyMode || !currentState?.bootstrapComplete || !expectedSyncEpoch ||
        currentState.syncEpoch !== expectedSyncEpoch || projectionNeedsRebuild) return null;
    const fence = captureFence();
    if (!isFenceCurrent(fence)) return null;
    const syncEpoch = currentState.syncEpoch;
    const isCurrent = () => isFenceCurrent(fence) && currentState?.syncEpoch === syncEpoch &&
      expectedSyncEpoch === syncEpoch && !projectionNeedsRebuild;
    notificationSource = Object.freeze({
      sourceId: fence.sourceId,
      projectionGeneration: fence.projectionGeneration,
      syncEpoch,
      isCurrent,
      async readCursor() {
        if (!isCurrent() || remainingReconnectDelay() > 0) return null;
        // The existing no-after endpoint is an atomic source ledger snapshot.
        // It returns no gift rows and uses the same authorization and cancellation.
        try {
          const page = await licenseManager.getGiftEventsInternal({ limit: 1, signal: generationController.signal });
          return isCurrent() && hasHistoryCapability(page) && page.syncEpoch === syncEpoch &&
            Number.isSafeInteger(page.latestCursor) && page.latestCursor >= 0 ? page.latestCursor : null;
        } catch (error) {
          if (isCurrent() && error?.retryAfterMs > 0) {
            scheduleReconnect(fence.controllerGeneration, pendingRecovery || requestReconcile, error.retryAfterMs);
          }
          throw error;
        }
      },
    });
    return notificationSource;
  }

  function getDisplaySourceKey() {
    if (currentSource) return currentSource.sourceKey;
    if (syncState !== GiftSyncState.SOURCE_SWITCHING || !isAuthorized()) return null;
    // A local clear also reopens the ledger. Only a known, authorized owner can keep its display.
    try { return authorizedSourceKey(); } catch { return null; }
  }

  function publishContext() {
    const displaySourceKey = getDisplaySourceKey();
    runtime.setActiveGiftSource?.({
      sourceId: currentSource?.id ?? null,
      ...(displaySourceKey && { displaySourceKey }),
      syncState,
      partial: syncState !== GiftSyncState.LIVE || dirty || !epochValidated,
      syncedThroughCursor: currentState?.finalCursor ?? null,
      syncedAt: currentState?.lastValidatedAt ?? null,
      latestCursor,
      dirty,
      epochValidated,
    });
  }

  function captureFence() {
    return Object.freeze({
      sourceId: currentSource?.id ?? null,
      authorizationEpoch,
      controllerGeneration,
      projectionGeneration: currentState?.projectionGeneration ?? null,
    });
  }

  function isFenceCurrent(fence) {
    return (
      active &&
      isAuthorized() &&
      fence.sourceId === (currentSource?.id ?? null) &&
      fence.authorizationEpoch === getAuthorizationEpoch() &&
      fence.controllerGeneration === controllerGeneration &&
      fence.projectionGeneration === (currentState?.projectionGeneration ?? null)
    );
  }

  function ensureFenceCurrent(fence) {
    if (isFenceCurrent(fence)) return true;
    const nextAuthorizationEpoch = getAuthorizationEpoch();
    if (
      active &&
      !disposed &&
      isAuthorized() &&
      fence.controllerGeneration === controllerGeneration &&
      fence.authorizationEpoch !== nextAuthorizationEpoch
    ) {
      beginGeneration();
      queueInitialization(controllerGeneration);
    }
    return false;
  }

  function isGenerationActive(generation) {
    return active && !disposed && generation === controllerGeneration;
  }

  function getCursor() {
    return currentState?.finalCursor ?? null;
  }

  function getStatus() {
    return Object.freeze({
      state: syncState,
      sourceId: currentSource?.id ?? null,
      cursor: getCursor(),
      projectionGeneration: currentState?.projectionGeneration ?? null,
      dirty,
      epochValidated,
      latestCursor,
    });
  }

  function whenIdle() {
    return operation;
  }

  function dispose() {
    if (disposed) return;
    stop();
    disposed = true;
  }

  return {
    dispose,
    getCursor,
    getStatus,
    resume,
    start,
    stop,
    whenIdle,
  };
}

function isAbortError(error) {
  return error?.name === 'AbortError';
}

function normalizeNow(value) {
  const milliseconds = Date.parse(String(value || ''));
  if (!Number.isFinite(milliseconds)) throw new Error('INVALID_GIFT_TIMESTAMP');
  return new Date(milliseconds).toISOString();
}

function nowIso() {
  return new Date().toISOString();
}

module.exports = {
  GiftSyncState,
  RECONNECT_MAX_MS,
  RECONNECT_MIN_MS,
  createRemoteGiftController,
};
