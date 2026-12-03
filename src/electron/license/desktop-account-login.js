'use strict';

const crypto = require('node:crypto');
const { liraWindowsTpm } = require('../../../package.json');
const { requestDeviceActivation, requestDeviceAuthentication } = require('./device-authentication');
const { normalizeAccountName, PROTOCOL_VERSION, validateActivationInput } = require('./license-protocol');
const { RemoteLicenseError } = require('./remote-license-error');
const { getErrorCode } = require('./license-response-utils');
const { resolveTokenExpiresAt } = require('./license-token-utils');
const { createWindowsTpmAdapter } = require('./windows-tpm');

const MAX_REMEMBER_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_ERRORS = new Set([
  'ACTIVATION_CODE_INVALID', 'ACTIVATION_CODE_EXPIRED', 'ACTIVATION_CODE_NOT_USABLE', 'ACCOUNT_NAME_MISMATCH',
  'ACTIVATION_CODE_PURPOSE_MISMATCH', 'PAIRING_CODE_ADMIN_ONLY',
  'LOGIN_CODE_EXPIRED', 'LOGIN_CODE_USED', 'LOGIN_CODE_REVOKED', 'LOGIN_CODE_ACCOUNT_MISMATCH',
]);

function fail(code) {
  throw new RemoteLicenseError(code);
}

function hasPrincipal(value) {
  return Number.isSafeInteger(value?.streamerId) && value.streamerId > 0 &&
    [value.deviceId, value.licenseId].every(id => typeof id === 'string' && id.length > 0 && id.length <= 128);
}

function assertPrincipal(expected, actual) {
  if (!hasPrincipal(expected) || !hasPrincipal(actual) || expected.streamerId !== actual.streamerId ||
    expected.deviceId !== actual.deviceId || expected.licenseId !== actual.licenseId) fail('LOGIN_CONTEXT_CHANGED');
}

function assertSession(identity, result) {
  assertPrincipal(identity, result);
  if (result.protocolVersion !== PROTOCOL_VERSION || typeof result.accessToken !== 'string' || !result.accessToken ||
    typeof result.sessionId !== 'string' || !result.sessionId.trim() || resolveTokenExpiresAt(result) <= Date.now())
    fail('DEVICE_SESSION_INVALID');
}

function publicKeyId(pem) {
  return crypto.createHash('sha256').update(crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' })).digest('hex');
}

function rememberedGrant(result, previousDeadline) {
  const grant = result.rememberedGrant;
  if (!grant) return null;
  const expiresAt = Date.parse(grant.expiresAt);
  if (![grant.grantId, grant.token, grant.revokeReceipt].every(value => typeof value === 'string' && value.length > 0) ||
    !Number.isFinite(expiresAt) || expiresAt <= Date.now()) fail('INVALID_RESPONSE');
  return { ...grant, expiresAt: Math.min(expiresAt, previousDeadline ?? (Date.now() + MAX_REMEMBER_MS)) };
}

function createDesktopAccountLogin({ registry, remote, hardware = liraWindowsTpm === false ? null : createWindowsTpmAdapter(),
  recoverStaged, ...proof }) {
  const softwareEnrollments = new Map();
  const canRememberLogin = () => Boolean(hardware && registry.canProtect());
  async function legacyOnly() {
    if (registry.sawAccountLogin()) return false;
    let declaration;
    try {
      declaration = await remote.getDeviceCapabilities();
    } catch (error) {
      // A server without a declaration can still prove a modern account challenge.
      if (error.status === 404) return false;
      throw error;
    }
    if (declaration?.schemaVersion !== 1 || typeof declaration.newEnrollment !== 'boolean' ||
      typeof declaration.targetedRecovery !== 'boolean') return false;
    if (declaration.accountLogin === 'attested-v1') registry.noteAccountLogin();
    return declaration.accountLogin === 'legacy-only' && !declaration.newEnrollment && !declaration.targetedRecovery &&
      !registry.sawAccountLogin();
  }
  function check(isActive) {
    if (!isActive()) fail('LOGIN_CONTEXT_CHANGED');
  }

  async function openHardware(accountName, requiresOriginalKey) {
    if (!hardware) {
      if (requiresOriginalKey) fail('DEVICE_TPM_HELPER_UNAVAILABLE');
      return { key: null, unsupported: false };
    }
    try {
      const key = await hardware.openExisting({ origin: registry.origin, accountName });
      return { key, unsupported: false };
    } catch (error) {
      if (getErrorCode(error) === 'DEVICE_HARDWARE_UNSUPPORTED') return { key: null, unsupported: true };
      throw error;
    }
  }

  async function signerFor(identity, privateKeyPem, keyAccountName = identity.accountName) {
    if (identity.keyProtection === 'tpm') {
      const { key } = await openHardware(keyAccountName, true);
      if (!key || publicKeyId(key.publicKeyPem) !== publicKeyId(identity.publicKeyPem)) fail('DEVICE_KEY_UNAVAILABLE');
      return { signCanonical: key.signCanonical };
    }
    if ((identity.keyProtection && identity.keyProtection !== 'dpapi') ||
      !privateKeyPem || publicKeyId(privateKeyPem) !== publicKeyId(identity.publicKeyPem)) fail('DEVICE_KEY_UNAVAILABLE');
    return { privateKeyPem };
  }

  async function activate(input, isActive, existingHardware, original) {
    const validated = validateActivationInput(input);
    if (!validated.ok) fail(validated.error);
    const scope = { origin: registry.origin, accountName: validated.accountName };
    const opened = existingHardware || await openHardware(validated.accountName, registry.hasHardwareBinding(validated.accountName));
    check(isActive);
    let pending = original && {
      keyPair: { publicKeyPem: original.identity.publicKeyPem, privateKeyPem: original.privateKeyPem, keyProtection: 'dpapi' },
      stage() {}, complete() {},
    };
    let enrollment = input.intent ? { intent: input.intent } : {};
    if (hardware && !opened.unsupported) {
      let key = opened.key;
      let attestation;
      try {
        key ||= await hardware.createForEnrollment(scope);
        check(isActive);
        if (!key) fail('DEVICE_KEY_UNAVAILABLE');
        ({ attestation } = await key.getEnrollmentMaterial());
        if (!attestation) fail('DEVICE_ATTESTATION_INVALID');
      } catch (error) {
        if (getErrorCode(error) !== 'DEVICE_HARDWARE_UNSUPPORTED') throw error;
        key = null;
      }
      check(isActive);
      if (key) {
        registry.prepareReceipts();
        const start = await remote.enrollmentStart({ accountName: validated.accountName, password: validated.password,
          code: validated.activationCode, keyId: publicKeyId(key.publicKeyPem), attestation });
        registry.noteAccountLogin();
        check(isActive);
        const certification = await key.attest(start);
        check(isActive);
        enrollment = { ...enrollment, enrollmentId: start.enrollmentId, proof: certification };
        pending = { keyPair: { ...key, keyProtection: 'tpm' }, stage() {}, complete() {} };
      }
    }
    if (!pending) {
      if (registry.hasHardwareBinding(validated.accountName)) fail('DEVICE_ORIGINAL_KEY_REQUIRED');
      pending = registry.candidateKeyStore(validated.accountName).prepareActivation();
    }
    const name = validated.accountName;
    const stageSoftware = !original && pending.keyPair.keyProtection === 'dpapi';
    if (stageSoftware) {
      if (softwareEnrollments.has(name)) fail('DEVICE_KEY_BUSY');
      softwareEnrollments.set(name, pending);
    }
    let activation;
    try {
      activation = await requestDeviceActivation({ ...proof, validated, pending, staging: true, enrollment, remote, isActive });
      if (!activation) fail('LOGIN_CONTEXT_CHANGED');
      if (!hasPrincipal(activation.identity) || activation.result.protocolVersion !== PROTOCOL_VERSION ||
        normalizeAccountName(activation.result.streamer?.accountName) !== name ||
        (activation.result.streamer?.id != null && activation.result.streamer.id !== activation.identity.streamerId))
        fail('INVALID_RESPONSE');
      if (stageSoftware) {
        const staged = registry.candidateKeyStore(name).loadPendingActivation();
        if (softwareEnrollments.get(name) !== pending || staged?.keyPair.publicKeyPem !== activation.identity.publicKeyPem)
          fail('LOGIN_CONTEXT_CHANGED');
        registry.stageSoftware(activation.identity);
      }
    } finally {
      if (stageSoftware && softwareEnrollments.get(name) === pending) softwareEnrollments.delete(name);
    }
    check(isActive);
    if (original) assertPrincipal(original.identity, activation.identity);
    if (activation.identity.keyProtection === 'tpm' && input.remember && canRememberLogin()) {
      // Only the password-login challenge can issue a remembered grant. Pin the new binding
      // before signing and never redeem the code a second time.
      return login({ ...input, intent: undefined, activationCode: '' }, isActive, false, activation.identity);
    }
    const result = await requestDeviceAuthentication({
      ...proof, remote, identity: activation.identity, privateKeyPem: activation.keyPair.privateKeyPem,
      signCanonical: activation.keyPair.signCanonical, isActive,
    });
    // The controller also owns a receipt returned just before cancellation.
    return { identity: activation.identity, result, privateKeyPem: activation.keyPair.privateKeyPem,
      complete: pending.complete, replaceRemembered: true, legacy: original?.legacy };
  }

  async function codeRequired(input, isActive, opened, reason, original) {
    const step = { ok: true, step: 'code_required', reason };
    if (!input.activationCode) return step;
    try { return await activate(input, isActive, opened, original); }
    catch (error) {
      if (CODE_ERRORS.has(getErrorCode(error))) return { ...step, codeError: getErrorCode(error) };
      throw error;
    }
  }

  async function legacyCodeLogin(input, isActive, original) {
    if (!input.password) fail('PASSWORD_REQUIRED');
    if (input.intent) fail('DEVICE_RECOVERY_REQUIRED');
    const staged = !original && registry.stagedSoftware(input.accountName);
    if (staged) {
      let start;
      try {
        start = await remote.loginStart({ accountName: input.accountName, password: input.password, keyId: null, remember: false });
      } catch (error) {
        check(isActive);
        if (error.status !== 404) throw error;
        return codeRequired(input, isActive, { unsupported: true }, 'legacy_server');
      }
      check(isActive);
      if (start?.step !== 'code_required' || start.reason !== 'unregistered_key') fail('INVALID_RESPONSE');
      return recoverStaged(staged, isActive);
    }
    return codeRequired(input, isActive, { unsupported: true }, 'legacy_server', original);
  }

  async function startPasswordLogin(request, software, isActive) {
    if (!software) return remote.loginStart(request);
    try {
      return await remote.loginStart({ ...request, deviceId: software.identity.deviceId });
    } catch (error) {
      // Previous servers reject the new device selector before checking credentials.
      if (error.status !== 400 || getErrorCode(error) !== 'INVALID_LOGIN_REQUEST') throw error;
      check(isActive);
      const start = await remote.loginStart({ ...request, keyId: null });
      if (start?.step !== 'code_required' || start.reason !== 'unregistered_key') fail('INVALID_RESPONSE');
      return start;
    }
  }

  async function login(input, isActive, registration, enrolledIdentity) {
    if (registration || input.intent === 'recover_device') return activate(input, isActive);
    const { accountName, password } = input;
    const remembered = password ? null : registry.getRemembered(accountName);
    if (!password && !remembered) fail('PASSWORD_REQUIRED');
    const software = password && !enrolledIdentity ? registry.softwareEntry(accountName) : null;
    const keyAccountName = enrolledIdentity ? accountName : registry.keyAccountName(accountName);
    const opened = software ? null : await openHardware(keyAccountName, Boolean(remembered) || registry.hasHardwareBinding(accountName));
    check(isActive);
    const key = opened?.key;
    const publicKeyPem = software?.identity.publicKeyPem || key?.publicKeyPem;
    const keyId = publicKeyPem ? publicKeyId(publicKeyPem) : null;
    if (remembered && !key) fail(opened.unsupported ? 'DEVICE_HARDWARE_UNSUPPORTED' : 'DEVICE_KEY_MISSING');
    if (remembered && keyId !== publicKeyId(remembered.identity.publicKeyPem)) fail('DEVICE_KEY_MISMATCH');
    const remember = !software && input.remember && canRememberLogin();
    for (let attempt = 0; ; attempt++) {
      const start = remembered
        ? await remote.rememberedStart({ accountName, keyId, grantId: remembered.grantId, token: remembered.secret })
        : await startPasswordLogin({ accountName, password, keyId, remember }, software, isActive);
      check(isActive);
      if (!remembered && start.step === 'code_required' && start.reason === 'unregistered_key') {
        if (enrolledIdentity) fail('LOGIN_CONTEXT_CHANGED');
        registry.noteAccountLogin();
        const staged = registry.stagedSoftware(accountName);
        if (staged) return recoverStaged(staged, isActive);
        return codeRequired(input, isActive, opened, opened?.unsupported ? 'hardware_unsupported' : start.reason);
      }
      if (!publicKeyPem || start.step !== 'challenge' || !hasPrincipal(start) ||
        start.challenge?.protocolVersion !== PROTOCOL_VERSION || typeof start.challenge.challengeId !== 'string' ||
        !start.challenge.challengeId || typeof start.challenge.nonce !== 'string' || !start.challenge.nonce) fail('INVALID_RESPONSE');
      const original = software?.identity || remembered?.identity || enrolledIdentity;
      if (original) assertPrincipal(original, start);
      registry.noteAccountLogin();
      const { deviceId, licenseId, streamerId } = start;
      const identity = software?.identity || { accountName, deviceId, licenseId, streamerId, keyProtection: 'tpm', publicKeyPem };
      registry.prepareReceipts();
      let result;
      try {
        const signer = software ? await signerFor(identity, registry.openKey(software)) : { signCanonical: key.signCanonical };
        result = await requestDeviceAuthentication({ ...proof, remote, identity, ...signer,
          isActive, loginChallenge: start.challenge, verifyLogin: remembered ? remote.rememberedVerify : remote.loginVerify });
      } catch (error) {
        check(isActive);
        if (!remembered && !enrolledIdentity && getErrorCode(error) === 'DEVICE_FINGERPRINT_MISMATCH')
          return codeRequired(input, isActive, opened, 'device_changed');
        if (software && getErrorCode(error) === 'DEVICE_KEY_UNAVAILABLE')
          return codeRequired(input, isActive, opened, 'unregistered_key');
        if (attempt === 0 && ['CHALLENGE_EXPIRED', 'CHALLENGE_ALREADY_USED'].includes(getErrorCode(error))) continue;
        throw error;
      }
      try {
        check(isActive);
        return { identity, result, keyAccountName, replaceRemembered: true,
          remembered: (remember || remembered) && rememberedGrant(result, remembered?.expiresAt) };
      } catch (error) {
        proof.onDiscard?.(result);
        throw error;
      }
    }
  }

  return { login, signerFor, legacyOnly, legacyCodeLogin, codeRequired, canRememberLogin, forgetPending: name => softwareEnrollments.delete(name) };
}

module.exports = { assertSession, createDesktopAccountLogin };
