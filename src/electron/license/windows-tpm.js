'use strict';

const crypto = require('node:crypto');
const { normalizeRemoteRootOrigin } = require('../../shared/remote-url-policy');
const { normalizeAccountName } = require('./license-protocol');
const { invokeSignedHelper, failure } = require('./windows-tpm-helper');
const { bytes, readMaterial, credentialInput, certification } = require('./windows-tpm-evidence');

function keyName({ origin, accountName } = {}) {
  const server = normalizeRemoteRootOrigin(origin);
  const account = normalizeAccountName(accountName);
  if (!server || typeof accountName !== 'string' || !/^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/.test(account))
    throw failure('DEVICE_KEY_SCOPE_INVALID');
  return `LIRA.Login.v1.${crypto.hash('sha256', `${server}\n${account}`)}`;
}

function createWindowsTpmAdapter(invoke = invokeSignedHelper) {
  async function lookup(scope, enrollment) {
    const name = keyName(scope);
    const result = await invoke(enrollment ? 'prepare' : 'open', name);
    if (!enrollment && result.length === 1 && result[0] === 'missing') return null;
    if (result.length !== (enrollment ? 3 : 1)) throw failure('DEVICE_KEY_CORRUPT');
    const modulus = bytes(result[0], 256, 'DEVICE_KEY_CORRUPT');
    if (modulus.length !== 256 || !(modulus[0] & 128) || !(modulus[255] & 1)) throw failure('DEVICE_KEY_CORRUPT');
    const publicKey = crypto.createPublicKey({
      format: 'jwk', key: { kty: 'RSA', n: modulus.toString('base64url'), e: 'AQAB' },
    });
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
    const keyId = crypto.hash('sha256', publicKey.export({ type: 'spki', format: 'der' }));
    const expected = modulus.toString('base64');
    let material = enrollment ? readMaterial(result.slice(1)) : null;

    async function sign(canonical) {
      if (typeof canonical !== 'string') throw failure('DEVICE_KEY_INPUT_INVALID');
      const message = Buffer.from(canonical, 'utf8');
      const [raw] = await invoke('sign', name, expected, crypto.hash('sha256', message, 'base64'));
      const signature = bytes(raw, 256, 'DEVICE_KEY_CORRUPT');
      if (signature.length !== 256 || !crypto.verify('sha256', message, publicKey, signature))
        throw failure('DEVICE_KEY_MISMATCH');
      return raw;
    }

    async function getEnrollmentMaterial() {
      // Ordinary open/sign never read the EK or create an attestation key.
      if (!material) material = readMaterial(await invoke('material', name, expected));
      return { attestation: { ekCertificate: material.ekCertificate, akPublic: material.akPublic } };
    }

    async function attest(start) {
      if (!material) throw failure('DEVICE_ATTESTATION_UNAVAILABLE');
      const input = credentialInput(start);
      const nonce = start.nonce;
      const [claim, secret] = await invoke('attest', name, expected, nonce, input);
      return certification(material, publicKey, nonce, claim, secret);
    }

    return Object.freeze({ keyId, publicKeyPem, sign, signCanonical: sign, getEnrollmentMaterial, attest });
  }

  const prepareEnrollment = scope => lookup(scope, true);
  return { openExisting: scope => lookup(scope, false), prepareEnrollment, createForEnrollment: prepareEnrollment };
}

module.exports = { createWindowsTpmAdapter };
