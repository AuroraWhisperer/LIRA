'use strict';

const os = require('node:os');
const {
  PROTOCOL_VERSION,
  normalizeFingerprint,
  countFingerprintValues,
  buildActivationPayload,
  buildAuthPayload,
  signPayload,
} = require('./license-protocol');
const { RemoteLicenseError } = require('./remote-license-error');
const { getErrorCode } = require('./license-response-utils');

const RETRY_CHALLENGE_CODES = new Set([
  'CHALLENGE_EXPIRED',
  'CHALLENGE_NOT_FOUND',
  'CHALLENGE_ALREADY_USED',
  'CHALLENGE_MISMATCH',
]);

async function requestDeviceActivation(options = {}) {
  const pending = options.pending || options.keyStore.prepareActivation();
  const { keyPair } = pending;

  const proof = await collectDeviceProof(options);
  if (!proof || !options.isActive()) return null;
  const { fingerprint, build } = proof;
  const deviceName = String(options.deviceName || os.hostname())
    .trim()
    .slice(0, 100);
  const platform = `${process.platform}-${process.arch}`.slice(0, 40);
  const canonical = buildActivationPayload({
    ...options.validated,
    deviceName,
    platform,
    appVersion: build.appVersion,
    buildId: build.buildId,
    keyProtection: keyPair.keyProtection,
    publicKeyPem: keyPair.publicKeyPem,
    fingerprint,
  });
  pending.stage();
  const activationSignature = keyPair.signCanonical
    ? await keyPair.signCanonical(canonical) : signPayload(canonical, keyPair.privateKeyPem);
  if (!options.isActive()) return null;
  const result = await options.remote.activate({
    protocolVersion: PROTOCOL_VERSION,
    code: options.validated.activationCode,
    accountName: options.validated.accountName,
    password: options.validated.password,
    deviceName,
    platform,
    appVersion: build.appVersion,
    buildId: build.buildId,
    publicKey: keyPair.publicKeyPem,
    activationSignature,
    keyProtection: keyPair.keyProtection,
    integrityStatus: build.integrityStatus,
    fingerprint,
    ...options.enrollment,
  });
  // A staged caller owns an already redeemed enrollment, even if its UI was cancelled.
  if (!options.staging && !options.isActive()) return null;
  if (!result?.deviceId)
    throw new RemoteLicenseError('INVALID_RESPONSE', undefined, { retryable: true });

  if (!options.staging) pending.commit();
  return {
    keyPair,
    result,
    complete: pending.complete,
    identity: {
      deviceId: result.deviceId,
      licenseId: result.licenseId,
      streamerId: result.streamerId,
      accountName: options.validated.accountName,
      subdomain: result.streamer?.subdomain || options.validated.accountName,
      publicKeyPem: keyPair.publicKeyPem,
      keyProtection: keyPair.keyProtection,
      deviceName,
      createdAt: new Date().toISOString(),
    },
  };
}

async function collectDeviceProof({ fingerprintProvider, buildInfoProvider, isActive }) {
  const [rawFingerprint, build] = await Promise.all([fingerprintProvider.collect(), buildInfoProvider()]);
  if (!isActive()) return null;
  const fingerprint = normalizeFingerprint(rawFingerprint);
  if (countFingerprintValues(fingerprint) < 2)
    throw new RemoteLicenseError('FINGERPRINT_UNAVAILABLE', '无法读取足够的设备标识，暂时无法完成绑定。');

  return { fingerprint, build };
}

async function requestDeviceAuthentication({
  identity, privateKeyPem, runtimeId, renewalSessionId, virtualization,
  remote, fingerprintProvider, buildInfoProvider, isActive, attempt = 0,
  signCanonical, loginChallenge, verifyLogin, onDiscard,
}) {
  if (!isActive()) return null;
  const proof = await collectDeviceProof({ fingerprintProvider, buildInfoProvider, isActive });
  if (!proof || !isActive()) return null;
  const { fingerprint, build } = proof;
  const challenge = loginChallenge || await remote.challenge({
    deviceId: identity.deviceId,
  });
  if (!isActive()) return null;
  const canonical = buildAuthPayload({
    protocolVersion: PROTOCOL_VERSION,
    deviceId: identity.deviceId,
    challengeId: challenge.challengeId,
    nonce: challenge.nonce,
    runtimeId,
    appVersion: build.appVersion,
    buildId: build.buildId,
    integrityStatus: build.integrityStatus,
    fingerprint,
    virtualization: Boolean(virtualization),
  });
  let result;
  try {
    const signature = signCanonical ? await signCanonical(canonical) : signPayload(canonical, privateKeyPem);
    if (!isActive()) return null;
    result = await (verifyLogin || remote.verify)({
      protocolVersion: PROTOCOL_VERSION,
      deviceId: identity.deviceId,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      signature,
      runtimeId,
      appVersion: build.appVersion,
      buildId: build.buildId,
      integrityStatus: build.integrityStatus,
      fingerprint,
      environment: { virtualization: Boolean(virtualization) },
      ...(renewalSessionId ? { renewalSessionId } : {}),
    });
  } catch (error) {
    if (!loginChallenge && RETRY_CHALLENGE_CODES.has(getErrorCode(error)) && attempt < 1) {
      return requestDeviceAuthentication({
        identity, privateKeyPem, runtimeId, renewalSessionId, virtualization,
        remote, fingerprintProvider, buildInfoProvider, isActive, signCanonical, onDiscard, attempt: attempt + 1,
      });
    }
    throw error;
  }
  if (isActive()) return result;
  onDiscard?.(result);
  return null;
}

function createDeviceAuthEndpoints({ request }) {
  return {
    getDeviceCapabilities: () => request('GET', '/api/device/capabilities', undefined, undefined, { expectedStatus: 200, maxResponseBytes: 4096 }),
    activate: (body) => request('POST', '/api/device/activate', body),
    challenge: (body) => request('POST', '/api/device/challenge', body),
    verify: (body) => request('POST', '/api/device/verify', body),
    heartbeat: (token) => request('POST', '/api/device/heartbeat', {}, token),
    loginStart: body => request('POST', '/api/device/login/start', body),
    loginVerify: body => request('POST', '/api/device/login/verify', body),
    rememberedStart: body => request('POST', '/api/device/login/remembered/start', body),
    rememberedVerify: body => request('POST', '/api/device/login/remembered/verify', body),
    enrollmentStart: body => request('POST', '/api/device/key-enrollment/start', body),
    revokeDesktopCredential: body => request('POST', '/api/device/login/revoke', body),
  };
}

module.exports = { requestDeviceActivation, requestDeviceAuthentication, createDeviceAuthEndpoints };
