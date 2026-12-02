'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { createWindowsTpmAdapter } = require('../../src/electron/license/windows-tpm');
const { credentialInput, certification } = require('../../src/electron/license/windows-tpm-evidence');
const { invokeSignedHelper } = require('../../src/electron/license/windows-tpm-helper');

const scope = { origin: 'https://EXAMPLE.test:443/', accountName: ' Test-1 ' };
const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const modulus = Buffer.from(pair.publicKey.export({ format: 'jwk' }).n, 'base64url').toString('base64');

test('lookup is read-only, scoped to the normalized origin and account, and only absence returns null', async () => {
  const calls = [];
  const adapter = createWindowsTpmAdapter(async (...args) => {
    calls.push(args);
    if (calls.length > 3) throw Object.assign(new Error(), { code: 'DEVICE_KEY_ACCESS_DENIED' });
    return ['missing'];
  });
  assert.equal(await adapter.openExisting(scope), null);
  assert.equal(await adapter.openExisting({ ...scope, origin: 'https://other.test' }), null);
  assert.equal(await adapter.openExisting({ ...scope, accountName: 'test-2' }), null);
  const name = `LIRA.Login.v1.${crypto.hash('sha256', 'https://example.test\ntest-1')}`;
  assert.deepEqual(calls[0], ['open', name]);
  assert.equal(new Set(calls.map(([, keyName]) => keyName)).size, 3);
  await assert.rejects(adapter.openExisting(scope), { code: 'DEVICE_KEY_ACCESS_DENIED' });
  await assert.rejects(adapter.openExisting({ ...scope, origin: 'https://user@example.test' }), {
    code: 'DEVICE_KEY_SCOPE_INVALID',
  });
  assert.equal(calls.length, 4);
});

test('canonical text is hashed once and the signing response must match the opened RSA public key', async () => {
  const canonical = 'LIRA_DEVICE_AUTH_V2\nnonce=本次挑战';
  let corrupt = false;
  const adapter = createWindowsTpmAdapter(async (op, name, expected, digest) => {
    if (op === 'open') return [modulus];
    assert.equal(op, 'sign');
    assert.equal(expected, modulus);
    assert.equal(digest, crypto.hash('sha256', Buffer.from(canonical), 'base64'));
    const signature = crypto.sign('sha256', Buffer.from(corrupt ? 'different' : canonical), pair.privateKey);
    return [signature.toString('base64')];
  });
  const key = await adapter.openExisting(scope);
  assert.equal(key.keyId, crypto.hash('sha256', pair.publicKey.export({ type: 'spki', format: 'der' })));
  const signature = await key.sign(canonical);
  assert.ok(crypto.verify('sha256', Buffer.from(canonical), key.publicKeyPem, Buffer.from(signature, 'base64')));
  corrupt = true;
  await assert.rejects(key.signCanonical(canonical), { code: 'DEVICE_KEY_MISMATCH' });
});

test('enrollment refuses an unavailable evidence capability and never retries with another provider', async () => {
  const calls = [];
  const adapter = createWindowsTpmAdapter(async (op) => {
    calls.push(op);
    throw Object.assign(new Error(), { code: 'DEVICE_ATTESTATION_UNAVAILABLE' });
  });
  await assert.rejects(adapter.prepareEnrollment(scope), { code: 'DEVICE_ATTESTATION_UNAVAILABLE' });
  assert.deepEqual(calls, ['prepare']);
});

test('the production helper refuses an ordinary Node process before any TPM access', async () => {
  await assert.rejects(invokeSignedHelper('open', 'unused'), { code: 'DEVICE_TPM_HELPER_UNAVAILABLE' });
});

test('the Windows broker rejects unsigned bytes even when their release digest matches', {
  skip: process.platform !== 'win32',
}, () => {
  const tmp = path.resolve(__dirname, '../../tmp');
  fs.mkdirSync(tmp, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmp, 'windows-tpm-trust-'));
  const dll = path.join(dir, '测试.dll');
  try {
    fs.writeFileSync(dll, 'Unsigned synthetic file');
    const script = fs.readFileSync(path.resolve(__dirname, '../../src/electron/license/windows-tpm-bootstrap.ps1'), 'utf8');
    const exe = fs.realpathSync.native(String.raw`\\?\GLOBALROOT\SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe`);
    const pin = '0'.repeat(64);
    const digest = crypto.hash('sha256', fs.readFileSync(dll));
    const result = execFileSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 10000, input: [dll, dll, pin, digest, 'invalid', ''].join('\n'), encoding: 'utf8',
    });
    assert.equal(result.trim(), 'ERR DEVICE_TPM_HELPER_UNTRUSTED');
  } finally {
    fs.rmSync(dll, { force: true });
    fs.rmdirSync(dir);
  }
});

test('credential input retains both TPM2B sizes and rejects malformed values before native activation', () => {
  const blob = Buffer.alloc(70, 1);
  blob.writeUInt16BE(68);
  blob.writeUInt16BE(32, 2);
  const encrypted = Buffer.alloc(258, 2);
  encrypted.writeUInt16BE(256);
  const start = {
    nonce: Buffer.alloc(32).toString('base64'),
    credentialBlob: blob.toString('base64'), encryptedSecret: encrypted.toString('base64'),
  };
  assert.deepEqual(Buffer.from(credentialInput(start), 'base64'), Buffer.concat([blob, encrypted]));
  encrypted.writeUInt16BE(255);
  assert.throws(() => credentialInput({ ...start, encryptedSecret: encrypted.toString('base64') }), {
    code: 'DEVICE_ATTESTATION_INVALID',
  });
});

test('Windows claim translation binds the opened public key, certified Name, AK signature and server nonce', () => {
  // Software-only serialization fixture. It never passes through a production trust provider.
  const ak = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = Buffer.concat([Buffer.from('0001000b00040072000000100014000b0800000000000100', 'hex'),
    Buffer.from(modulus, 'base64')]);
  const nonce = crypto.randomBytes(32);
  const name = crypto.createHash('sha256').update(pub).digest();
  const info = Buffer.concat([Buffer.from('ff54434780170022000b', 'hex'), Buffer.alloc(32),
    Buffer.from([0, 32]), nonce, Buffer.alloc(25), Buffer.from('0022000b', 'hex'), name,
    Buffer.from('0022000b', 'hex'), Buffer.alloc(32)]);
  const signature = crypto.sign('sha256', info, ak.privateKey);
  const header = Buffer.alloc(24);
  [0x4b415741, 1, 24, info.length, signature.length, pub.length].forEach((v, i) => header.writeUInt32LE(v, 4 * i));
  const claim = Buffer.concat([header, info, signature, pub]);
  const encode = (expected = nonce) => certification({ akKey: ak.publicKey }, pair.publicKey,
    expected.toString('base64'), claim.toString('base64'), Buffer.alloc(32).toString('base64'));
  const proof = encode();
  assert.deepEqual(Buffer.from(proof.certifySignature, 'base64'), Buffer.concat([Buffer.from('0014000b0100', 'hex'), signature]));
  assert.deepEqual(Buffer.from(proof.signingPublic, 'base64'), pub);
  assert.throws(() => encode(Buffer.alloc(32)), { code: 'DEVICE_ATTESTATION_INVALID' });
  claim[24 + info.length] ^= 1;
  assert.throws(() => encode(), { code: 'DEVICE_ATTESTATION_INVALID' });
});
