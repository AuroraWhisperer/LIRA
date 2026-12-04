'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { createKugouClientMonitor } = require('../../src/music/kugou-client-monitor');
const { createTimedClientCapture } = require('../../src/music/timed-client-capture');

function runWindowsFixture(script) {
  const source = String.raw`. ([scriptblock]::Create([IO.File]::ReadAllText((Join-Path $PWD 'src/music/kugou-client-monitor.ps1'))))`;
  const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(`${source}\n${script}`, 'utf16le').toString('base64')], {
    cwd: path.resolve(__dirname, '../..'), windowsHide: true, encoding: 'utf8', timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

function fixture(t) {
  const children = [];
  const samples = [];
  const monitor = createKugouClientMonitor((sample) => samples.push(sample), {
    spawn() {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill() { this.killed = true; },
      });
      child.stdin.resume();
      children.push(child);
      return child;
    },
  });
  t.after(() => monitor.stop());
  monitor.start();
  function send(raw) {
    children.at(-1).stdout.write(JSON.stringify({ detected: true, ...raw }) + '\r\n');
    return samples.at(-1);
  }
  return { children, samples, monitor, send };
}

test('KuGou keeps the accessible track, time pair and transport action together', (t) => {
  const { send } = fixture(t);
  const smtc = { appId: 'kugou', title: 'Previous track', playbackStatus: 'Playing', durationMs: 0 };
  const bar = { title: 'Side A - live', artist: 'Artist', timeText: '01:09/03:21', action: '播放', sampledAt: 12345 };
  const sample = send({ smtc, bar });
  assert.equal(sample.title, bar.title);
  assert.equal(sample.artist, bar.artist);
  assert.equal(sample.playbackStatus, 'Paused');
  assert.equal(sample.clockSource, 'uia');
  assert.equal(sample.positionMs, 69000);
  assert.equal(sample.durationMs, 201000);
  assert.equal(sample.timelineUpdatedAt, bar.sampledAt);

  const playing = send({ bar: { ...bar, action: '暂停', timeText: '01:10/03:21' } });
  assert.equal(playing.playbackStatus, 'Playing');
  assert.equal(playing.positionMs, 70000);
});

test('KuGou uses session credits with a bar clock when the window caption confirms the recording', (t) => {
  const { send } = fixture(t);
  const smtc = { appId: 'kugou', title: 'Side A - Live', artist: 'Singer', playbackStatus: 'Paused', durationMs: 0 };
  const bar = { action: '播放', timeText: '00:51/03:31', sampledAt: 12345 };
  const windowTitle = 'Singer - Side A - Live - 酷狗音乐 ';
  const sample = send({ windowTitle, smtc, bar });
  assert.equal(sample.title, smtc.title);
  assert.equal(sample.artist, smtc.artist);
  assert.equal(sample.positionMs, 51000);

  const stale = send({ windowTitle, smtc: { ...smtc, artist: 'Previous singer' }, bar });
  assert.equal(stale.artist, '');
});

test('KuGou keeps metadata and explicit state when no usable time is exposed', (t) => {
  const { send } = fixture(t);
  const caption = send({ windowTitle: 'Caption track - 酷狗音乐' });
  assert.equal(caption.title, 'Caption track');
  assert.equal(caption.playbackStatus, 'Unknown');
  assert.equal(caption.clockSource, null);
  assert.equal(caption.positionMs, null);
  assert.equal(caption.durationMs, null);
  assert.equal(caption.timelineUpdatedAt, null);
  assert.equal(send({ windowTitle: '酷狗音乐' }).title, '');

  const bar = { title: 'Track', timeText: '21%', action: '暂停', sampledAt: 1000 };
  const smtc = { appId: 'kugou', title: 'Stale metadata' };
  const playing = send({ bar, smtc });
  assert.equal(playing.title, bar.title);
  assert.equal(playing.playbackStatus, 'Playing');
  assert.equal(playing.positionMs, null);
  assert.equal(send({ bar: { ...bar, timeText: '04:05/03:21' } }).clockSource, null);
});

test('KuGou native time loads and follows lyrics without an accessible playback bar', async (t) => {
  const { send } = fixture(t);
  let now = 100000;
  let accept;
  let requests = 0;
  const capture = createTimedClientCapture({ name: '酷狗', platform: 'win32', now: () => now,
    monitorFactory(callback) { accept = callback; return { start() {}, stop() {} }; },
    async resolveLyrics() {
      requests++;
      return { lines: [{ startMs: 0, text: 'First' }, { startMs: 2000, text: 'Second' }] };
    },
  });
  capture.setActive(true);
  t.after(() => capture.stop());
  const smtc = { appId: 'kugou', title: 'Song', artist: '', playbackStatus: 'Playing',
    positionMs: 0, durationMs: 0, timelineUpdatedAt: -11644473600000 };
  function observe(at, positionMs, playbackStatus = 'Playing', action) {
    now = at;
    const sample = send({ windowTitle: 'Artist - Song - 酷狗音乐 ', smtc: { ...smtc, playbackStatus },
      ...(action ? { bar: { title: 'Song', artist: 'Artist', action } } : {}),
      native: { positionMs, durationMs: 180423.75, sampledAt: at,
        sourceTrackId: 'ab'.repeat(16), trackCaption: 'Artist - Song' } });
    accept(sample);
    return sample;
  }
  observe(100000, 1250.25);
  const sample = observe(100500, 1750.25);
  assert.equal(sample.clockSource, 'native');
  assert.equal(sample.positionMs, 1750.25);
  assert.equal(sample.sourceTrackId, 'AB'.repeat(16));
  await new Promise(setImmediate);
  assert.equal(capture.getLyricState().lineText, 'First');
  observe(101000, 2250.25);
  assert.equal(capture.getLyricState().lineText, 'Second');
  observe(101500, 2400, 'Playing', '播放');
  observe(120000, 2400, 'Playing', '播放');
  assert.equal(capture.getStatus().currentMs, 2400);
  assert.equal(capture.getStatus().playing, false);
  observe(120500, 500, 'Unknown', '播放');
  assert.equal(capture.getLyricState().lineText, 'First');
  observe(121000, 2600, 'Paused', '暂停');
  assert.equal(capture.getStatus().playing, true);
  assert.equal(capture.getLyricState().lineText, 'Second');
  assert.equal(requests, 1, 'pause and seek retain the resolved recording');
  const conflicting = send({ windowTitle: 'Artist - Next song - 酷狗音乐', smtc,
    native: { positionMs: 500, durationMs: 180423.75, sampledAt: now } });
  assert.equal(conflicting.clockSource, null, 'a new caption cannot lend its clock to stale session metadata');
  const staleIdentity = send({ windowTitle: 'Artist - Song - 酷狗音乐', smtc,
    native: { positionMs: 500, durationMs: 180423.75, sampledAt: now,
      sourceTrackId: 'ab'.repeat(16), trackCaption: 'Artist - Previous song' } });
  assert.equal(staleIdentity.sourceTrackId, undefined, 'the identity must also belong to the current caption');
});

test('KuGou follows a preview when SMTC omits its artist, without borrowing another recording', (t) => {
  const { send } = fixture(t);
  const smtc = { appId: 'kugou', title: 'Song - Live', artist: '', playbackStatus: 'Playing', durationMs: 0 };
  const windowTitle = 'Singer - Duo - Song - Live - 酷狗音乐 ';
  const native = { positionMs: 37421.95, durationMs: 59963.98, sampledAt: Date.now(),
    sourceTrackId: 'ab'.repeat(16), trackCaption: 'Singer - Duo - Song - Live' };
  const playing = send({ windowTitle, smtc, native });
  assert.equal(playing.clockSource, 'native');
  assert.equal(playing.title, smtc.title);
  assert.equal(playing.artist, 'Singer - Duo');
  assert.equal(playing.positionMs, native.positionMs);
  assert.equal(playing.sourceTrackId, 'AB'.repeat(16));
  const paused = send({ windowTitle, smtc: { ...smtc, playbackStatus: 'Paused' }, native });
  assert.equal(paused.clockSource, 'native');
  assert.equal(paused.playbackStatus, 'Paused');
  assert.equal(send({ windowTitle, smtc: { ...smtc, artist: 'Other singer' }, native }).clockSource, null);
  assert.equal(send({ windowTitle, smtc: { ...smtc, title: 'Previous song' }, native }).clockSource, null);
  assert.equal(send({ windowTitle: 'Song - Live - 酷狗音乐', smtc, native }).clockSource, null);
  const suffixCollision = send({ windowTitle, smtc: { ...smtc, title: 'Live' }, native,
    bar: { title: 'Song - Live', artist: 'Singer - Duo', action: '暂停' } });
  assert.equal(suffixCollision.clockSource, null, 'a stale title suffix cannot hide conflicting playback-bar credits');
});

test('KuGou preserves the SMTC anchor and never pairs anonymous UI times with an SMTC title', (t) => {
  const { send } = fixture(t);
  const smtc = { appId: 'kugou', title: 'Session track', artist: 'Singer', playbackStatus: 'Playing',
    positionMs: 32150, durationMs: 200000, timelineUpdatedAt: Date.now() - 5000, playbackRate: 1.25 };
  const bar = { timeText: '00:54 / 03:21', sampledAt: Date.now(), action: '播放' };
  const sample = send({ smtc, bar });
  assert.equal(sample.clockSource, 'smtc');
  assert.equal(sample.timelineUpdatedAt, smtc.timelineUpdatedAt);
  assert.equal(sample.positionMs, smtc.positionMs);
  assert.equal(sample.playbackRate, smtc.playbackRate);
  const partial = send({ smtc: { ...smtc, timelineUpdatedAt: 0 }, bar });
  assert.equal(partial.title, smtc.title);
  assert.equal(partial.playbackStatus, 'Playing');
  assert.equal(partial.clockSource, null);
  assert.equal(partial.positionMs, null);
  const conflict = send({ smtc, bar: { ...bar, title: 'New recording', artist: 'Singer' } });
  assert.equal(conflict.clockSource, null);
  assert.equal(conflict.playbackStatus, 'Unknown');
  assert.equal(send({ smtc, bar: { ...bar, title: smtc.title, timeText: '01:09/03:20' } }).playbackStatus, 'Paused');
  const revised = send({ smtc, bar: { ...bar, title: smtc.title, artist: smtc.artist } });
  assert.equal(revised.durationMs, 201000, 'a different whole-second duration remains available for recording matching');
  const paused = { ...smtc, playbackStatus: 'Paused', positionMs: 30000 };
  const seek = send({ smtc: paused, bar: { ...bar, title: smtc.title, timeText: '00:03/03:20' } });
  assert.equal(seek.positionCheck.positionMs, 3000, 'the clock owner receives the independently observed seek');
});

test('KuGou keeps the measured playhead and lyrics when the bar and SMTC change transport a poll apart', async (t) => {
  const { send } = fixture(t);
  let now = 100000;
  let accept;
  const pending = Promise.withResolvers();
  const durations = [];
  const capture = createTimedClientCapture({ name: '酷狗', platform: 'win32', now: () => now,
    monitorFactory(callback) { accept = callback; return { start() {}, stop() {} }; },
    resolveLyrics({ durationMs }) { durations.push(durationMs); return pending.promise; },
  });
  capture.setActive(true);
  t.after(() => capture.stop());
  function observe(at, playbackStatus, action, timeText, rawPosition = 0) {
    now = at;
    accept(send({ smtc: { appId: 'kugou', title: 'Song', artist: 'Artist', playbackStatus,
      positionMs: rawPosition, durationMs: 180423, timelineUpdatedAt: 90000 },
    bar: { title: 'Song', artist: 'Artist', action, timeText, sampledAt: at } }));
  }
  observe(100000, 'Playing', '暂停', '00:10/03:00');
  observe(100500, 'Playing', '暂停', '00:10/03:00');
  observe(101000, 'Playing', '播放', '00:11/03:00');
  pending.resolve({ lines: [{ startMs: 0, text: 'Line' }] });
  await new Promise(setImmediate);
  assert.equal(capture.getLyricState().lineText, 'Line', 'the pending lookup completes while the bar leads the pause');
  assert.equal(capture.getStatus().durationMs, 180423);
  observe(101500, 'Paused', '播放', '00:11/03:00');
  observe(120000, 'Paused', '播放', '00:11/03:00');
  assert.equal(capture.getStatus().currentMs, 11000);
  assert.equal(capture.getLyricState().lineText, 'Line');
  observe(120500, 'Playing', '播放', '00:11/03:00');
  observe(121000, 'Playing', '暂停', '00:11/03:00');
  observe(121500, 'Playing', '暂停', '00:11/03:00');
  assert.equal(capture.getStatus().currentMs, 11500);
  observe(122000, 'Playing', '播放', '00:12/03:00');
  assert.equal(capture.getLyricState().lineText, 'Line', 'the displayed line survives the next pause');
  assert.deepEqual(durations, [180423]);
  observe(122500, 'Paused', '播放', '00:12/03:00', 60000);
  assert.equal(capture.getTimeline().lines.length, 0, 'a changed SMTC reading still needs independent confirmation');
});

test('Windows helper reads media properties only after matching the KuGou SMTC identity', { skip: process.platform !== 'win32' }, () => {
  const fixtureScript = String.raw`
$calls = [Collections.Generic.List[string]]::new()
function Session($id) {
  $session = [pscustomobject]@{ SourceAppUserModelId = $id }
  $session | Add-Member ScriptMethod TryGetMediaPropertiesAsync {
    $calls.Add($this.SourceAppUserModelId)
    return @{ Title = 'Fixture track'; Artist = 'Fixture artist' }
  }
  return $session
}
$manager = [pscustomobject]@{}
$manager | Add-Member ScriptMethod GetSessions { @((Session 'OtherKuGou.exe'), (Session 'kugou')) }
function Wait-MediaResult($operation) { return $operation }
$sample = Read-KugouSession
if ($calls.Count -ne 1 -or $calls[0] -ne 'kugou' -or $sample.title -ne 'Fixture track') { throw 'Incorrect SMTC selection' }
`;
  runWindowsFixture(fixtureScript);
});

test('KuGou mini mode retains the hidden current-track window without the main playback child', { skip: process.platform !== 'win32' }, () => {
  runWindowsFixture(String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class HiddenPlayerFixture {
  public delegate IntPtr Callback(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct WindowClass {
    public uint Style; public Callback Procedure; public int ClassExtra, WindowExtra;
    public IntPtr Instance, Icon, Cursor, Background; public string MenuName, ClassName;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern ushort RegisterClass(ref WindowClass value);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool UnregisterClass(string name, IntPtr instance);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr DefWindowProc(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr CreateWindowEx(uint extended, string name, string title, uint style,
    int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr parameter);
  [DllImport("user32.dll")] public static extern bool DestroyWindow(IntPtr window);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool SetWindowText(IntPtr window, string title);
  public static readonly IntPtr Instance = GetModuleHandle(null);
  private static readonly Callback Procedure = DefWindowProc;
  public static IntPtr Create() {
    var cls = new WindowClass { Procedure = Procedure, Instance = Instance, ClassName = "kugou_ui" };
    if (RegisterClass(ref cls) == 0) throw new Exception("Cannot register isolated player window");
    return CreateAdditional("Fixture artist - Fixture track - 酷狗音乐 ");
  }
  public static IntPtr CreateAdditional(string title) {
    return CreateWindowEx(0, "kugou_ui", title, 0, 0, 0, 0, 0,
      IntPtr.Zero, IntPtr.Zero, Instance, IntPtr.Zero);
  }
}
'@
$window = [HiddenPlayerFixture]::Create()
$duplicate = [IntPtr]::Zero
try {
  if ($window -eq [IntPtr]::Zero) { throw 'Cannot create isolated player window' }
  $pids = [int[]]@($PID)
  if ([KugouBarReader]::MainWindow($pids, 'Fixture artist - Fixture track', 'Fixture track') -ne $window) { throw 'Hidden current track was lost in mini mode' }
  if ([KugouBarReader]::MainWindow($pids, '', ' Fixture track ') -ne $window) { throw 'Missing SMTC artist hid the current track window' }
  if ([KugouBarReader]::MainWindow($pids, 'Other artist - Fixture track', 'Fixture track') -ne [IntPtr]::Zero) { throw 'Title-only lookup overrode an explicit artist conflict' }
  $duplicate = [HiddenPlayerFixture]::CreateAdditional('Other artist - Fixture track - 酷狗音乐')
  if ($duplicate -eq [IntPtr]::Zero) { throw 'Cannot create isolated conflicting window' }
  if ([KugouBarReader]::MainWindow($pids, '', 'Fixture track') -ne [IntPtr]::Zero) { throw 'Ambiguous title chose an arbitrary window' }
  [HiddenPlayerFixture]::DestroyWindow($duplicate) | Out-Null
  $duplicate = [IntPtr]::Zero
  [HiddenPlayerFixture]::SetWindowText($window, 'Fixture artist - Next track - 酷狗音乐 ') | Out-Null
  if ([KugouBarReader]::MainWindow($pids, 'Fixture artist - Fixture track', 'Fixture track') -ne [IntPtr]::Zero) { throw 'Stale session claimed the next track window' }
  if ([KugouBarReader]::MainWindow($pids, '', 'Fixture track') -ne [IntPtr]::Zero) { throw 'Stale title claimed the next track window' }
  if ([KugouBarReader]::MainWindow($pids, 'Fixture artist - Next track', 'Next track') -ne $window) { throw 'Hidden window did not follow the next track' }
} finally {
  if ($duplicate -ne [IntPtr]::Zero) { [HiddenPlayerFixture]::DestroyWindow($duplicate) | Out-Null }
  if ($window -ne [IntPtr]::Zero) { [HiddenPlayerFixture]::DestroyWindow($window) | Out-Null }
  [HiddenPlayerFixture]::UnregisterClass('kugou_ui', [HiddenPlayerFixture]::Instance) | Out-Null
}
`);
});

test('KuGou retires hung helpers once and stop cancels pending sampling and restart', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { children, samples, monitor } = fixture(t);
  monitor.start();
  t.mock.timers.tick(15000);
  assert.equal(children.length, 1);
  assert.ok(children[0].killed);
  children[0].emit('exit');
  assert.deepEqual(samples, [{ error: true }]);
  t.mock.timers.tick(500);
  assert.equal(children.length, 2);
  children[0].stdout.write('{"detected":true}\n');
  children[1].emit('exit');
  monitor.stop();
  t.mock.timers.tick(30000);
  assert.equal(children.length, 2);
  assert.equal(samples.length, 2);
  monitor.start();
  monitor.stop();
  children[2].stdout.write('{"detected":true}\n');
  assert.ok(children[2].killed);
  assert.equal(samples.length, 2);
});
