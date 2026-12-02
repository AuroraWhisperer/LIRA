$ErrorActionPreference = 'Stop'
try {
  $env:PSModulePath = "$PSHOME\Modules"
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
  $hostExe = [Console]::ReadLine()
  $helper = [Console]::ReadLine()
  $pin = [Console]::ReadLine()
  $digest = [Console]::ReadLine()
  $stream = [IO.File]::Open($helper, 'Open', 'Read', 'Read')
  try {
    $sha = [Security.Cryptography.SHA256]::Create()
    foreach ($file in @($helper, $hostExe)) {
      $sig = Microsoft.PowerShell.Security\Get-AuthenticodeSignature -LiteralPath $file
      if ($sig.Status -ne 'Valid' -or
          [BitConverter]::ToString($sha.ComputeHash($sig.SignerCertificate.RawData)).Replace('-', '') -ne $pin) {
        throw 'signer'
      }
    }
    if ($stream.Length -gt 262144) { throw 'size' }
    $reader = [IO.BinaryReader]::new($stream)
    $image = $reader.ReadBytes([int]$stream.Length)
    if ([BitConverter]::ToString($sha.ComputeHash($image)).Replace('-', '') -ne $digest) { throw 'digest' }
    $assembly = [Reflection.Assembly]::Load($image)
  } finally { $stream.Dispose() }
} catch { [Console]::WriteLine('ERR DEVICE_TPM_HELPER_UNTRUSTED'); exit }

try {
  $request = [Console]::ReadLine().Split(' ')
  $entry = $assembly.GetType('Lira.WindowsTpm.DeviceKey', $true)
  [Console]::WriteLine($entry::Invoke($request))
} catch { [Console]::WriteLine('ERR DEVICE_KEY_UNAVAILABLE') }
