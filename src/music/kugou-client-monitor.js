'use strict';

const { spawn: spawnProcess } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { pipeline, Readable } = require('node:stream');
const { artistNames, recordingHints, matchesRecording } = require('./providers/kugou-recording');
const { KUGOU_NATIVE_PLAYER_SOURCE } = require('./kugou-native-player-source');

const SCRIPT = path.join(__dirname, 'kugou-client-monitor.ps1');
const SCRIPT_SOURCE = readFileSync(SCRIPT, 'utf8').replace('/* NATIVE_PLAYER */', KUGOU_NATIVE_PLAYER_SOURCE);
const READ_STDIN = '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false); & ([ScriptBlock]::Create([Console]::In.ReadToEnd()))';
const TIME_PAIR = /^(\d{1,3}):([0-5]\d)\s*\/\s*(\d{1,3}):([0-5]\d)$/;

function windowTitle(caption) {
  // Preserve an undivided track caption when the window doesn't identify its artist.
  return (caption || '').trim().replace(/^(?:酷狗音乐|KuGou(?: Music)?)(?:\s+-\s+|$)/i, '')
    .replace(/\s+-\s+(?:酷狗音乐|KuGou(?: Music)?)$/i, '').trim();
}

function selectSample(raw) {
  if (raw?.error || typeof raw?.detected !== 'boolean') return { error: true };
  if (!raw.detected) return { detected: false };
  const empty = {
    detected: true, appId: 'kugou', title: '', artist: '', playbackStatus: 'Unknown',
    clockSource: null, positionMs: null, durationMs: null, timelineUpdatedAt: null,
  };
  const session = raw.smtc;
  let smtc;
  if (session) {
    smtc = { ...empty, appId: session.appId, title: (session.title || '').trim(), artist: (session.artist || '').trim() };
    if (['Stopped', 'Closed', 'Paused', 'Playing'].includes(session.playbackStatus)) {
      smtc.playbackStatus = session.playbackStatus;
    }
    if (['Stopped', 'Closed'].includes(smtc.playbackStatus)) return smtc;
    const { positionMs, durationMs, timelineUpdatedAt, playbackRate } = session;
    if (smtc.title && Number.isFinite(positionMs) && positionMs >= 0 && Number.isFinite(durationMs) &&
        durationMs > 0 && positionMs <= durationMs && Number.isFinite(timelineUpdatedAt) &&
        timelineUpdatedAt > 0 && timelineUpdatedAt <= Date.now() + 2000) {
      Object.assign(smtc, { clockSource: 'smtc', positionMs, durationMs, timelineUpdatedAt });
      if (Number.isFinite(playbackRate) && playbackRate > 0) smtc.playbackRate = playbackRate;
    }
  }

  let bar = raw.bar;
  const caption = windowTitle(raw.windowTitle);
  const native = raw.native;
  // Some preview sessions omit the artist. Remove the known full title suffix,
  // preserving separators in either credit, and never override conflicting bar metadata.
  if (smtc?.title && !smtc.artist && caption.endsWith(` - ${smtc.title}`)) {
    const artist = caption.slice(0, -smtc.title.length - 3).trim();
    if (artist && (!bar?.title || bar.title === smtc.title) && (!bar?.artist || bar.artist === artist)) {
      smtc = { ...smtc, artist };
    }
  }
  let nativePlaybackStatus = smtc?.playbackStatus;
  if (bar?.title && bar.title === smtc?.title && bar.artist && bar.artist === smtc.artist) {
    if (bar.action === '暂停') nativePlaybackStatus = 'Playing';
    if (bar.action === '播放') nativePlaybackStatus = 'Paused';
  }
  if (native && smtc?.title && smtc.artist && caption === `${smtc.artist} - ${smtc.title}` &&
      Number.isFinite(native.positionMs) && native.positionMs >= 0 && Number.isFinite(native.durationMs) &&
      native.durationMs > 0 && native.positionMs <= native.durationMs && Number.isFinite(native.sampledAt) &&
      native.sampledAt > 0 && ['Playing', 'Paused'].includes(nativePlaybackStatus)) {
    return { ...smtc, playbackStatus: nativePlaybackStatus, clockSource: 'native', positionMs: native.positionMs,
      durationMs: native.durationMs, timelineUpdatedAt: native.sampledAt,
      ...(native.trackCaption === caption && /^[a-f\d]{32}$/i.test(native.sourceTrackId || '')
        ? { sourceTrackId: native.sourceTrackId.toUpperCase() } : {}) };
  }
  // Some layouts expose only the transport. The stable player caption can confirm the session credits.
  if (bar && !bar.title && smtc?.artist && smtc.title && caption === `${smtc.artist} - ${smtc.title}`) {
    bar = { ...bar, title: smtc.title, artist: smtc.artist };
  }
  const ui = { ...empty, title: bar?.title || caption, artist: bar?.artist || '' };
  if (bar?.action === '暂停') ui.playbackStatus = 'Playing';
  if (bar?.action === '播放') ui.playbackStatus = 'Paused';
  const time = TIME_PAIR.exec(bar?.timeText || '');
  if (time && Number.isFinite(bar.sampledAt) && bar.sampledAt > 0) {
    const positionMs = (Number(time[1]) * 60 + Number(time[2])) * 1000;
    const durationMs = (Number(time[3]) * 60 + Number(time[4])) * 1000;
    if (durationMs > 0 && positionMs <= durationMs) {
      Object.assign(ui, { clockSource: 'uia', positionMs, durationMs, timelineUpdatedAt: bar.sampledAt });
    }
  }
  // The bar must identify the same recording before it can take over or check the playhead.
  if (smtc?.clockSource && bar?.title) {
    const hints = recordingHints({ title: smtc.title, artist: ui.artist ? smtc.artist : '',
      durationMs: ui.clockSource ? smtc.durationMs : 0 });
    if (!matchesRecording(hints, { title: bar.title, artists: artistNames(ui.artist), durationMs: ui.durationMs })) {
      return { ...empty, clockConflict: true };
    }
    // Keep the exact recording duration when the bar displays its whole seconds.
    if (ui.durationMs === Math.floor(smtc.durationMs / 1000) * 1000) ui.durationMs = smtc.durationMs;
    if (ui.clockSource && ui.playbackStatus !== 'Unknown' && ui.playbackStatus !== smtc.playbackStatus) {
      if (smtc.playbackStatus !== 'Unknown') ui.smtcAtTransition = smtc;
      return ui;
    }
    if (ui.clockSource && !smtc.artist && ui.artist) return ui;
    if (ui.clockSource && ui.playbackStatus === smtc.playbackStatus && ui.playbackStatus !== 'Unknown') {
      // The capture owns the continuous SMTC clock across pause, resume and speed changes.
      smtc.positionCheck = { positionMs: ui.positionMs, sampledAt: ui.timelineUpdatedAt };
    }
  }
  if (smtc?.clockSource && smtc.playbackStatus !== 'Unknown') return smtc;
  if (!smtc || (ui.title && ui.clockSource)) return ui;
  if (smtc.clockSource) return smtc;
  if (ui.title && ui.playbackStatus !== 'Unknown') return ui;
  if (smtc.title || (!ui.title && smtc.playbackStatus !== 'Unknown')) return smtc;
  return ui;
}

function createKugouClientMonitor(onSample, { spawn = spawnProcess } = {}) {
  let active = false;
  let child = null;
  let watchdog, retryTimer;
  let retries = 0;

  function fail(running) {
    if (!active || child !== running) return;
    child = null;
    clearTimeout(watchdog);
    running?.kill();
    if (retries < 3) {
      retryTimer = setTimeout(launch, 500 * 2 ** retries++);
      retryTimer.unref?.();
    }
    onSample({ error: true });
  }

  function armWatchdog(running) {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => fail(running), 15000);
    watchdog.unref?.();
  }

  function launch() {
    if (!active || child) return;
    let running;
    try {
      running = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', READ_STDIN], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      fail(null);
      return;
    }
    child = running;
    running.once('error', () => fail(running));
    running.once('exit', () => fail(running));
    running.stderr.resume();
    createInterface({ input: running.stdout, crlfDelay: Infinity }).on('line', (line) => {
      if (child !== running || !line.trim()) return;
      let sample;
      try { sample = selectSample(JSON.parse(line)); } catch { sample = { error: true }; }
      if (!sample.error) retries = 0;
      armWatchdog(running);
      onSample(sample);
    });
    armWatchdog(running);
    // PowerShell cannot open a script path inside Electron's app.asar.
    pipeline(Readable.from([SCRIPT_SOURCE]), running.stdin, (error) => { if (error) fail(running); });
  }

  return {
    start() {
      if (active) return;
      active = true;
      retries = 0;
      launch();
    },
    stop() {
      active = false;
      clearTimeout(retryTimer);
      clearTimeout(watchdog);
      const running = child;
      child = null;
      running?.kill();
    },
  };
}

module.exports = { createKugouClientMonitor };
