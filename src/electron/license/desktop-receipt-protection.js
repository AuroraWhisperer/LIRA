'use strict';

const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

// Only the random receipt key crosses this pipe. Windows binds it to the current user
// and the authorization origin, independently of Chromium's Local State.
const DPAPI = `
$ErrorActionPreference = 'Stop'
try {
  [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
  $action = [Console]::ReadLine()
  $entropy = [Convert]::FromBase64String([Console]::ReadLine())
  $inputBytes = [Convert]::FromBase64String([Console]::ReadLine())
  $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
  if ($action -eq 'wrap') {
    $outputBytes = [Security.Cryptography.ProtectedData]::Protect($inputBytes, $entropy, $scope)
    $check = [Security.Cryptography.ProtectedData]::Unprotect($outputBytes, $entropy, $scope)
    if ([Convert]::ToBase64String($check) -cne [Convert]::ToBase64String($inputBytes)) { exit 1 }
  } else {
    $outputBytes = [Security.Cryptography.ProtectedData]::Unprotect($inputBytes, $entropy, $scope)
  }
  [Console]::Write([Convert]::ToBase64String($outputBytes))
} catch { exit 1 }`;

function protectedKey(action, bytes, entropy) {
  try {
    if (process.platform !== 'win32') throw Error();
    const fs = process.versions.electron ? require('original-fs') : require('node:fs');
    const exe = fs.realpathSync.native(String.raw`\\?\GLOBALROOT\SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe`);
    const systemRoot = path.resolve(path.dirname(exe), '../../..');
    const result = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', DPAPI], {
      input: [action, entropy.toString('base64'), bytes.toString('base64'), ''].join('\n'),
      encoding: 'ascii', windowsHide: true, timeout: 5000, maxBuffer: 8192, cwd: path.dirname(exe),
      env: { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: path.join(systemRoot, 'System32') },
    });
    if (result.status !== 0 || !/^[A-Za-z0-9+/]+=*$/u.test(result.stdout)) throw Error();
    return Buffer.from(result.stdout, 'base64');
  } catch {
    throw Error('RECEIPT_STORAGE_UNAVAILABLE');
  }
}

function createReceiptProtection(origin) {
  const domain = crypto.hash('sha256', `lira-desktop-exact-revocation-v1\0${origin}`, 'buffer');
  let current;

  function prepare() {
    if (current) return;
    const key = crypto.randomBytes(32);
    current = { key, wrapped: protectedKey('wrap', key, domain).toString('base64url') };
  }

  function seal(receipt) {
    prepare();
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', current.key, nonce);
    cipher.setAAD(domain);
    const ciphertext = Buffer.concat([cipher.update(receipt, 'utf8'), cipher.final()]);
    return `dpapi1.${current.wrapped}.${Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64url')}`;
  }

  function open(sealed) {
    const match = /^dpapi1\.([A-Za-z0-9_-]{1,4096})\.([A-Za-z0-9_-]{39,11000})$/u.exec(sealed);
    if (!match) return null;
    try {
      const [, wrapped, body] = match;
      const key = current?.wrapped === wrapped ? current.key : protectedKey('unwrap', Buffer.from(wrapped, 'base64url'), domain);
      const data = Buffer.from(body, 'base64url');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      decipher.setAAD(domain);
      decipher.setAuthTag(data.subarray(12, 28));
      const receipt = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
      current = { key, wrapped };
      return receipt;
    } catch {
      return null; // Leave the ciphertext queued if this Windows user cannot open it.
    }
  }

  return { prepare, seal, open };
}

module.exports = { createReceiptProtection };
