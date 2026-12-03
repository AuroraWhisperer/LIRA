'use strict';

const crypto = require('node:crypto');

const PROTOCOL_VERSION = 2;

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function normalizeActivationCode(code) {
  return String(code || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function normalizeAccountName(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}

function normalizePublicKeyPem(value) {
  return String(value || '').trim();
}

function accountNameError(name) {
  if (name.length < 2 || name.length > 32) return 'ACCOUNT_NAME_LENGTH';
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name) ? null : 'ACCOUNT_NAME_INVALID';
}

function validateActivationInput(input = {}) {
  const accountName = normalizeAccountName(input.accountName);
  const password = String(input.password || '');
  const activationCode = String(input.activationCode || '').trim();

  const nameError = accountNameError(accountName);
  if (nameError) return { ok: false, error: nameError };
  // The server distinguishes a new password from an existing account credential.
  if (!password) return { ok: false, error: 'PASSWORD_TOO_SHORT' };
  if (!activationCode || normalizeActivationCode(activationCode).length < 4)
    return { ok: false, error: 'ACTIVATION_CODE_INVALID' };
  return { ok: true, accountName, password, activationCode };
}

function validateLoginInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => !['accountName', 'password', 'activationCode', 'remember', 'savePassword', 'intent'].includes(key)) ||
    typeof input.accountName !== 'string' || input.accountName.length > 64 ||
    (input.password !== undefined && typeof input.password !== 'string') ||
    (input.activationCode !== undefined && typeof input.activationCode !== 'string') ||
    (input.remember !== undefined && typeof input.remember !== 'boolean') ||
    (input.savePassword !== undefined && typeof input.savePassword !== 'boolean') ||
    (input.intent !== undefined && input.intent !== 'recover_device')) return { ok: false, error: 'LOGIN_INPUT_INVALID' };
  const accountName = normalizeAccountName(input.accountName);
  const password = input.password || '';
  const activationCode = (input.activationCode || '').trim();
  if (password.length > 256) return { ok: false, error: 'PASSWORD_TOO_LONG' };
  if ((input.activationCode || '').length > 256) return { ok: false, error: 'ACTIVATION_CODE_INVALID' };
  const nameError = accountNameError(accountName);
  if (nameError) return { ok: false, error: nameError };
  if (input.intent && (!password || !activationCode)) return { ok: false, error: 'LOGIN_INPUT_INVALID' };
  if (!password && (activationCode || input.remember || input.savePassword !== undefined)) return { ok: false, error: 'LOGIN_INPUT_INVALID' };
  return { ok: true, accountName, password, activationCode, remember: input.remember === true,
    savePassword: input.savePassword, intent: input.intent };
}

function normalizeFingerprint(fingerprint = {}) {
  const version = Number(fingerprint.version) || 1;
  return {
    version,
    machineGuidHash: normalizeHash(fingerprint.machineGuidHash),
    smbiosUuidHash: normalizeHash(fingerprint.smbiosUuidHash),
    systemDriveHash: normalizeHash(fingerprint.systemDriveHash),
  };
}

function normalizeHash(value) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase();
  return /^[a-f0-9]{64}$/.test(normalized) ? normalized : '';
}

function countFingerprintValues(fingerprint) {
  const value = normalizeFingerprint(fingerprint);
  return ['machineGuidHash', 'smbiosUuidHash', 'systemDriveHash'].filter((key) => Boolean(value[key])).length;
}

function buildFingerprintDigest(fingerprint) {
  const value = normalizeFingerprint(fingerprint);
  return sha256(
    [
      `v=${value.version}`,
      `machineGuid=${value.machineGuidHash || '-'}`,
      `smbiosUuid=${value.smbiosUuidHash || '-'}`,
      `systemDrive=${value.systemDriveHash || '-'}`,
    ].join('\n'),
  );
}

function buildActivationPayload(input = {}) {
  const accountName = normalizeAccountName(input.accountName);
  const fingerprint = normalizeFingerprint(input.fingerprint);
  return [
    'LIRA_DEVICE_ACTIVATION_V2',
    `protocolVersion=${PROTOCOL_VERSION}`,
    `activationCodeSha256=${sha256(normalizeActivationCode(input.activationCode))}`,
    `deviceName=${String(input.deviceName || '')
      .trim()
      .slice(0, 100)}`,
    `platform=${String(input.platform || '')
      .trim()
      .slice(0, 40)}`,
    `appVersion=${String(input.appVersion || '')
      .trim()
      .slice(0, 40)}`,
    `buildId=${String(input.buildId || '')
      .trim()
      .slice(0, 120)}`,
    `keyProtection=${String(input.keyProtection || '')
      .trim()
      .toLowerCase()
      .slice(0, 20)}`,
    `publicKeySha256=${sha256(normalizePublicKeyPem(input.publicKeyPem))}`,
    `fingerprintSha256=${buildFingerprintDigest(fingerprint)}`,
    `accountName=${accountName.slice(0, 32)}`,
    `accountPasswordSha256=${sha256(String(input.password || ''))}`,
  ].join('\n');
}

function buildAuthPayload(input = {}) {
  const fingerprint = normalizeFingerprint(input.fingerprint);
  return [
    'LIRA_DEVICE_AUTH_V2',
    `protocolVersion=${PROTOCOL_VERSION}`,
    `deviceId=${String(input.deviceId || '')
      .trim()
      .slice(0, 128)}`,
    `challengeId=${String(input.challengeId || '')
      .trim()
      .slice(0, 128)}`,
    `nonce=${String(input.nonce || '')
      .trim()
      .slice(0, 256)}`,
    `runtimeId=${String(input.runtimeId || '')
      .trim()
      .slice(0, 128)}`,
    `appVersion=${String(input.appVersion || '')
      .trim()
      .slice(0, 40)}`,
    `buildId=${String(input.buildId || '')
      .trim()
      .slice(0, 120)}`,
    `integrityStatus=${String(input.integrityStatus || '')
      .trim()
      .toLowerCase()
      .slice(0, 20)}`,
    `fingerprintSha256=${buildFingerprintDigest(fingerprint)}`,
    `virtualization=${input.virtualization ? 1 : 0}`,
  ].join('\n');
}

function signPayload(payload, privateKeyPem) {
  return crypto.sign('sha256', Buffer.from(String(payload), 'utf8'), privateKeyPem).toString('base64');
}

module.exports = {
  PROTOCOL_VERSION,
  sha256,
  normalizeActivationCode,
  normalizeAccountName,
  validateActivationInput,
  validateLoginInput,
  normalizeFingerprint,
  countFingerprintValues,
  buildFingerprintDigest,
  buildActivationPayload,
  buildAuthPayload,
  signPayload,
};
