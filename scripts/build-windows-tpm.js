'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const scratch = path.join(root, 'tmp', 'windows-tpm-build');
const dll = path.join(scratch, 'Lira.WindowsTpm.dll');
const systemRoot = String.raw`\\?\GLOBALROOT\SystemRoot`;

function compile() {
  fs.mkdirSync(scratch, { recursive: true });
  const compiler = fs.realpathSync.native(`${systemRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`);
  execFileSync(compiler, ['/nologo', '/noconfig', '/target:library', '/platform:x64', '/optimize+', '/warnaserror+',
    '/reference:System.dll', '/reference:System.Core.dll', `/out:${dll}`,
    ...['Cng.cs', 'DeviceKey.cs', 'Attestation.cs'].map(file => path.join(root, 'native/windows-tpm', file))],
  { windowsHide: true, stdio: 'inherit' });
  return dll;
}

function requiredSignerPin(value) {
  const pin = (value || '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(pin)) throw new Error('Set LIRA_WINDOWS_TPM_SIGNER_SHA256 to the approved signer certificate SHA-256.');
  return pin;
}

function pinnedPublisher(filename, pin) {
  const powershell = fs.realpathSync.native(`${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`);
  const check = `
    $ErrorActionPreference = 'Stop'
    $env:PSModulePath = "$PSHOME\\Modules"
    [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $sig = Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath ([Console]::ReadLine())
    if ($sig.Status -ne 'Valid') { exit 1 }
    [Console]::Write((@{ pin = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($sig.SignerCertificate.RawData)).Replace('-', ''); subject = $sig.SignerCertificate.Subject } | ConvertTo-Json -Compress))
  `;
  const signer = JSON.parse(execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', check],
    { windowsHide: true, timeout: 30000, encoding: 'utf8', input: `${filename}\n` }));
  if (signer.pin?.toLowerCase() !== pin || !signer.subject?.trim()) throw new Error('Unexpected Windows release signer.');
  return signer.subject;
}

async function stageSignedHelper() {
  const pin = requiredSignerPin(process.env.LIRA_WINDOWS_TPM_SIGNER_SHA256);
  compile();
  await require('./sign-windows').default({ path: dll });
  const publisher = pinnedPublisher(dll, pin);
  const manifest = { signerSha256: pin, helperSha256: crypto.hash('sha256', fs.readFileSync(dll)) };
  fs.writeFileSync(path.join(scratch, 'windows-tpm-release.json'), JSON.stringify(manifest));
  return publisher;
}

if (require.main === module) console.log(compile());
module.exports = { stageSignedHelper, requiredSignerPin, pinnedPublisher };
