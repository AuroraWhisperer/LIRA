'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { createKugouClientMonitor } = require('../../src/music/kugou-client-monitor');
const { createTimedClientCapture } = require('../../src/music/timed-client-capture');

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
. ([scriptblock]::Create([IO.File]::ReadAllText((Join-Path $PWD 'src/music/kugou-client-monitor.ps1'))))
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
  const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(fixtureScript, 'utf16le').toString('base64')], {
    cwd: path.resolve(__dirname, '../..'), windowsHide: true, encoding: 'utf8', timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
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
