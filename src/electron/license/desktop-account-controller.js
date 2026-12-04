'use strict';

const { randomUUID } = require('node:crypto');
const { createDesktopAccountLogin, assertSession } = require('./desktop-account-login');
const { requestDeviceAuthentication } = require('./device-authentication');
const { validateLoginInput, normalizeAccountName } = require('./license-protocol');
const { getErrorCode, isRetryableAuthError } = require('./license-response-utils');
const { createRetryPolicy } = require('./retry-policy');
const { MAX_TIMER_DELAY_MS } = require('./license-runtime-policy');
const { resolveTokenExpiresAt } = require('./license-token-utils');

function createDesktopAccountController({ registry, remote, hardware, timers, workspaceOwner, prepareWorkspace, onWorkspaceSelected,
  lock, admit, isAuthorized, ...proof }) {
  if (new URL(remote.baseUrl).origin !== registry.origin || typeof onWorkspaceSelected !== 'function')
    throw Error('ACCOUNT_REGISTRY_CONFIG_INVALID');
  const accountLogin = createDesktopAccountLogin({ registry, remote, hardware, recoverStaged, onDiscard: discard, ...proof });
  let generation = 0;
  let switching = false;
  let handedOff = false;
  let disposed = false;
  let loginNotBefore = 0;
  let revoking = null;
  let revokeTimer = null;
  let revokeAgain = false;
  const revokeRetry = createRetryPolicy();

  function flushRevocations() {
    if (disposed || revokeTimer) return;
    if (revoking) { revokeAgain = true; return; }
    revokeAgain = false;
    revoking = Promise.resolve().then(async () => {
      for (const { sealed, token } of registry.revocations()) {
        if (disposed) return;
        if (!token) continue;
        try {
          const result = await remote.revokeDesktopCredential({ receipt: token });
          if (result?.ok !== true) throw Error('INVALID_RESPONSE');
        } catch (error) {
          if (getErrorCode(error) !== 'INVALID_REVOKE_RECEIPT') {
            if (isRetryableAuthError(error) && !disposed) {
              const delay = revokeRetry.nextDelay();
              if (delay !== null) {
                revokeTimer = timers.setTimeout(() => {
                  revokeTimer = null;
                  flushRevocations();
                }, Math.min(MAX_TIMER_DELAY_MS, Math.max(delay, error.retryAfterMs || 0)));
                revokeTimer.unref?.();
              }
            }
            return;
          }
        }
        if (!disposed) registry.acknowledge(sealed);
      }
      revokeRetry.reset();
    }).catch(() => {
      process.emitWarning('Could not finish processing the protected revocation queue.', { code: 'LIRA_REVOCATION_QUEUE_UNAVAILABLE' });
    }).finally(() => {
      revoking = null;
      if (revokeAgain) flushRevocations();
    });
  }

  function discard(result, previousSessionId) {
    if (!result) return;
    try {
      if (registry.recordRenewal(result)) result = { ...result, sessionRevokeReceipt: undefined };
      registry.discardIssued(result);
    } catch {
      // Never retire a known renewal merely because its local record is unreadable.
      const sessionReceipt = result.sessionId !== previousSessionId && result.sessionRevokeReceipt;
      for (const receipt of [sessionReceipt, result.rememberedGrant?.revokeReceipt]) {
        if (typeof receipt !== 'string' || !receipt || receipt.length > 2048) continue;
        Promise.resolve().then(() => remote.revokeDesktopCredential({ receipt })).catch(() => {
          process.emitWarning('Could not retire a discarded candidate after a storage failure.', { code: 'LIRA_RECEIPT_STORAGE_UNAVAILABLE' });
        });
      }
      return;
    }
    flushRevocations();
  }

  function checkCurrent(isActive) {
    if (!isActive()) throw Error('LOGIN_CONTEXT_CHANGED');
  }

  async function commit(candidate, isActive, restoring = false) {
    const { identity, result, legacy } = candidate;
    const next = { origin: registry.origin, streamerId: identity.streamerId };
    const differentWorkspace = workspaceOwner?.streamerId !== next.streamerId || workspaceOwner?.origin !== next.origin;
    const expiresAt = resolveTokenExpiresAt(result);
    try {
      checkCurrent(isActive);
      assertSession(identity, result);
      const historical = legacy
        ? { ...next, accountName: identity.accountName, deviceId: identity.deviceId, licenseId: identity.licenseId }
        : registry.readVerifiedLegacyIdentity();
      await prepareWorkspace?.({ ...next, accountName: identity.accountName }, historical);
      checkCurrent(isActive);
      if (expiresAt <= Date.now()) throw Error('DEVICE_SESSION_INVALID');
      registry.commit(identity, result, candidate);
      accountLogin.forgetPending(identity.accountName);
    } catch (error) {
      discard(result, candidate.previousSessionId);
      throw error;
    }
    // No await between persisting the selection, closing the old graph and deciding admission.
    if (differentWorkspace) {
      handedOff = true;
      lock();
    }
    switching = false;
    const relaunching = onWorkspaceSelected(next) === true;
    if (relaunching && !handedOff) {
      handedOff = true;
      lock();
    }
    try {
      candidate.complete?.();
    } catch {
      // Selection and consumption of the staged identity are already durable.
      // A leftover encrypted key can be reused in a later administrator-approved enrollment.
      process.emitWarning('Encrypted candidate key retained after account selection.', { code: 'LIRA_ACCOUNT_STAGING_RETAINED' });
    }
    flushRevocations();
    if (handedOff) return { ok: true, step: 'relaunch' };
    admit(identity, { ...result, expiresAt }, restoring);
    return { ok: true, step: 'authorized', state: 'authorized' };
  }

  function restoreSource() {
    if (handedOff || disposed || registry.readStartup().signedOut) return null;
    const entry = registry.activeEntry();
    if (entry) return { identity: entry.identity, entry };
    if (workspaceOwner) return null;
    const identity = registry.automaticLegacyIdentity();
    return identity ? { identity, legacy: true } : null;
  }

  function signer(source) {
    const { identity, entry, staged } = source;
    let privateKeyPem;
    if (identity.keyProtection === 'tpm') {
      registry.prepareReceipts();
    } else {
      if (entry) privateKeyPem = registry.openKey(entry);
      else if (staged) privateKeyPem = staged.keyPair.privateKeyPem;
      else privateKeyPem = registry.legacyKeyStore.loadPrivateKey();
    }
    return accountLogin.signerFor(identity, privateKeyPem, entry?.keyAccountName);
  }

  async function authenticateStored(source, options) {
    const verify = async (identity, keys) => ({
      identity, keys, result: await requestDeviceAuthentication({ ...proof, ...options, ...keys, remote, identity,
        onDiscard: result => discard(result, options.renewalSessionId || source.entry?.sessionId) }),
    });
    if (source.legacy && (!source.identity.keyProtection || source.identity.keyProtection === 'dpapi')) {
      let pending;
      try { pending = registry.legacyKeyStore.loadPendingActivation(); }
      catch {
        // Keep the unreadable root file. The installed key must independently match the original identity.
        pending = null;
      }
      if (pending) {
        const { publicKeyPem, privateKeyPem } = pending.keyPair;
        try { return await verify({ ...source.identity, publicKeyPem, keyProtection: 'dpapi' }, { privateKeyPem }); }
        catch (error) {
          if (getErrorCode(error) !== 'SIGNATURE_INVALID' || error.status !== 401) throw error;
          checkCurrent(options.isActive);
        }
      }
    }
    return verify(source.identity, await signer(source));
  }

  async function verifyStoredDevice(source, isActive, renewalSessionId, requestedName, runtimeId = proof.runtimeId) {
    const { identity, keys, result } = await authenticateStored(source, { isActive, renewalSessionId, runtimeId });
    try {
      checkCurrent(isActive);
      assertSession(identity, result);
      if (renewalSessionId && result.sessionId !== renewalSessionId) throw Error('DEVICE_SESSION_INVALID');
      const profile = source.legacy || result.streamer?.id == null ? await remote.profile(result.accessToken) : result;
      checkCurrent(isActive);
      const name = normalizeAccountName(profile.streamer?.accountName);
      if (profile.streamer?.id !== result.streamerId || !validateLoginInput({ accountName: name }).ok ||
        (requestedName && name !== requestedName)) throw Error('LOGIN_CONTEXT_CHANGED');
      return { identity: { ...identity, accountName: name }, result: { ...result, streamer: profile.streamer },
        keyAccountName: source.entry?.keyAccountName || identity.accountName,
        legacy: source.legacy, privateKeyPem: source.legacy || source.staged ? keys.privateKeyPem : undefined,
        complete: source.staged?.complete, previousSessionId: renewalSessionId || source.entry?.sessionId };
    } catch (error) {
      discard(result, renewalSessionId || source.entry?.sessionId);
      throw error;
    }
  }

  function recoverStaged(identity, isActive) {
    const staged = registry.candidateKeyStore(identity.accountName).loadPendingActivation();
    if (!staged) throw Error('DEVICE_KEY_UNAVAILABLE');
    return verifyStoredDevice({ identity, staged }, isActive, undefined, identity.accountName);
  }

  async function restore(source, lifecycleActive, renewalSessionId) {
    const started = generation;
    const isActive = () => !disposed && !handedOff && started === generation && lifecycleActive();
    const candidate = await verifyStoredDevice(source, isActive, renewalSessionId);
    return commit(candidate, isActive, true);
  }

  async function loginCandidate(input, isActive, registration) {
    const legacy = registry.pendingLegacyIdentity();
    const legacyOnly = input.password && await accountLogin.legacyOnly();
    checkCurrent(isActive);
    if (!input.password || !legacy ||
      normalizeAccountName(legacy.accountName) !== input.accountName ||
      (legacy.keyProtection && legacy.keyProtection !== 'dpapi')) {
      return legacyOnly ? accountLogin.legacyCodeLogin(input, isActive) : accountLogin.login(input, isActive, registration);
    }
    if (legacyOnly || registration || input.intent) {
      if (legacyOnly && (!input.activationCode || input.intent)) return accountLogin.legacyCodeLogin(input, isActive);
      let original;
      try {
        // An admin recovery can replace the server's public key. Establish provenance first,
        // using a distinct runtime so retiring this temporary session cannot revoke the final one.
        original = await verifyStoredDevice({ identity: legacy, legacy: true }, isActive, undefined,
          input.accountName, `lira:${randomUUID()}`);
      } catch (error) {
        const missingOriginal = ['DEVICE_KEY_UNAVAILABLE', 'DEVICE_KEY_CORRUPT', 'DEVICE_NOT_FOUND', 'SIGNATURE_INVALID'];
        if (input.intent !== 'recover_device' || !missingOriginal.includes(getErrorCode(error))) throw error;
        // The server can authorize explicit device recovery after key loss. No historical evidence was established.
      }
      if (original) {
        try {
          checkCurrent(isActive);
          registry.preserveVerifiedLegacy(original.identity);
        } finally {
          discard(original.result);
        }
      }
      checkCurrent(isActive);
      return legacyOnly ? accountLogin.legacyCodeLogin(input, isActive, original) : accountLogin.login(input, isActive, registration);
    }
    const staged = registry.stagedSoftware(input.accountName);
    if ((staged && registry.readVerifiedLegacyIdentity()) ||
        registry.softwareEntry(input.accountName) || registry.hasHardwareBinding(input.accountName)) {
      return accountLogin.login(input, isActive, registration);
    }
    // Complete the pre-upgrade installation's deferred reconnect. The password is checked by the
    // server and the protected profile must belong to this same account and original signed device.
    const start = await remote.loginStart({ accountName: input.accountName, password: input.password, keyId: null, remember: false });
    checkCurrent(isActive);
    if (start.step !== 'code_required' || start.reason !== 'unregistered_key') throw Error('INVALID_RESPONSE');
    registry.noteAccountLogin();
    try {
      return await verifyStoredDevice({ identity: legacy, legacy: true }, isActive, undefined, input.accountName);
    } catch (error) {
      const missingDevice = ['DEVICE_KEY_UNAVAILABLE', 'DEVICE_KEY_CORRUPT', 'DEVICE_NOT_FOUND',
        'SIGNATURE_INVALID', 'DEVICE_FINGERPRINT_MISMATCH'];
      if (!missingDevice.includes(getErrorCode(error))) throw error;
      checkCurrent(isActive);
      if (staged) return recoverStaged(staged, isActive);
      // No verified legacy identity: a fresh code may authorize the device, never the old workspace.
      return accountLogin.codeRequired(input, isActive, null, 'device_changed');
    }
  }

  async function login(input, registration = false) {
    const submitted = ++generation;
    const isActive = () => !disposed && !handedOff && submitted === generation;
    if (!isActive()) return { ok: false, error: 'LOGIN_CONTEXT_CHANGED' };
    const validated = validateLoginInput(input);
    if (!validated.ok) return validated;
    try {
      if (!registration && !validated.intent && isAuthorized()) {
        const current = registry.activeEntry()?.identity;
        if (current?.accountName === validated.accountName && current.streamerId === workspaceOwner?.streamerId &&
            registry.origin === workspaceOwner?.origin) {
          // Return the existing authorization: password issuance would supersede its session before cancellation.
          if (validated.savePassword === false) registry.clearSavedPassword(validated.accountName);
          switching = false;
          return { ok: true, step: 'authorized', state: 'authorized' };
        }
      }
      if (loginNotBefore > Date.now()) return { ok: false, error: 'RATE_LIMITED', retryAfterMs: loginNotBefore - Date.now() };
      const candidate = await loginCandidate(validated, isActive, registration);
      if (!isActive()) {
        discard(candidate?.result, candidate?.previousSessionId);
        throw Error('LOGIN_CONTEXT_CHANGED');
      }
      if (candidate.step === 'code_required') return candidate;
      if (validated.savePassword !== undefined) candidate.passwordToSave = validated.savePassword ? validated.password : null;
      return await commit(candidate, isActive);
    } catch (error) {
      if (!isActive()) return { ok: false, error: 'LOGIN_CONTEXT_CHANGED' };
      const code = getErrorCode(error);
      if (validated.password && code === 'INVALID_CREDENTIALS') registry.clearRejectedPassword(validated.accountName, validated.password);
      if (!validated.password && code === 'REMEMBERED_LOGIN_INVALID') {
        registry.clearRemembered(validated.accountName);
        flushRevocations();
      }
      if (Number.isSafeInteger(error.retryAfterMs)) {
        loginNotBefore = Date.now() + error.retryAfterMs;
        return { ok: false, error: code, retryAfterMs: error.retryAfterMs };
      }
      return { ok: false, error: code };
    }
  }

  async function logout(forget = false) {
    if (disposed || handedOff) return { ok: false, error: 'LOGIN_CONTEXT_CHANGED' };
    const started = ++generation;
    await prepareWorkspace?.(null, registry.readVerifiedLegacyIdentity());
    if (started !== generation || disposed || handedOff) return { ok: false, error: 'LOGIN_CONTEXT_CHANGED' };
    accountLogin.forgetPending(registry.activeEntry()?.identity.accountName);
    registry.signOut(forget);
    switching = false;
    lock();
    handedOff = onWorkspaceSelected(null) === true;
    flushRevocations();
    return handedOff ? { ok: true, step: 'relaunch' } : { ok: true };
  }

  function forgetAccount(input) {
    const checked = validateLoginInput({ accountName: input?.accountName });
    if (!checked.ok) return checked;
    if (disposed || handedOff) return { ok: false, error: 'LOGIN_CONTEXT_CHANGED' };
    if (registry.activeEntry()?.identity.accountName === checked.accountName) return logout(true);
    generation++;
    accountLogin.forgetPending(checked.accountName);
    registry.forget(checked.accountName);
    flushRevocations();
    return { ok: true };
  }

  return {
    restoreSource, restore, signer, flushRevocations, discard, login, logout: () => logout(), forgetAccount,
    listAccounts: () => ({ ok: true, accounts: registry.list(), switching,
      canRememberLogin: accountLogin.canRememberLogin(), canSavePassword: registry.canProtect() }),
    getSavedPassword: name => disposed || handedOff ? null : registry.getSavedPassword(name),
    openAccountSwitcher() {
      if (disposed || handedOff || !isAuthorized()) return { ok: false, error: 'LICENSE_NOT_AUTHORIZED' };
      switching = true;
      return { ok: true };
    },
    cancelAccountSwitch() {
      generation++;
      switching = false;
      return { ok: true };
    },
    cancelCandidate() { generation++; },
    dispose() {
      disposed = true;
      generation++;
      timers.clearTimeout(revokeTimer);
    },
  };
}

module.exports = { createDesktopAccountController };
