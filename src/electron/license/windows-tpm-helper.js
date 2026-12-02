'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function failure(code) {
  return Object.assign(new Error(code), { code });
}

async function invokeSignedHelper(...request) {
  if (process.type !== 'browser' || !process.versions.electron) throw failure('DEVICE_TPM_HELPER_UNAVAILABLE');
  if (process.platform !== 'win32') throw failure('DEVICE_HARDWARE_UNSUPPORTED');
  if (!require('electron').app.isPackaged || process.arch !== 'x64') throw failure('DEVICE_TPM_HELPER_UNAVAILABLE');
  let manifest;
  let powershell;
  let bootstrap;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'windows-tpm-release.json'), 'utf8'));
    bootstrap = fs.readFileSync(path.join(__dirname, 'windows-tpm-bootstrap.ps1'), 'utf8');
    // Resolve the kernel's SystemRoot link, independent of PATH and environment overrides.
    powershell = require('original-fs').realpathSync.native(
      String.raw`\\?\GLOBALROOT\SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe`,
    );
  } catch (error) {
    throw failure(error.code === 'ENOENT' ? 'DEVICE_TPM_HELPER_UNAVAILABLE' : 'DEVICE_TPM_HELPER_UNTRUSTED');
  }
  if (![manifest?.signerSha256, manifest?.helperSha256].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)))
    throw failure('DEVICE_TPM_HELPER_UNTRUSTED');
  const helper = path.join(process.resourcesPath, 'app.asar.unpacked', 'windows-tpm', 'Lira.WindowsTpm.dll');
  const systemRoot = path.resolve(path.dirname(powershell), '../../..');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', bootstrap];
  return new Promise((resolve, reject) => {
    // Keep user module paths and CLR profiling/startup variables out of the broker.
    const child = execFile(powershell, args, {
      cwd: path.dirname(powershell), windowsHide: true, timeout: 30000, maxBuffer: 32768,
      env: { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: path.join(systemRoot, 'System32') },
    }, (error, stdout) => {
      if (error) return reject(failure(error.killed ? 'DEVICE_KEY_BUSY' : 'DEVICE_TPM_HELPER_UNAVAILABLE'));
      const line = stdout.trim();
      if (/^ERR DEVICE_[A-Z_]{1,48}$/.test(line)) return reject(failure(line.slice(4)));
      if (!/^OK [a-zA-Z0-9+/=]+(?: [a-zA-Z0-9+/=]+)*$/.test(line))
        return reject(failure('DEVICE_TPM_HELPER_UNTRUSTED'));
      resolve(line.slice(3).split(' '));
    });
    child.stdin.on('error', () => {}); // Early exit is reported by execFile.
    child.stdin.end([process.execPath, helper, manifest.signerSha256, manifest.helperSha256,
      request.join(' '), ''].join('\n'), 'utf8');
  });
}

module.exports = { invokeSignedHelper, failure };
