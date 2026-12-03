'use strict';

const crypto = require('node:crypto');
const licenseTokenUtils = require('./license-token-utils');
const licenseResponseUtils = require('./license-response-utils');
const { requestDeviceActivation, requestDeviceAuthentication } = require('./device-authentication');
const { createLicenseErrorHandlers } = require('./license-error-handlers');
const { createLicenseOperations } = require('./license-operations');
const { validateActivationInput } = require('./license-protocol');
const { createRemoteLicenseClient, RemoteLicenseError } = require('./remote-license-client');
const { createDeviceKeyStore } = require('./device-key-store');
const { createLicenseStateStore } = require('./license-state-store');
const { createDesktopAccountController } = require('./desktop-account-controller');
const { assertSession } = require('./desktop-account-login');
const { createHardwareFingerprint } = require('./hardware-fingerprint');
const { getBuildInfo } = require('./build-integrity');
const { createRetryPolicy } = require('./retry-policy');
const {
  LicenseState,
  REAUTHENTICATE_CODES,
  RENEW_EARLY_MS,
  HEARTBEAT_INTERVAL_MS,
  MAX_TIMER_DELAY_MS,
} = require('./license-runtime-policy');

const { resolveTokenExpiresAt, parseExpiresIn } = licenseTokenUtils;
const { getErrorCode, isRetryableAuthError, mapSongForSync, sanitizeDevice, sanitizeRemoteResponse, sanitizeStreamer } =
  licenseResponseUtils;

function createLicenseManager(options = {}) {
  const appVersion = String(options.appVersion || '0.0.0');
  const stateStore = options.stateStore || createLicenseStateStore({ dataDir: options.dataDir });
  const keyStore =
    options.keyStore ||
    createDeviceKeyStore({
      dataDir: options.dataDir,
      safeStorage: options.safeStorage,
    });
  const fingerprintProvider = options.fingerprintProvider || createHardwareFingerprint();
  const remote =
    options.remoteClient ||
    createRemoteLicenseClient({
      baseUrl: options.baseUrl,
      fetchImpl: options.fetchImpl,
    });
  const buildInfoProvider =
    options.buildInfoProvider ||
    (() =>
      getBuildInfo({
        appVersion,
        isPackaged: options.isPackaged,
        appPath: options.appPath,
      }));
  const runtimeId = String(options.runtimeId || `lira:${crypto.randomUUID()}`);
  const randomSource = typeof options.randomSource === 'function' ? options.randomSource : Math.random;
  const suppliedTimers = options.timers || {};
  const timers = {
    setTimeout: typeof suppliedTimers.setTimeout === 'function' ? suppliedTimers.setTimeout : setTimeout,
    clearTimeout: typeof suppliedTimers.clearTimeout === 'function' ? suppliedTimers.clearTimeout : clearTimeout,
  };
  const renewalRetryPolicy = createRetryPolicy({
    jitter: () => randomSource(),
  });
  const reconnectRetryPolicy = createRetryPolicy({ jitter: () => randomSource() });
  let state = LicenseState.CHECKING;
  let lastError = '';
  let identity = null;
  let profile = null;
  let accessToken = '';
  // Keep the renewal prerequisite across transient failures, even after the
  // token is cleared. Only explicit startup/retry/activation may take over.
  let sessionId = '';
  let tokenExpiresAt = 0;
  let renewalNotBefore = 0;
  let renewalTimer = null;
  let heartbeatTimer = null;
  let heartbeatNotBefore = 0;
  let renewalPromise = null;
  let heartbeatPromise = null;
  let busy = null;
  let busyOperation = '';
  let disposed = false;
  let lifecycleGeneration = 0;
  let authorizationEpoch = 0;
  const listeners = new Set();
  const accounts = options.accountRegistry && createDesktopAccountController({
    registry: options.accountRegistry, remote, timers, hardware: options.hardwareProvider, workspaceOwner: options.workspaceOwner,
    prepareWorkspace: options.prepareWorkspace, onWorkspaceSelected: options.onWorkspaceSelected,
    runtimeId, fingerprintProvider, buildInfoProvider, deviceName: options.deviceName,
    virtualization: options.virtualization, isAuthorized,
    lock() {
      sessionId = '';
      renewalNotBefore = 0;
      clearSession();
      identity = null;
      setState(LicenseState.NEEDS_ACTIVATION);
    },
    admit(nextIdentity, result, restoring) {
      if (!restoring) clearSession();
      identity = nextIdentity;
      acceptAuthenticationResult(result);
    },
  });
  const { handleAuthError, handleProtectedRequestError, isBlockedCode, isConnectionError } = createLicenseErrorHandlers({
    states: LicenseState,
    isDisposed: () => disposed,
    getState: () => state,
    hasAccessToken: () => Boolean(accessToken),
    getTokenExpiresAt: () => tokenExpiresAt,
    clearSession,
    resetRetryPolicy: () => renewalRetryPolicy.reset(),
    setState,
  });

  function getState() {
    if (state === LicenseState.AUTHORIZED && tokenExpiresAt <= Date.now())
      setState(LicenseState.NEEDS_CONNECTION, 'DEVICE_TOKEN_EXPIRED');
    return state;
  }

  function isAuthorized() {
    return getState() === LicenseState.AUTHORIZED && Boolean(accessToken);
  }

  function getSnapshot() {
    return {
      state: getState(),
      error: lastError || null,
      ...(renewalNotBefore > Date.now() && { retryAfterMs: renewalNotBefore - Date.now() }),
      streamer: sanitizeStreamer(profile?.streamer || identity),
      device: profile?.device ? sanitizeDevice(profile.device) : undefined,
    };
  }

  function getAuthorizationEpoch() {
    return authorizationEpoch;
  }

  function onStateChanged(listener) {
    if (disposed || typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function setState(next, error = '') {
    if (next === LicenseState.AUTHORIZED && tokenExpiresAt <= Date.now()) {
      next = LicenseState.NEEDS_CONNECTION;
      error = 'DEVICE_TOKEN_EXPIRED';
    }
    const normalizedError = error || '';
    if (disposed || (state === next && lastError === normalizedError)) return state;
    state = next;
    lastError = normalizedError;
    const snapshot = getSnapshot();
    for (const listener of listeners) {
      try {
        listener(snapshot);
      } catch (error) {
        void error;
      }
    }
    return state;
  }

  async function bootstrap({ allowTakeover = true } = {}) {
    if (disposed) return state;
    if (busy) return busy;
    if (renewalNotBefore > Date.now()) return getState();
    if (allowTakeover) sessionId = '';
    clearSession();
    const generation = lifecycleGeneration;
    busyOperation = 'bootstrap';
    busy = (async () => {
      setState(LicenseState.CHECKING);
      try {
        if (accounts) {
          accounts.flushRevocations();
          const source = accounts.restoreSource();
          identity = source?.identity || null;
          if (!source) return setState(LicenseState.NEEDS_ACTIVATION);
          await accounts.restore(source, () => isLifecycleActive(generation), sessionId || undefined);
          return state;
        }
        identity = stateStore.read();
        if (!identity) {
          clearSession();
          return setState(LicenseState.NEEDS_ACTIVATION);
        }
        let pending;
        try {
          pending = keyStore.loadPendingActivation?.();
        } catch (error) {
          // Retain an unreadable candidate; the installed key may still work.
          void error;
        }
        if (pending) {
          try {
            await authenticate({
              identity,
              privateKeyPem: pending.keyPair.privateKeyPem,
              generation,
              renewalSessionId: sessionId || undefined,
              beforeAccept(result) {
                if (result.deviceId !== identity.deviceId)
                  throw new RemoteLicenseError('INVALID_RESPONSE');
                pending.commit();
                identity = stateStore.write({
                  ...identity,
                  publicKeyPem: pending.keyPair.publicKeyPem,
                  keyProtection: pending.keyPair.keyProtection,
                });
                pending.complete();
              },
            });
            return state;
          } catch (error) {
            if (getErrorCode(error) !== 'SIGNATURE_INVALID' || error.status !== 401) throw error;
          }
        }
        const privateKeyPem = keyStore.loadPrivateKey();
        if (!privateKeyPem) {
          clearSession();
          return setState(LicenseState.NEEDS_ACTIVATION, 'DEVICE_KEY_UNAVAILABLE');
        }
        await authenticate({
          identity,
          privateKeyPem,
          generation,
          renewalSessionId: sessionId || undefined,
        });
        return state;
      } catch (error) {
        if (!isLifecycleActive(generation)) return state;
        rememberRetryAfter(error);
        const next = handleAuthError(error);
        if (accounts && next === LicenseState.NEEDS_CONNECTION && isRetryableAuthError(error)) scheduleReconnect();
        return next;
      }
    })();
    try {
      return await busy;
    } finally {
      busy = null;
      busyOperation = '';
    }
  }

  async function activate(input = {}) {
    if (disposed) return { ok: false, state, error: 'LICENSE_MANAGER_DISPOSED' };
    if (accounts) {
      const result = await accounts.login({ accountName: input.accountName, password: input.password,
        activationCode: input.activationCode, savePassword: input.savePassword }, true);
      return { ...result, state };
    }
    if (busy && busyOperation === 'bootstrap') {
      // A background check cannot stand in for the submitted activation.
      await busy;
      return activate(input);
    }
    if (busy) return busy;
    sessionId = '';
    renewalNotBefore = 0;
    clearSession();
    const generation = lifecycleGeneration;
    busyOperation = 'activate';
    busy = (async () => {
      const validated = validateActivationInput(input);
      if (!validated.ok) {
        setState(LicenseState.NEEDS_ACTIVATION, validated.error);
        return { ok: false, state, error: validated.error };
      }
      setState(LicenseState.AUTHORIZING);
      try {
        const activation = await requestDeviceActivation({
          validated,
          keyStore,
          fingerprintProvider,
          buildInfoProvider,
          remote,
          deviceName: options.deviceName,
          isActive: () => isLifecycleActive(generation),
        });
        if (!activation) return { ok: false, state, error: 'LICENSE_MANAGER_DISPOSED' };
        identity = stateStore.write(activation.identity);
        activation.complete();
        const authenticated = await authenticate({
          identity,
          privateKeyPem: activation.keyPair.privateKeyPem,
          generation,
        });
        if (!authenticated) return { ok: false, state, error: 'LICENSE_MANAGER_DISPOSED' };
        return {
          ok: true,
          state,
          streamer: sanitizeStreamer(profile?.streamer || activation.result.streamer),
        };
      } catch (error) {
        if (!isLifecycleActive(generation)) return { ok: false, state, error: getErrorCode(error) };
        clearSession();
        const next = handleAuthError(error);
        return { ok: false, state: next, error: getErrorCode(error) };
      }
    })();
    try {
      return await busy;
    } finally {
      busy = null;
      busyOperation = '';
    }
  }

  async function retry() {
    reconnectRetryPolicy.reset();
    return bootstrap();
  }

  function scheduleReconnect() {
    const delay = reconnectRetryPolicy.nextDelay();
    if (delay === null) return;
    const generation = lifecycleGeneration;
    const attempt = () => {
      if (!isLifecycleActive(generation) || state !== LicenseState.NEEDS_CONNECTION) return;
      const wait = renewalNotBefore - Date.now();
      if (wait > 0) schedule(wait);
      else bootstrap({ allowTakeover: false }).catch(() => {});
    };
    function schedule(wait) {
      timers.clearTimeout(renewalTimer);
      renewalTimer = timers.setTimeout(attempt, Math.min(wait, MAX_TIMER_DELAY_MS));
      renewalTimer.unref?.();
    }
    schedule(Math.max(renewalNotBefore - Date.now(), delay));
  }

  async function ensureAuthorized({ signal } = {}) {
    signal?.throwIfAborted();
    const context = captureAuthorizationContext();
    assertAuthorizationContext(context);
    if (renewalPromise) await waitForRenewal(renewalPromise, signal);
    signal?.throwIfAborted();
    assertAuthorizationContext(context);
    if (![LicenseState.AUTHORIZED, LicenseState.NEEDS_CONNECTION].includes(state) || !accessToken)
      throw new Error('LICENSE_NOT_AUTHORIZED');
    if (tokenExpiresAt && tokenExpiresAt <= Date.now()) {
      const renewed = await waitForRenewal(renew(), signal);
      signal?.throwIfAborted();
      assertAuthorizationContext(context);
      if (!renewed || state !== LicenseState.AUTHORIZED || !accessToken) throw new Error('LICENSE_NOT_AUTHORIZED');
    }
    return accessToken;
  }

  async function waitForRenewal(promise, signal) {
    if (!signal) return promise;
    let abort;
    const cancelled = new Promise((_resolve, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    });
    try {
      // Renewal is shared; cancelling this waiter must not cancel other callers.
      return await Promise.race([promise, cancelled]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  function getAccessToken() {
    return accessToken;
  }

  // Internal composition roots use this validated client origin to resolve
  // immutable public catalog assets. It is intentionally absent from IPC.
  function getRemoteBaseUrl() {
    return remote.baseUrl;
  }

  function captureAuthorizationContext() {
    return {
      generation: lifecycleGeneration,
      owner: JSON.stringify([identity?.streamerId, identity?.deviceId, identity?.licenseId]),
    };
  }

  function isAuthorizationContextActive(context) {
    return isLifecycleActive(context.generation) && context.owner === captureAuthorizationContext().owner;
  }

  function assertAuthorizationContext(context) {
    if (!isAuthorizationContextActive(context))
      throw new RemoteLicenseError('LICENSE_NOT_AUTHORIZED', 'LICENSE_NOT_AUTHORIZED');
  }

  async function withAuthorizedToken(operation, { sanitize = true, acceptResult = (result) => result, signal } = {}) {
    // Token renewal stays inside one lifecycle; activation, blocking and
    // disposal invalidate its requests even when the same owner returns later.
    const context = captureAuthorizationContext();
    return execute(0);

    async function execute(currentAttempt) {
      signal?.throwIfAborted();
      assertAuthorizationContext(context);
      const token = await ensureAuthorized({ signal });
      signal?.throwIfAborted();
      assertAuthorizationContext(context);
      try {
        // Remote JSON is untrusted input. Keep credentials in main even when
        // the server echoes them, and commit state before yielding again.
        const result = await operation(token);
        signal?.throwIfAborted();
        assertAuthorizationContext(context);
        return acceptResult(sanitize ? sanitizeRemoteResponse(result) : result);
      } catch (error) {
        signal?.throwIfAborted();
        if (!isAuthorizationContextActive(context)) throw error;
        const code = getErrorCode(error);
        if (currentAttempt < 1 && REAUTHENTICATE_CODES.has(code) && state === LicenseState.AUTHORIZED) {
          if (token !== accessToken && accessToken) {
            return execute(currentAttempt + 1);
          }
          const renewed = await waitForRenewal(
            renew({
              preserveValidSession: false,
              throwOnFailure: true,
            }),
            signal,
          );
          signal?.throwIfAborted();
          if (!isAuthorizationContextActive(context)) throw error;
          if (renewed && state === LicenseState.AUTHORIZED && accessToken) {
            return execute(currentAttempt + 1);
          }
          if (state !== LicenseState.AUTHORIZED) throw error;
        }
        handleProtectedRequestError(error);
        throw error;
      }
    }
  }

  async function authenticate({
    identity: currentIdentity, privateKeyPem, signCanonical, generation = lifecycleGeneration,
    expectedToken = null, renewalSessionId, beforeAccept,
  }) {
    const isAttemptActive = () =>
      isLifecycleActive(generation) && (expectedToken === null || accessToken === expectedToken);
    const result = await requestDeviceAuthentication({
      identity: currentIdentity, privateKeyPem, signCanonical, runtimeId, renewalSessionId,
      virtualization: options.virtualization, remote, fingerprintProvider, buildInfoProvider,
      isActive: isAttemptActive, onDiscard: result => accounts?.discard(result, renewalSessionId),
    });
    if (!isAttemptActive()) {
      accounts?.discard(result, renewalSessionId);
      return null;
    }
    if (accounts) {
      try {
        assertSession(currentIdentity, result);
        if (renewalSessionId && result.sessionId !== renewalSessionId) throw new RemoteLicenseError('DEVICE_SESSION_INVALID');
        options.accountRegistry.recordRenewal(result);
      } catch (error) {
        accounts.discard(result, renewalSessionId);
        throw error;
      }
    }
    return acceptAuthenticationResult(result, beforeAccept);
  }

  function acceptAuthenticationResult(result, beforeAccept) {
    if (typeof result.sessionId !== 'string' || !result.sessionId.trim())
      throw new RemoteLicenseError('DEVICE_SESSION_INVALID');
    const nextAccessToken = String(result.accessToken || '');
    if (!nextAccessToken) throw new RemoteLicenseError('SIGNATURE_INVALID', '授权服务器未返回有效会话。');
    beforeAccept?.(result);
    accessToken = nextAccessToken;
    tokenExpiresAt = resolveTokenExpiresAt(result, Date.now());
    sessionId = String(result.sessionId || '');
    reconnectRetryPolicy.reset();
    renewalNotBefore = 0;
    authorizationEpoch += 1;
    profile = result.streamer
      ? {
          streamer: result.streamer,
          device: { id: result.deviceId, licenseId: result.licenseId },
        }
      : profile;
    setState(LicenseState.AUTHORIZED);
    scheduleSessionMaintenance();
    return result;
  }

  async function renew({ preserveValidSession = true, throwOnFailure = false } = {}) {
    if (disposed) return false;
    if (renewalPromise) return renewalPromise;
    if (renewalNotBefore > Date.now()) {
      getState();
      return false;
    }
    const context = captureAuthorizationContext();
    const operation = (async () => {
      if (!identity || ![LicenseState.AUTHORIZED, LicenseState.NEEDS_CONNECTION].includes(state)) return false;
      const expectedToken = accessToken;
      try {
        if (!sessionId) throw new RemoteLicenseError('DEVICE_SESSION_INVALID');
        const keys = accounts
          ? await accounts.signer({ identity, entry: options.accountRegistry.activeEntry() })
          : { privateKeyPem: keyStore.loadPrivateKey() };
        const result = await authenticate({
          identity,
          ...keys,
          generation: context.generation,
          expectedToken,
          renewalSessionId: sessionId,
        });
        return Boolean(result);
      } catch (error) {
        if (!isAuthorizationContextActive(context)) {
          if (throwOnFailure) throw error;
          return false;
        }
        const code = getErrorCode(error);
        rememberRetryAfter(error);
        if (isBlockedCode(code)) {
          handleAuthError(error);
          if (throwOnFailure) throw error;
          return false;
        }
        if (preserveValidSession && isConnectionError(error) && accessToken && tokenExpiresAt > Date.now()) {
          scheduleRenewalRetry(error);
          return false;
        }
        const next = handleAuthError(error);
        if (accounts && next === LicenseState.NEEDS_CONNECTION && isRetryableAuthError(error)) scheduleReconnect();
        if (throwOnFailure) throw error;
        return false;
      }
    })();
    renewalPromise = operation;
    try {
      return await operation;
    } finally {
      if (renewalPromise === operation) renewalPromise = null;
    }
  }

  function rememberRetryAfter(error) {
    if (isRetryableAuthError(error) && Number.isSafeInteger(error?.retryAfterMs))
      renewalNotBefore = Math.max(renewalNotBefore, Date.now() + error.retryAfterMs);
  }

  function scheduleRenewalRetry(error) {
    if (disposed) return;
    timers.clearTimeout(renewalTimer);
    const backoff = renewalRetryPolicy.nextDelay();
    if (backoff === null) {
      // Retries exhausted: stop hammering the server and surface the connection state.
      handleAuthError(
        error || new RemoteLicenseError('NETWORK_UNAVAILABLE', '授权服务器暂时不可用。', { retryable: true }),
      );
      return;
    }
    const remaining = Math.max(0, tokenExpiresAt - Date.now());
    const retryDelay = Math.max(
      Number(error?.retryAfterMs) || 0,
      Math.min(Math.max(1, remaining), Math.max(1000, backoff)),
    );
    const generation = lifecycleGeneration;
    function scheduleRetry(delay) {
      renewalTimer = timers.setTimeout(
        () => {
          if (!isLifecycleActive(generation)) return;
          const wait = renewalNotBefore - Date.now();
          if (wait > 0) scheduleRetry(wait);
          else renew().catch(() => {});
        },
        Math.min(MAX_TIMER_DELAY_MS, delay),
      );
      renewalTimer.unref?.();
    }
    scheduleRetry(retryDelay);
  }

  function scheduleSessionMaintenance() {
    if (disposed) return;
    renewalRetryPolicy.reset();
    timers.clearTimeout(renewalTimer);
    timers.clearTimeout(heartbeatTimer);
    const renewDelay = Math.min(
      MAX_TIMER_DELAY_MS,
      Math.max(1, Math.min(30000, (tokenExpiresAt - Date.now()) / 2), tokenExpiresAt - Date.now() - RENEW_EARLY_MS),
    );
    renewalTimer = timers.setTimeout(() => {
      renew().catch(() => {});
    }, renewDelay);
    scheduleHeartbeat();
    renewalTimer.unref?.();
  }

  function scheduleHeartbeat() {
    if (disposed) return;
    const generation = lifecycleGeneration;
    timers.clearTimeout(heartbeatTimer);
    heartbeatTimer = timers.setTimeout(async () => {
      heartbeatTimer = null;
      await heartbeatNow();
      if (isLifecycleActive(generation) && state === LicenseState.AUTHORIZED) scheduleHeartbeat();
    }, Math.min(MAX_TIMER_DELAY_MS, Math.max(HEARTBEAT_INTERVAL_MS, heartbeatNotBefore - Date.now())));
    heartbeatTimer.unref?.();
  }

  async function heartbeatNow() {
    if (disposed) return false;
    if (heartbeatPromise) return heartbeatPromise;
    if (heartbeatNotBefore > Date.now()) return false;
    const generation = lifecycleGeneration;
    const operation = (async () => {
      if (state !== LicenseState.AUTHORIZED || !accessToken) return false;
      try {
        await withAuthorizedToken((token) => remote.heartbeat(token));
        return true;
      } catch (error) {
        if (isLifecycleActive(generation) && isRetryableAuthError(error) && Number.isSafeInteger(error?.retryAfterMs))
          heartbeatNotBefore = Date.now() + error.retryAfterMs;
        return false;
      }
    })();
    heartbeatPromise = operation;
    try {
      return await operation;
    } finally {
      if (heartbeatPromise === operation) heartbeatPromise = null;
    }
  }

  async function resume() {
    if (disposed) return false;
    accounts?.flushRevocations();
    if (renewalPromise) await renewalPromise.catch(() => false);
    if (disposed) return false;
    if (renewalNotBefore > Date.now()) {
      getState();
      return false;
    }
    if (heartbeatNotBefore > Date.now() && getState() === LicenseState.AUTHORIZED) return false;
    timers.clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
    if (state === LicenseState.NEEDS_CONNECTION) return bootstrap({ allowTakeover: false });
    if (state !== LicenseState.AUTHORIZED) return false;
    const generation = lifecycleGeneration;
    const result = await heartbeatNow();
    if (isLifecycleActive(generation) && state === LicenseState.AUTHORIZED) scheduleHeartbeat();
    return result;
  }

  function clearSession() {
    lifecycleGeneration += 1;
    if (accessToken || profile) authorizationEpoch += 1;
    accessToken = '';
    tokenExpiresAt = 0;
    profile = null;
    timers.clearTimeout(renewalTimer);
    timers.clearTimeout(heartbeatTimer);
    renewalTimer = null;
    heartbeatTimer = null;
    heartbeatNotBefore = 0;
    renewalPromise = null;
    heartbeatPromise = null;
  }

  function isLifecycleActive(generation) {
    return !disposed && generation === lifecycleGeneration;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    accounts?.dispose();
    clearSession();
    listeners.clear();
  }

  const operations = createLicenseOperations({
    remote,
    getAuthorizationGeneration: () => lifecycleGeneration,
    withAuthorizedToken,
    withAuthorizedSecret: (operation, signal) => withAuthorizedToken(operation, { sanitize: false, signal }),
    isDisposed: () => disposed,
    getOverlayOwner: () => JSON.stringify([identity?.streamerId, identity?.deviceId]),
    setProfile: (value) => {
      profile = value;
    },
    getSnapshot,
  });

  return {
    LicenseState,
    getState,
    isAuthorized,
    getSnapshot,
    getAuthorizationEpoch,
    getAuthorizationGeneration: () => lifecycleGeneration,
    getCloudSyncIdentity: () =>
      identity && (!accounts || isAuthorized()) ? { streamerId: identity.streamerId, accountName: identity.accountName } : null,
    onStateChanged,
    bootstrap,
    activate,
    ...(accounts && {
      login: accounts.login,
      listAccounts: accounts.listAccounts,
      getSavedPassword: accounts.getSavedPassword,
      forgetAccount: accounts.forgetAccount,
      logout: accounts.logout,
      canLogoutOffline: () => getState() === LicenseState.NEEDS_CONNECTION && Boolean(options.accountRegistry.activeEntry()),
      openAccountSwitcher: accounts.openAccountSwitcher,
      cancelAccountSwitch: accounts.cancelAccountSwitch,
      cancelCandidate: accounts.cancelCandidate,
    }),
    retry,
    ensureAuthorized,
    getAccessToken,
    getRemoteBaseUrl,
    ...operations,
    resume,
    dispose,
  };
}

module.exports = {
  LicenseState,
  createLicenseManager,
  parseExpiresIn,
  resolveTokenExpiresAt,
  mapSongForSync,
};
