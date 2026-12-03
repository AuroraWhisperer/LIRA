'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { encryptQrc } = require('qrc-decoder');
const { createWeSingCapture } = require('../../src/music/wesing-capture');
const { createFixture, qrcXml, startTimedCapture } = require('../helpers/wesing-capture-fixture');
const { discoverWeSingCachePath, getWeSingCacheCandidates } = require('../../src/music/wesing-cache-discovery');
const { createWeSingOnlineLyricResolver } = require('../../src/music/wesing-online-lyrics');
const { createScratchDirectory } = require('../helpers/scratch-directory');

test('WeSing retries online lyrics without a cache after the existing backoff and stops retrying when disabled', async (t) => {
  const root = createScratchDirectory('wesing-online-retry-');
  let timestamp = 0;
  let sample;
  let searches = 0;
  const capture = createWeSingCapture({
    cachePath: path.join(root, 'WeSingCache'), platform: 'win32', now: () => timestamp,
    monitorFactory(callback) { sample = callback; return { start() {}, stop() {} }; },
    setTimer: () => ({ unref() {} }), clearTimer() {},
    discoverCachePath: async () => '',
    resolveFallbackLyrics: createWeSingOnlineLyricResolver({
      registry: {}, platforms: ['qq'], now: () => timestamp,
      catalogService: {
        async searchMusicTracks() {
          if (++searches === 1) throw new Error('temporary network failure');
          return { tracks: [{ source: 'qq', sourceTrackId: 'recovered', title: '测试歌曲', artists: [], durationMs: 240000 }] };
        },
      },
      lyricsService: {
        async getMusicTrackLyrics() { return { source: 'qq', lines: [{ text: '恢复的歌词', startMs: 0, endMs: 240000 }] }; },
      },
    }),
  });
  t.after(() => { capture.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const tick = async (at) => {
    timestamp = at;
    sample({ detected: true, title: '测试歌曲', currentSec: at / 1000 + 1, totalSec: 240 });
    await capture.waitForRefresh();
  };
  await capture.setActive(true);
  await tick(0);
  assert.equal(capture.getStatus().cacheReady, false);
  assert.equal(searches, 1);
  await tick(4000);
  sample({ detected: false });
  await tick(28000);
  assert.equal(searches, 1, 'reopening the same title must respect a completed miss and its retry delay');
  await tick(32000);
  assert.equal(searches, 2);
  assert.equal(capture.getStatus().lyricState.lineText, '恢复的歌词');
  await capture.setActive(false);
  await tick(64000);
  assert.equal(searches, 2, 'stale monitor samples cannot restart online requests after disable');
});

test('WeSing keeps local download discovery responsive during online backoff and forwards manual retries', async (t) => {
  const fixture = createFixture();
  const qrcPath = path.join(fixture.cachePath, 'WeSingDL', 'Res', fixture.mid, `${fixture.mid}.qrc`);
  const download = path.join(fixture.root, 'download.qrc');
  fs.renameSync(qrcPath, download);
  let timestamp = 0;
  let sample;
  let searches = 0;
  const capture = createWeSingCapture({
    cachePath: fixture.cachePath, platform: 'win32', now: () => timestamp,
    monitorFactory(callback) { sample = callback; return { start() {}, stop() {} }; },
    watchFactory: () => ({ close() {} }),
    setTimer: () => ({ unref() {} }), clearTimer() {},
    discoverCachePath: (input) => discoverWeSingCachePath({ ...input, candidates: [fixture.cachePath] }),
    resolveFallbackLyrics: createWeSingOnlineLyricResolver({
      registry: {}, platforms: ['qq'], now: () => timestamp,
      catalogService: {
        async searchMusicTracks() { searches += 1; return { tracks: [] }; },
      },
      lyricsService: {
        async getMusicTrackLyrics() { throw new Error('no search match'); },
      },
    }),
  });
  t.after(() => { capture.stop(); fs.rmSync(fixture.root, { recursive: true, force: true }); });
  const tick = async () => {
    sample({ detected: true, title: '测试歌曲', currentSec: 1, totalSec: 8 });
    await capture.waitForRefresh();
  };
  await capture.setActive(true);
  await tick();
  assert.equal(searches, 1);
  timestamp = 3001;
  await tick();
  assert.equal(searches, 1, 'automatic local discovery honors the online retry interval');
  await capture.refresh();
  assert.equal(searches, 2, 'explicit refresh bypasses the online retry interval');
  fs.renameSync(download, qrcPath);
  timestamp = 6002;
  await tick();
  assert.equal(capture.getStatus().lyricSource, 'wesing');
  assert.equal(capture.getStatus().qrcReady, true, 'a late local download is picked up without a file event');
  assert.equal(searches, 2);
});

test('WeSing backs off empty line arrays and limits fixed-disk discovery independently of lyric retries', async (t) => {
  let time = 0, sample, lookups = 0;
  const diskScans = [];
  const capture = createWeSingCapture({
    platform: 'win32', now: () => time,
    monitorFactory(callback) { sample = callback; return { start() {}, stop() {} }; },
    setTimer: () => ({ unref() {} }), clearTimer() {},
    discoverCachePath({ includeDriveRoots }) { if (includeDriveRoots) diskScans.push(time); return ''; },
    resolveFallbackLyrics() { lookups++; return { lines: [], artists: [], durationMs: 0, source: 'qq' }; },
  });
  t.after(() => capture.stop());
  await capture.setActive(true);
  assert.deepEqual(diskScans, []);
  async function tick(at) {
    time = at;
    sample({ detected: true, title: 'fixture', currentSec: 1, totalSec: 240 });
    await capture.waitForRefresh();
  }
  for (let at = 0; at < 30000; at += 3000) await tick(at);
  assert.equal(lookups, 1);
  await tick(30000);
  assert.equal(lookups, 2);
  await tick(60000);
  assert.deepEqual(diskScans, [0]);
  await tick(1800000);
  await capture.refresh();
  assert.deepEqual(diskScans, [0, 1800000, 1800000]);
});

test('WeSing capture falls back to injected online lyrics when local QRC is absent', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wesing-online-'));
  const cachePath = path.join(root, 'WeSingCache');
  fs.mkdirSync(cachePath, { recursive: true });
  const logDir = path.join(cachePath, 'Log', 'WeSing');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'WeSing-online.log'),
    Buffer.from('event "StartKSong" payload {"mid":"online-mid","songname":"失控","artist":"井迪"}', 'utf16le'),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let onSample = null;
  const requested = [];
  const timelines = [];
  const capture = createWeSingCapture({
    cachePath,
    platform: 'win32',
    monitorFactory(callback) {
      onSample = callback;
      return { start() {}, stop() {} };
    },
    onTimeline(timeline) {
      timelines.push(timeline);
    },
    async resolveFallbackLyrics(input) {
      requested.push(input);
      return {
        source: 'qq',
        songMid: 'qq_mid',
        title: input.title,
        artists: ['井迪'],
        durationMs: input.durationMs,
        lines: [
          {
            startMs: 0,
            endMs: 2000,
            text: '请原谅我的词穷',
            words: [{ text: '请', startMs: 0, endMs: 200 }],
          },
        ],
      };
    },
  });

  await capture.setActive(true);
  onSample({
    detected: true,
    title: '全民K歌 - 失控',
    currentSec: 1,
    totalSec: 255,
  });
  await capture.waitForRefresh();

  const state = capture.getStatus();
  assert.equal(state.cacheReady, true);
  assert.equal(state.qrcReady, true);
  assert.equal(state.lyricSource, 'qq');
  assert.equal(state.lyricState.lineText, '请原谅我的词穷');
  assert.deepEqual(requested, [
    {
      title: '失控',
      artist: '井迪',
      artists: ['井迪'],
      durationMs: 255000,
    },
  ]);
  assert.equal(timelines.filter((timeline) => timeline.lines.length > 0).length, 1);
  assert.equal(timelines.at(-1).trackTitle, '失控');
  assert.equal(timelines.at(-1).lines[0].text, '请原谅我的词穷');
  await capture.setActive(false);
});

test('WeSing capture refreshes a late QRC without resetting the playback clock', async (t) => {
  const fixture = createFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  let onSample = null;
  let watchCallback = null;
  let watcherClosed = false;
  let scheduledRefresh = null;
  let currentTime = 1000;
  const capture = createWeSingCapture({
    cachePath: fixture.cachePath,
    platform: 'win32',
    now: () => currentTime,
    monitorFactory(callback) {
      onSample = callback;
      return { start() {}, stop() {} };
    },
    watchFactory(directoryPath, options, callback) {
      assert.equal(directoryPath, fixture.cachePath);
      assert.equal(options.recursive, true);
      watchCallback = callback;
      return {
        close() {
          watcherClosed = true;
        },
      };
    },
    setTimer(callback, delayMs) {
      scheduledRefresh = { callback, delayMs };
      return 1;
    },
    clearTimer() {
      scheduledRefresh = null;
    },
  });

  await capture.setActive(true);
  onSample({
    detected: true,
    title: '全民K歌 - 测试歌曲',
    currentSec: -1,
    totalSec: 8,
    audioActive: true,
  });
  await capture.waitForRefresh();
  assert.equal(typeof watchCallback, 'function');

  currentTime = 3000;
  onSample({
    detected: true,
    title: '全民K歌 - 测试歌曲',
    currentSec: -1,
    totalSec: 8,
    audioActive: true,
  });
  const beforeRefreshMs = capture.getStatus().currentMs;

  const replacement = Buffer.from(
    encryptQrc(
      qrcXml('[ti:测试歌曲]\n[ar:测试歌手]\n[0,1200]新(0,600)词(600,600)', {
        saveTime: 8,
      }),
    ),
    'hex',
  );
  fs.writeFileSync(path.join(fixture.cachePath, 'WeSingDL', 'Res', fixture.mid, `${fixture.mid}.qrc`), replacement);
  watchCallback('change', path.join('WeSingDL', 'Res', fixture.mid, `${fixture.mid}.qrc`));
  assert.equal(scheduledRefresh.delayMs, 2000);
  scheduledRefresh.callback();
  await capture.waitForRefresh();

  const state = capture.getStatus();
  assert.equal(state.currentMs, beforeRefreshMs, '歌词刷新不能重置播放时钟');
  assert.equal(state.lyricState.lineText, '新词');

  await capture.setActive(false);
  assert.equal(watcherClosed, true);
});

test('WeSing reloads an updated local QRC when the same mid resumes after window loss', async (t) => {
  const fixture = createFixture();
  let sample, notify, scheduled;
  let timestamp = 0;
  const timelines = [];
  const capture = createWeSingCapture({
    cachePath: fixture.cachePath, platform: 'win32', now: () => timestamp,
    monitorFactory(callback) { sample = callback; return { start() {}, stop() {} }; },
    watchFactory(_directory, _options, callback) { notify = callback; return { close() {} }; },
    setTimer(callback) { scheduled = callback; return 1; },
    clearTimer() { scheduled = null; },
    discoverCachePath: async () => fixture.cachePath,
    onTimeline: (timeline) => timelines.push(timeline),
  });
  t.after(() => { capture.stop(); fs.rmSync(fixture.root, { recursive: true, force: true }); });
  const song = { detected: true, title: '测试歌曲', currentSec: 1, totalSec: 8 };
  await capture.setActive(true);
  sample(song);
  await capture.waitForRefresh();
  assert.equal(capture.getStatus().lyricState.lineText, '你好');
  sample({ detected: false });
  const beforeDownload = timelines.length;
  const relative = path.join('WeSingDL', 'Res', fixture.mid, `${fixture.mid}.qrc`);
  fs.writeFileSync(path.join(fixture.cachePath, relative), Buffer.from(encryptQrc(qrcXml(
    '[ti:测试歌曲]\n[ar:测试歌手]\n[0,8000]重开后的新词(0,8000)',
  )), 'hex'));
  notify('change', relative);
  scheduled();
  await capture.waitForRefresh();
  assert.equal(timelines.length, beforeDownload, 'a closed window cannot publish the download');
  assert.equal(capture.getStatus().status, 'waiting');
  timestamp = 4000;
  sample(song);
  await capture.waitForRefresh();
  assert.equal(capture.getStatus().songMid, fixture.mid);
  assert.equal(capture.getStatus().lyricState.lineText, '重开后的新词');
  const afterResume = timelines.length;
  for (timestamp = 7000; timestamp <= 67000; timestamp += 3000) {
    sample(song);
    await capture.waitForRefresh();
  }
  assert.equal(timelines.length, afterResume, 'steady samples do not repeatedly reload the same QRC');
});

for (const finishesWhileClosed of [true, false]) {
  test(`WeSing completes interrupted fixed-disk discovery ${finishesWhileClosed ? 'before' : 'after'} the window returns`, async (t) => {
    const fixture = createFixture();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const diskScans = [];
    const saved = [];
    const timelines = [];
    let timestamp = 0;
    let sample;
    const capture = createWeSingCapture({
      cachePath: path.join(fixture.root, 'old', 'WeSingCache'), platform: 'win32', now: () => timestamp,
      monitorFactory(callback) { sample = callback; return { start() {}, stop() {} }; },
      watchFactory: () => ({ close() {} }),
      setTimer: () => ({ unref() {} }), clearTimer() {},
      saveCachePath: (value) => saved.push(value),
      onTimeline: (timeline) => timelines.push(timeline),
      async discoverCachePath(input) {
        const result = await discoverWeSingCachePath({ ...input,
          candidates: getWeSingCacheCandidates({}, input.includeDriveRoots ? [fixture.root] : []),
        });
        if (input.includeDriveRoots) {
          diskScans.push(timestamp);
          if (diskScans.length === 1) { started.resolve(); await release.promise; }
        }
        return result;
      },
    });
    t.after(() => { capture.stop(); fs.rmSync(fixture.root, { recursive: true, force: true }); });
    const song = { detected: true, title: '测试歌曲', currentSec: 1, totalSec: 8 };
    const tick = async (at) => { timestamp = at; sample(song); await capture.waitForRefresh(); };
    await capture.setActive(true);
    sample(song);
    const oldRefresh = capture.waitForRefresh();
    await started.promise;
    timestamp = 500;
    sample({ detected: false });
    const mid = 'reopened-mid';
    const directory = path.join(fixture.cachePath, 'WeSingDL', 'Res', mid);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, `${mid}.qrc`), Buffer.from(encryptQrc(qrcXml(
      '[ti:测试歌曲]\n[ar:测试歌手]\n[0,8000]重开版本(0,8000)',
    )), 'hex'));
    fs.appendFileSync(path.join(fixture.cachePath, 'Log', 'WeSing', 'WeSing-1.log'),
      Buffer.from(`\r\nevent "StartKSong" payload ${JSON.stringify({ mid, songname: song.title })}`, 'utf16le'));
    if (finishesWhileClosed) {
      release.resolve();
      await oldRefresh;
      assert.deepEqual(saved, [], 'a closed window does not apply the old discovery');
    }
    await tick(1000);
    if (!finishesWhileClosed) { release.resolve(); await oldRefresh; }
    await tick(4000);
    assert.equal(capture.getStatus().cachePath, fixture.cachePath);
    assert.equal(capture.getStatus().songMid, mid);
    assert.equal(capture.getStatus().lyricState.lineText, '重开版本');
    assert.ok(timelines.every(timeline => timeline.lines.every(line => line.text === '重开版本')),
      'the interrupted discovery cannot publish its old song snapshot');
    assert.deepEqual(saved, [fixture.cachePath]);
    // Window flapping must not bypass the disk budget to recover a canceled scan.
    for (const at of [5000, 6000, 7000]) {
      sample({ detected: false });
      await tick(at);
    }
    await tick(1741000);
    assert.deepEqual(diskScans, [0]);
    await tick(1835000);
    assert.deepEqual(diskScans, [0, 1835000]);
    assert.deepEqual(saved, [fixture.cachePath], 'the same recovered path is persisted only once');
  });
}

function writeRendition(cachePath, mid, lyric, modifiedSeconds) {
  const directory = path.join(cachePath, 'WeSingDL', 'Res', mid);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${mid}.qrc`), Buffer.from(encryptQrc(qrcXml(
    `[ti:测试歌曲]\n[ar:新歌手]\n[1000,6000]${lyric}(1000,6000)`,
  )), 'hex'));
  const log = path.join(cachePath, 'Log', 'WeSing', 'WeSing-1.log');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.appendFileSync(log, Buffer.from(`\r\nevent "StartKSong" payload ${JSON.stringify({ mid, songname: '测试歌曲' })}`, 'utf16le'));
  fs.utimesSync(log, modifiedSeconds, modifiedSeconds);
}

for (const manual of [false, true]) {
  const scenario = manual ? 'honors a confirmed current directory' : 'restores the directory with the newest matching log after a late save';
  test(`WeSing ${scenario} when fixed-disk discovery is interrupted`, async (t) => {
    const fixture = createFixture();
    const profile = { LOCALAPPDATA: path.join(fixture.root, 'profile') };
    const current = manual ? path.join(fixture.root, 'chosen', 'WeSingCache') : getWeSingCacheCandidates(profile)[0];
    fs.cpSync(fixture.cachePath, current, { recursive: true });
    const log = path.join(current, 'Log', 'WeSing', 'WeSing-1.log');
    const modified = 1_700_000_000;
    fs.utimesSync(log, modified, modified);
    writeRendition(fixture.cachePath, 'drive-mid', '固定盘歌词', modified + 60);
    const settingsFile = path.join(fixture.root, 'saved-path.txt');
    fs.writeFileSync(settingsFile, current);

    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const diskScans = [];
    const published = [];
    let timestamp = 0;
    const { capture, onSample } = await startTimedCapture(t, () => timestamp, {
      cachePath: current, watchFactory: () => ({ close() {} }),
      setTimer: () => ({ unref() {} }), clearTimer() {},
      onTimeline: timeline => published.push(...timeline.lines.map(line => line.text)),
      async discoverCachePath(input) {
        const selected = await discoverWeSingCachePath({ ...input,
          candidates: getWeSingCacheCandidates(profile, input.includeDriveRoots ? [fixture.root] : []),
        });
        if (input.includeDriveRoots) {
          diskScans.push(timestamp);
          if (manual) { entered.resolve(selected); await release.promise; }
        }
        return selected;
      },
      async saveCachePath(value) {
        if (!manual && value === fixture.cachePath) { entered.resolve(value); await release.promise; }
        fs.writeFileSync(settingsFile, value);
      },
    });
    t.after(() => { release.resolve(); fs.rmSync(fixture.root, { recursive: true, force: true }); });
    const song = { detected: true, title: '测试歌曲', currentSec: 1, totalSec: 8 };
    onSample(song);
    const interrupted = capture.waitForRefresh();
    assert.equal(await entered.promise, fixture.cachePath);
    timestamp = 500;
    onSample({ detected: false });
    if (!manual) writeRendition(current, 'current-mid', '原目录的新词', modified + 120);
    release.resolve();
    await interrupted;
    // The disk log is still newer in the manual case when the user confirms the current directory.
    if (manual) await capture.setCachePath(current);

    for (const at of [1000, 4000, 1741000]) {
      timestamp = at;
      onSample(song);
      const state = await capture.waitForRefresh();
      assert.equal(state.cachePath, current);
      assert.equal(fs.readFileSync(settingsFile, 'utf8'), current, 'the persisted directory must agree with the running capture');
      assert.equal(state.songMid, manual ? fixture.mid : 'current-mid');
      if (at === 1000) assert.equal(state.lyricState.lineText, manual ? '你好' : '原目录的新词');
    }
    assert.ok(!published.includes('固定盘歌词'), 'the old disk result never reaches lyric consumers');
    assert.deepEqual(diskScans, [0]);
  });
}

for (const samePath of [false, true]) {
  test(`WeSing keeps a confirmed ${samePath ? 'current' : 'new'} directory when a scan started during its validation`, async (t) => {
    const fixture = createFixture();
    const current = path.join(fixture.root, 'saved', 'WeSingCache');
    const choice = samePath ? current : path.join(fixture.root, 'manual', 'WeSingCache');
    const modified = 1_700_000_000;
    writeRendition(current, 'saved', '原目录歌词', modified);
    if (!samePath) writeRendition(choice, 'manual', '手选目录歌词', modified + 30);
    writeRendition(fixture.cachePath, 'drive', '固定盘歌词', modified + 60);

    const validating = Promise.withResolvers(), finishValidation = Promise.withResolvers();
    const found = Promise.withResolvers(), finishScan = Promise.withResolvers();
    const driveScans = [], published = [];
    let timestamp = 0;
    let savedPath = current;
    const { capture, onSample } = await startTimedCapture(t, () => timestamp, {
      cachePath: current, watchFactory: () => ({ close() {} }),
      setTimer: () => ({ unref() {} }), clearTimer() {},
      saveCachePath(value) { savedPath = value; },
      onTimeline({ lines }) { published.push(...lines.map(line => line.text)); },
      async discoverCachePath(input) {
        const selected = await discoverWeSingCachePath({ ...input, candidates: input.includeDriveRoots ? [fixture.cachePath] : [] });
        if (input.includeDriveRoots) {
          driveScans.push(timestamp);
          found.resolve(selected);
          await finishScan.promise;
        }
        return selected;
      },
    });
    t.after(() => { finishValidation.resolve(); finishScan.resolve(); fs.rmSync(fixture.root, { recursive: true, force: true }); });
    const logDir = path.join(choice, 'Log', 'WeSing');
    const readdir = fs.promises.readdir;
    const read = t.mock.method(fs.promises, 'readdir', async function (dir, ...args) {
      const entries = await readdir.call(this, dir, ...args);
      if (dir === logDir) {
        read.mock.restore();
        validating.resolve();
        await finishValidation.promise;
      }
      return entries;
    });
    const manual = capture.setCachePath(choice);
    await validating.promise;
    const song = { detected: true, title: '测试歌曲', currentSec: 1, totalSec: 8 };
    timestamp = 1000;
    onSample(song);
    const scan = capture.waitForRefresh();
    assert.equal(await found.promise, fixture.cachePath);
    finishValidation.resolve();
    assert.equal((await manual).cachePath, choice);
    assert.equal(savedPath, choice);
    finishScan.resolve();
    await scan;

    for (const at of [4000, 1741000]) {
      timestamp = at;
      onSample(song);
      const state = await capture.waitForRefresh();
      assert.equal(state.lyricState.lineText, samePath ? '原目录歌词' : '手选目录歌词');
      assert.equal(state.cachePath, choice);
      assert.equal(savedPath, choice);
    }
    assert.ok(!published.includes('固定盘歌词'));
    timestamp = 1835000;
    onSample(song);
    assert.equal((await capture.waitForRefresh()).songMid, 'drive');
    assert.deepEqual(driveScans, [1000, 1835000]);
  });
}

test('WeSing keeps the fixed-disk candidate when the window closes again during source selection', async (t) => {
  const fixture = createFixture();
  const current = path.join(fixture.root, 'saved', 'WeSingCache');
  fs.cpSync(fixture.cachePath, current, { recursive: true });
  const modified = 1_700_000_000;
  fs.utimesSync(path.join(current, 'Log', 'WeSing', 'WeSing-1.log'), modified, modified);
  writeRendition(fixture.cachePath, 'drive-old', '固定盘的旧词', modified + 60);
  let timestamp = 0;
  let gate;
  let firstLyric;
  let savedPath = current;
  const driveScans = [];
  const { capture, onSample } = await startTimedCapture(t, () => timestamp, {
    cachePath: current, watchFactory: () => ({ close() {} }),
    setTimer: () => ({ unref() {} }), clearTimer() {},
    onTimeline({ lines }) { firstLyric = lines[0]?.text; },
    saveCachePath(value) { savedPath = value; },
    async discoverCachePath(input) {
      if (input.includeDriveRoots) driveScans.push(timestamp);
      const selected = await discoverWeSingCachePath({ ...input, candidates: input.includeDriveRoots ? [fixture.cachePath] : [] });
      if (gate) { gate.selected.resolve(); await gate.release.promise; }
      return selected;
    },
  });
  t.after(() => { gate?.release.resolve(); fs.rmSync(fixture.root, { recursive: true, force: true }); });

  const song = { detected: true, title: '测试歌曲', currentSec: 1, totalSec: 8 };
  for (const [at, directory, mid, lyric, logTime] of [
    [0, current, 'saved-new', '原目录的新词', modified + 120],
    [2000, fixture.cachePath, 'drive-new', '固定盘的新词', modified + 180],
  ]) {
    gate = { selected: Promise.withResolvers(), release: Promise.withResolvers() };
    timestamp = at;
    onSample(song);
    const refresh = capture.waitForRefresh();
    // Close after selection, including when an already applied directory needs no further discovery.
    await Promise.race([gate.selected.promise, refresh]);
    timestamp += 1000;
    onSample({ detected: false });
    writeRendition(directory, mid, lyric, logTime);
    gate.release.resolve();
    await refresh;
    gate = null;
  }

  timestamp = 4000;
  onSample(song);
  const reopened = await capture.waitForRefresh();
  assert.equal(firstLyric, '固定盘的新词');
  assert.equal(reopened.cachePath, fixture.cachePath);
  assert.equal(savedPath, fixture.cachePath);
  timestamp = 1744000;
  onSample(song);
  assert.equal((await capture.waitForRefresh()).songMid, 'drive-new');
  assert.deepEqual(driveScans, [0]);
});

for (const interruption of ['window loss', 'a failed save', 'a late result after an automatic path change']) {
  test(`WeSing recovers a second fixed-disk candidate after ${interruption} at the next drive scan`, async (t) => {
    const fixture = createFixture();
    const current = path.join(fixture.root, 'saved', 'WeSingCache');
    const secondDrive = path.join(fixture.root, 'second-drive', 'WeSingCache');
    const modified = 1_700_000_000;
    const scanInterval = 30 * 60 * 1000;
    writeRendition(current, 'original', '原目录旧词', modified);
    writeRendition(fixture.cachePath, 'first-drive', '第一块固定盘的词', modified + 60);
    const driveScans = [];
    const lateScan = interruption === 'a late result after an automatic path change'
      ? { selected: Promise.withResolvers(), release: Promise.withResolvers() } : null;
    const published = [];
    let timestamp = 0;
    let savedPath = current;
    let failNextSave = interruption === 'a failed save';
    const { capture, onSample } = await startTimedCapture(t, () => timestamp, {
      cachePath: current, watchFactory: () => ({ close() {} }),
      setTimer: () => ({ unref() {} }), clearTimer() {},
      onTimeline({ lines }) { if (lines.length) published.push(lines[0].text); },
      saveCachePath(value) {
        if (failNextSave && value === secondDrive) {
          failNextSave = false;
          throw new Error('database is locked');
        }
        savedPath = value;
      },
      async discoverCachePath(input) {
        const candidates = input.includeDriveRoots ? [fixture.cachePath, secondDrive] : [];
        const selected = await discoverWeSingCachePath({ ...input, candidates });
        if (input.includeDriveRoots) {
          driveScans.push([timestamp, selected]);
          if (timestamp === 0 || interruption !== 'a failed save') {
            timestamp += 1000;
            onSample({ detected: false });
            if (lateScan && selected === secondDrive) {
              lateScan.selected.resolve();
              await lateScan.release.promise;
            }
          }
        }
        return selected;
      },
    });
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    const song = { detected: true, title: '测试歌曲', currentSec: 1, totalSec: 8 };
    onSample(song);
    await capture.waitForRefresh();
    if (!lateScan) writeRendition(current, 'saved-new', '原目录新词', modified + 120);
    writeRendition(secondDrive, 'second-drive', lateScan ? '第二块固定盘的旧词' : '第二块固定盘的新词', modified + 180);
    timestamp = scanInterval;
    onSample(song);
    const fullScan = capture.waitForRefresh();
    if (lateScan) {
      try {
        await Promise.race([lateScan.selected.promise, fullScan]);
        timestamp = scanInterval + 2000;
        onSample(song);
        assert.equal((await capture.waitForRefresh()).cachePath, fixture.cachePath);
        assert.equal(savedPath, fixture.cachePath);
        writeRendition(secondDrive, 'second-new', '第二块固定盘的新词', modified + 240);
      } finally {
        lateScan.release.resolve();
      }
    }
    await fullScan;
    if (!lateScan) assert.equal(savedPath, current);
    assert.equal(failNextSave, false);

    timestamp = scanInterval + (lateScan ? 5000 : 3000);
    onSample(song);
    const recovered = await capture.waitForRefresh();
    assert.equal(published.at(-1), '第二块固定盘的新词');
    assert.ok(!published.includes('第二块固定盘的旧词'));
    assert.equal(recovered.cachePath, secondDrive);
    assert.equal(savedPath, secondDrive);
    assert.deepEqual(driveScans, [[0, fixture.cachePath], [scanInterval, secondDrive]]);
  });
}

test('WeSing repeatedly switches cached renditions with identical titles and ignores unrelated log writes', async (t) => {
  const fixture = createFixture();
  let onSample;
  let onWatch;
  let timerId = 0;
  const timers = new Map();
  const renditions = [
    { mid: 'en', title: '天若有情', artist: 'en', startMs: 1000 },
    { mid: 'alin', title: '天若有情', artist: 'A-Lin', startMs: 20000 },
    { mid: 'yu', title: '春泥', artist: '余超颖', startMs: 3000 },
    { mid: 'harlem', title: '春泥', artist: '庾澄庆', startMs: 15000 },
  ];
  for (const { mid, title, artist, startMs } of renditions) {
    const directory = path.join(fixture.cachePath, 'WeSingDL', 'Res', mid);
    fs.mkdirSync(directory, { recursive: true });
    const metadata = mid === 'alin' ? '[ti:12345]' : `[ti:${title}]\n[ar:${artist}]`;
    const content = `${metadata}\n[${startMs},30000]${artist}(${startMs},30000)`;
    fs.writeFileSync(path.join(directory, `${mid}.qrc`), Buffer.from(encryptQrc(qrcXml(content)), 'hex'));
  }
  const capture = createWeSingCapture({
    cachePath: fixture.cachePath,
    platform: 'win32',
    now: () => 0,
    monitorFactory(callback) {
      onSample = callback;
      return { start() {}, stop() {} };
    },
    watchFactory(_directory, _options, callback) {
      onWatch = callback;
      return { close() {} };
    },
    setTimer(callback, delay) {
      timers.set(++timerId, { callback, delay });
      return timerId;
    },
    clearTimer(id) { timers.delete(id); },
  });
  t.after(() => {
    capture.stop();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });
  await capture.setActive(true);
  async function notifyLog() {
    onWatch('change', 'Log\\WeSing\\WeSing-1.log');
    const [id, timer] = [...timers].find(([, value]) => value.delay === 100);
    timers.delete(id);
    timer.callback();
    await capture.waitForRefresh();
  }
  // QRC files are already downloaded; changing the rendition writes only the log.
  for (const index of [0, 1, 0, 1, 2, 3, 2, 3, 0, 2, 1, 3]) {
    const rendition = renditions[index];
    const { mid, title, artist, startMs } = rendition;
    const row = `\r\nevent "StartKSong" payload ${JSON.stringify({ mid, songname: title, artist })}\r\n`;
    fs.appendFileSync(path.join(fixture.cachePath, 'Log', 'WeSing', 'WeSing-1.log'), Buffer.from(row, 'utf16le'));
    onSample({ detected: true, title, currentSec: 0, totalSec: 60 });
    await capture.waitForRefresh();
    await notifyLog();
    onSample({ detected: true, title, currentSec: 0, totalSec: 60 });
    let state = capture.getStatus();
    assert.equal(state.songMid, mid);
    assert.deepEqual(state.lyricState.artists, [artist]);
    assert.equal(state.lyricState.lineText, '', 'intro does not retain the previous rendition');
    const currentSec = startMs / 1000 + 1;
    onSample({ detected: true, title, currentSec, totalSec: 60 });
    state = capture.getStatus();
    assert.equal(state.lyricState.lineText, artist);
    assert.equal(state.currentMs, currentSec * 1000 + 130);
    fs.appendFileSync(path.join(fixture.cachePath, 'Log', 'WeSing', 'WeSing-1.log'),
      Buffer.from('\r\nordinary log entry'.repeat(4000), 'utf16le'));
    await notifyLog();
    assert.deepEqual(capture.getStatus(), state, 'ordinary log writes do not reset the clock or refetch lyrics');
    await capture.refresh();
    assert.equal(capture.getStatus().songMid, mid, 'refresh after log growth must retain the current rendition');
    assert.equal(capture.getStatus().lyricState.lineText, artist);
  }
});

test('WeSing lyric offset is validated, persisted, and applied without changing raw progress', async (t) => {
  const fixture = createFixture();
  t.after(() => {
    capture.stop();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });
  let onSample = null;
  const savedOffsets = [];
  const capture = createWeSingCapture({
    cachePath: fixture.cachePath,
    platform: 'win32',
    lyricOffsetMs: -500,
    saveLyricOffsetMs(value) {
      savedOffsets.push(value);
    },
    monitorFactory(callback) {
      onSample = callback;
      return { start() {}, stop() {} };
    },
  });

  await capture.setActive(true);
  onSample({
    detected: true,
    title: '全民K歌 - 测试歌曲',
    currentSec: 4,
    totalSec: 8,
  });
  await capture.waitForRefresh();

  let state = capture.getStatus();
  assert.equal(state.currentMs, 4130);
  assert.equal(state.lyricOffsetMs, -500);
  assert.equal(state.lyricState.currentMs, 3630);
  assert.equal(state.lyricState.lineText, '你好');

  state = await capture.setLyricOffsetMs(250);
  assert.equal(state.currentMs, 4130);
  assert.equal(state.lyricState.currentMs, 4380);
  assert.equal(state.lyricState.lineText, '世界');
  assert.deepEqual(savedOffsets, [250]);
  state = await capture.setLyricOffsetMs(3000);
  assert.equal(state.lyricOffsetMs, 3000);
  await assert.rejects(capture.setLyricOffsetMs(3001), /-3000.*3000/);
  await assert.rejects(capture.setLyricOffsetMs('not-a-number'), /数字/);
});

test('WeSing automatically follows newly created and moved caches without refresh or file events', async (t) => {
  const fixture = createFixture();
  const appData = path.join(fixture.root, 'Users', '测试用户', 'AppData', 'Roaming');
  const [first] = getWeSingCacheCandidates({ APPDATA: appData });
  const second = path.join(fixture.root, 'E', 'WeSingCache');
  let timestamp = 0;
  let sample;
  let discoveries = 0;
  let timelines = 0;
  const saved = [];
  const capture = createWeSingCapture({
    cachePath: first, platform: 'win32', now: () => timestamp,
    monitorFactory(callback) { sample = callback; return { start() {}, stop() {} }; },
    watchFactory: () => ({ close() {} }),
    onTimeline: () => { timelines += 1; },
    discoverCachePath(input) {
      discoveries += 1;
      return discoverWeSingCachePath({ ...input, candidates: [first, second] });
    },
    saveCachePath: (value) => saved.push(value),
  });
  t.after(() => { capture.stop(); fs.rmSync(fixture.root, { recursive: true, force: true }); });
  const sendSample = async (currentSec = 1) => {
    sample({ detected: true, title: '测试歌曲', currentSec, totalSec: 8 });
    await capture.waitForRefresh();
  };
  await capture.setActive(true);
  await sendSample();
  assert.equal(capture.getStatus().cacheReady, false);

  fs.cpSync(path.join(fixture.cachePath, 'Log'), path.join(first, 'Log'), { recursive: true });
  timestamp = 3001;
  await sendSample();
  assert.equal(capture.getStatus().cacheReady, true);
  assert.equal(capture.getStatus().qrcReady, false, 'the log can arrive before the lyrics download');
  fs.cpSync(path.join(fixture.cachePath, 'WeSingDL'), path.join(first, 'WeSingDL'), { recursive: true });
  timestamp = 6002;
  await sendSample();
  assert.equal(capture.getStatus().qrcReady, true, 'the first download is picked up automatically');
  assert.equal(capture.getStatus().songMid, fixture.mid);

  fs.cpSync(fixture.cachePath, second, { recursive: true });
  writeRendition(second, 'moved-cover', '新版本', Date.now() / 1000 + 10);
  const beforeHealthyTick = discoveries;
  timestamp = 9003;
  await sendSample(2);
  assert.equal(discoveries, beforeHealthyTick, 'a healthy current directory does not trigger another drive scan');
  timestamp = 36003;
  await sendSample(3);
  assert.equal(capture.getStatus().cachePath, second, 'an existing old directory does not pin capture there');
  assert.equal(capture.getStatus().songMid, 'moved-cover');
  assert.equal(capture.getStatus().currentMs, 3130);
  assert.deepEqual(saved, [second]);

  writeRendition(second, 'next-cover', '再切版本', Date.now() / 1000 + 20);
  timestamp += 3001;
  await sendSample(0);
  await sendSample(1);
  assert.equal(capture.getStatus().songMid, 'next-cover', 'periodic identity checks recover missed file events');
  assert.equal(capture.getStatus().lyricState.lineText, '再切版本');
  const before = { discoveries, timelines };
  timestamp++;
  await sendSample(2);
  assert.equal(discoveries, before.discoveries, 'monitor samples are throttled');
  const logWork = { scans: 0, reads: 0 };
  const originalReadDir = fs.promises.readdir;
  const originalOpen = fs.promises.open;
  t.mock.method(fs.promises, 'readdir', async function (directory, ...args) {
    if (directory === path.join(second, 'Log', 'WeSing')) logWork.scans += 1;
    return Reflect.apply(originalReadDir, this, [directory, ...args]);
  });
  t.mock.method(fs.promises, 'open', async function (file, ...args) {
    if (path.extname(file) === '.log') logWork.reads += 1;
    return Reflect.apply(originalOpen, this, [file, ...args]);
  });
  timestamp += 3000;
  await sendSample(3);
  assert.equal(timelines, before.timelines, 'an unchanged cache does not reload lyrics');
  assert.equal(capture.getStatus().currentMs, 3130);
  assert.deepEqual(saved, [second], 'an unchanged path is not saved again');
  assert.equal(logWork.scans, 1, 'discovery and identity checks share one directory snapshot per refresh');
  assert.equal(logWork.reads, 0, 'unchanged logs are not reopened after missed-event recovery');
});
