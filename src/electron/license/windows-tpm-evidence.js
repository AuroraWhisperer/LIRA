'use strict';

const crypto = require('node:crypto');
const { failure } = require('./windows-tpm-helper');

function requireEvidence(condition) {
  if (!condition) throw failure('DEVICE_ATTESTATION_INVALID');
}

function bytes(value, limit, error = 'DEVICE_ATTESTATION_INVALID') {
  if (typeof value !== 'string' || !value.length || value.length > 4 * Math.ceil(limit / 3)) throw failure(error);
  const buf = Buffer.from(value, 'base64');
  if (buf.length > limit || buf.toString('base64') !== value) throw failure(error);
  return buf;
}

// TPMT_PUBLIC for the agreed RSA-2048 profile. Windows' web-auth claim
// supplies a raw RSA signature. Only encode it as RSASSA/SHA256 for that AK.
function profilePublic(area, restricted) {
  const unavailable = () => { throw failure('DEVICE_ATTESTATION_UNAVAILABLE'); };
  if (area.length < 12 || area.readUInt16BE(0) !== 1 || area.readUInt16BE(2) !== 0x000b) unavailable();
  const attrs = area.readUInt32BE(4);
  const required = 0x00040032; // sign, fixedTPM, fixedParent, sensitiveDataOrigin
  if ((attrs & required) !== required || (attrs & 0x20000) || Boolean(attrs & 0x10000) !== restricted) unavailable();
  let pos = 10 + area.readUInt16BE(8);
  if (pos + 12 > area.length || area.readUInt16BE(pos) !== 0x0010) unavailable();
  const scheme = area.readUInt16BE(pos + 2);
  pos += 4;
  if (scheme === 0x0014) {
    if (area.readUInt16BE(pos) !== 0x000b) unavailable();
    pos += 2;
  } else if (restricted || scheme !== 0x0010) unavailable();
  if (area.length !== pos + 8 + 256 || area.readUInt16BE(pos) !== 2048 ||
    ![0, 65537].includes(area.readUInt32BE(pos + 2)) || area.readUInt16BE(pos + 6) !== 256) unavailable();
  return crypto.createPublicKey({
    format: 'jwk', key: { kty: 'RSA', e: 'AQAB', n: area.subarray(pos + 8).toString('base64url') },
  });
}

function readMaterial([ekCertificate, akPublic]) {
  const cert = bytes(ekCertificate, 8192);
  try {
    const ek = new crypto.X509Certificate(cert);
    if (!ek.raw.equals(cert) || ek.publicKey.asymmetricKeyType !== 'rsa' ||
      ek.publicKey.asymmetricKeyDetails.modulusLength !== 2048) throw new Error();
  } catch {
    throw failure('DEVICE_ATTESTATION_UNAVAILABLE');
  }
  return { ekCertificate, akPublic, akKey: profilePublic(bytes(akPublic, 1024), true) };
}

function credentialInput(start) {
  requireEvidence(bytes(start?.nonce, 32).length === 32);
  const blob = bytes(start?.credentialBlob, 70);
  const encrypted = bytes(start?.encryptedSecret, 258);
  requireEvidence(blob.length === 70 && blob.readUInt16BE(0) === 68 && blob.readUInt16BE(2) === 32 &&
    encrypted.length === 258 && encrypted.readUInt16BE(0) === 256);
  // PCP takes the two wire TPM2Bs consecutively, including their size fields.
  return Buffer.concat([blob, encrypted]).toString('base64');
}

function certification(material, publicKey, nonce, rawClaim, secret) {
  const claim = bytes(rawClaim, 4096);
  requireEvidence(bytes(secret, 32).length === 32);
  // NCRYPT_PCP_TPM_WEB_AUTHN_ATTESTATION_STATEMENT, Windows SDK ncrypt.h.
  requireEvidence(claim.length >= 24 && claim.readUInt32LE(0) === 0x4b415741 &&
    claim.readUInt32LE(4) === 1 && claim.readUInt32LE(8) === 24);
  const infoLen = claim.readUInt32LE(12);
  const sigLen = claim.readUInt32LE(16);
  const pubLen = claim.readUInt32LE(20);
  requireEvidence(infoLen >= 8 && infoLen <= 1024 && sigLen === 256 && pubLen <= 1024 &&
    24 + infoLen + sigLen + pubLen === claim.length);
  const info = claim.subarray(24, 24 + infoLen);
  const sig = claim.subarray(24 + infoLen, 24 + infoLen + sigLen);
  const pub = claim.subarray(24 + infoLen + sigLen);
  const nonceOffset = 8 + info.readUInt16BE(6); // skip qualifiedSigner
  const nameOffset = nonceOffset + 34 + 25; // nonce TPM2B, TPMS_CLOCK_INFO, firmwareVersion
  requireEvidence(info.readUInt32BE(0) === 0xff544347 && info.readUInt16BE(4) === 0x8017 &&
    nameOffset + 36 <= info.length && info.readUInt16BE(nonceOffset) === 32 &&
    info.subarray(nonceOffset + 2, nonceOffset + 34).equals(bytes(nonce, 32)) &&
    info.readUInt16BE(nameOffset) === 34 && info.readUInt16BE(nameOffset + 2) === 0x000b &&
    info.subarray(nameOffset + 4, nameOffset + 36).equals(crypto.createHash('sha256').update(pub).digest()));
  requireEvidence(profilePublic(pub, false).equals(publicKey) && crypto.verify('sha256', info, material.akKey, sig));
  return {
    ekCertificate: material.ekCertificate, akPublic: material.akPublic, nonce, secret,
    signingPublic: pub.toString('base64'), certifyInfo: info.toString('base64'),
    certifySignature: Buffer.concat([Buffer.from([0, 0x14, 0, 0x0b, 1, 0]), sig]).toString('base64'),
  };
}

module.exports = { bytes, readMaterial, credentialInput, certification };
