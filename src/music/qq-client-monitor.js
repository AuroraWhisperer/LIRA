'use strict';

const { spawn: spawnProcess } = require('node:child_process');
const { QQ_NATIVE_TRACK_SOURCE } = require('./qq-native-track-source');
const { qqSongId } = require('./external-client-lyrics');

function createQQClientMonitor(onSample, { spawn = spawnProcess } = {}) {
  let child = null;
  let active = false;
  let retryTimer = null;
  let retries = 0;

  function retry() {
    onSample({ error: true });
    if (!active || retries >= 3) return;
    const delay = 500 * (2 ** retries++);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      launch();
    }, delay);
    retryTimer.unref?.();
  }

  function launch() {
    if (!active || child) return;
    const encoded = Buffer.from(buildQQClientMonitorScript(), 'utf16le').toString('base64');
    let running;
    try {
      running = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (_) {
      retry();
      return;
    }
    child = running;
    let buffer = '';
    running.stdout.setEncoding('utf8');
    running.stdout.on('data', (chunk) => {
      if (child !== running) return;
      buffer += chunk;
      const rows = buffer.split(/\r?\n/);
      buffer = rows.pop().slice(-16384);
      for (const row of rows) {
        if (child !== running) break;
        if (!row.trim()) continue;
        let sample;
        try { sample = JSON.parse(row); } catch (_) { onSample({ error: true }); continue; }
        if (!sample || typeof sample !== 'object' || Array.isArray(sample)) {
          onSample({ error: true });
          continue;
        }
        if (typeof sample.detected === 'boolean' && !sample.error) retries = 0;
        const title = String(sample.title || '').trim();
        const artist = String(sample.artist || '').trim();
        const windowTitle = String(sample.windowTitle || '').trim();
        if (sample.detected && title && artist && windowTitle.startsWith(`${title} - `)) {
          const credits = windowTitle.slice(title.length + 3).trim();
          const creditedArtists = credits.split(' / ').map(value => value.trim());
          if (creditedArtists.includes(artist)) sample.artist = credits;
        }
        const native = sample.nativeTrack;
        delete sample.nativeTrack;
        // Both reads can straddle a song change; never attach a nearby track's ID.
        if (sample.detected && title && sample.artist && native &&
            normalizeText(native.Title) === normalizeText(title) &&
            artistKey(native.Artist) === artistKey(sample.artist) &&
            Number.isFinite(native.DurationMs) && native.DurationMs > 0 &&
            (!(sample.durationMs > 0) || Math.abs(native.DurationMs - sample.durationMs) <= 2000)) {
          sample.sourceSongId = qqSongId(native.SongId);
        }
        onSample(sample);
      }
    });
    running.stderr.resume();
    running.on('error', () => {
      if (child !== running) return;
      child = null;
      running.kill();
      retry();
    });
    running.on('exit', () => {
      if (child !== running) return;
      child = null;
      retry();
    });
  }

  function start() {
    if (active) return;
    active = true;
    retries = 0;
    launch();
  }

  function stop() {
    active = false;
    clearTimeout(retryTimer);
    retryTimer = null;
    const running = child;
    child = null;
    running?.kill();
  }

  return { start, stop };
}

function buildQQClientMonitorScript() {
  return String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
${QQ_NATIVE_TRACK_SOURCE}
'@
$nativeReader = [QQNativeTrackReader]::new()
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]
$propertiesType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties,Windows.Media.Control,ContentType=WindowsRuntime]
$asTaskMethod = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetGenericArguments().Count -eq 1 -and
  $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation${'`'}1'
} | Select-Object -First 1
function Wait-MediaResult($Operation, [Type]$ResultType) {
  $task = $asTaskMethod.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
  if (-not $task.Wait(5000)) { throw 'Media session timeout' }
  return $task.Result
}
$manager = Wait-MediaResult ($managerType::RequestAsync()) $managerType
try { while ($true) {
  try {
    $session = $manager.GetSessions() | Where-Object { $_.SourceAppUserModelId -match '(?i)(^Tencent\.QQMusic$|(^|\\)QQMusic(\.exe)?$)' } | Select-Object -First 1
    if ($null -eq $session) {
      $sample = @{ detected = $false }
    } else {
      $media = Wait-MediaResult ($session.TryGetMediaPropertiesAsync()) $propertiesType
      $playback = $session.GetPlaybackInfo()
      $timeline = $session.GetTimelineProperties()
      $players = @(Get-Process -Name 'QQMusic' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle })
      $player = if ($players.Count -eq 1) { $players[0] } else { $null }
      $nativeTrack = if ($null -ne $player) { $nativeReader.Read($player.Id) } else { $null }
      $sample = @{
        detected = $true
        appId = $session.SourceAppUserModelId
        title = $media.Title
        artist = $media.Artist
        windowTitle = $player.MainWindowTitle
        nativeTrack = $nativeTrack
        playbackStatus = $playback.PlaybackStatus.ToString()
        playbackRate = $playback.PlaybackRate
        positionMs = $timeline.Position.TotalMilliseconds
        durationMs = $timeline.EndTime.TotalMilliseconds
        timelineUpdatedAt = $timeline.LastUpdatedTime.ToUnixTimeMilliseconds()
      }
    }
  } catch { $sample = @{ error = $true } }
  Write-Output ($sample | ConvertTo-Json -Compress)
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds 500
} } finally { $nativeReader.Dispose() }
`;
}

function normalizeText(value) {
  return String(value || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function artistKey(value) {
  return String(value || '').split('/').map(normalizeText).filter(Boolean).sort().join('\n');
}

module.exports = { createQQClientMonitor, buildQQClientMonitorScript };
