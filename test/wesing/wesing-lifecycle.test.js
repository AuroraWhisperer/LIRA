'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createScratchDirectory } = require('../helpers/scratch-directory');
const { ensureWeSingCacheDirectory } = require('../../src/music/wesing-cache');
const { createPowerShellWeSingMonitor } = require('../../src/music/wesing-monitor');
const { createWeSingOnlineLyricResolver } = require('../../src/music/wesing-online-lyrics');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function load(file, replacements) {
  const filename = require.resolve(`../../src/music/${file}`);
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  vm.compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'])(
    (id) => replacements[id] || localRequire(id),
    module,
  );
  return module.exports;
}

const cachePath = path.join(os.tmpdir(), 'lira-wesing-lifecycle-synthetic', 'WeSingCache');
const cache = {
  ...require('../../src/music/wesing-cache'),
  ensureWeSingCacheDirectory: async (value) => value,
  createWeSingCacheReader: () => ({
    read: async () => ({ cacheReady: false, log: null, logEntry: null }),
    clear() {},
  }),
  isDirectory: async () => false,
};

function captureFixture(t, overrides = {}, options = {}) {
  const samples = [];
  const states = [];
  const timelines = [];
  const { createWeSingCapture } = load('wesing-capture-engine', {
    './wesing-cache': cache,
    './wesing-qrc-watcher': {
      createWeSingQrcWatcher: () => ({ sync: async () => {}, stop() {} }),
    },
    ...overrides,
  });
  const capture = createWeSingCapture({
    cachePath,
    platform: 'win32',
    now: () => 0,
    onState: (value) => states.push(value),
    onTimeline: (value) => timelines.push(value),
    monitorFactory(callback) {
      samples.push(callback);
      return { start() {}, stop() {} };
    },
    ...options,
  });
  t.after(() => capture.stop());
  return { capture, samples, states, timelines };
}

function monitorChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => child.emit('exit', null);
  return child;
}

test('WeSing manual detection restarts an exited monitor once and ignores old process callbacks', async (t) => {
  const children = [];
  const f = captureFixture(t, {}, {
    monitorFactory: (callback) => createPowerShellWeSingMonitor(callback, {
      spawn() { const child = monitorChild(); children.push(child); return child; },
    }),
  });
  await f.capture.setActive(true);
  children[0].stdout.write('{"detected":');
  children[0].stderr.write('old process failure');
  children[0].emit('exit', 1);
  assert.equal(f.capture.getStatus().status, 'error');
  await Promise.all([f.capture.refresh(), f.capture.setActive(true)]);
  assert.equal(children.length, 2, 'concurrent manual detection shares the running replacement');
  children[0].emit('error', new Error('late old error'));
  children[0].emit('exit', 1);
  children[0].stdout.write('true,"title":"旧进程"}\n');
  children[1].stdout.write('{"detected":true,"title":"","currentSec":0}\n');
  assert.equal(f.capture.getStatus().platformDetected, true);
  assert.equal(f.capture.getStatus().trackTitle, '');
  assert.equal(f.capture.getStatus().status, 'waiting');
  await f.capture.refresh();
  assert.equal(children.length, 2, 'a late old exit must not clear the replacement process');
  f.capture.stop();
  children[1].stdout.write('{"detected":true,"title":"停止后的样本"}\n');
  await f.capture.refresh();
  assert.equal(children.length, 2, 'refresh after stop must not restart monitoring');
  assert.equal(f.capture.getStatus().active, false);
  assert.equal(f.capture.getStatus().trackTitle, '');
});

for (const failure of ['throw', 'error']) {
  test(`WeSing manual detection recovers from a monitor spawn ${failure}`, async (t) => {
    let spawns = 0;
    const children = [];
    const f = captureFixture(t, {}, {
      monitorFactory: (callback) => createPowerShellWeSingMonitor(callback, {
        spawn() {
          spawns += 1;
          if (spawns === 1 && failure === 'throw') throw new Error('temporary spawn failure');
          const child = monitorChild(); children.push(child); return child;
        },
      }),
    });
    await f.capture.setActive(true);
    if (failure === 'error') children[0].emit('error', new Error('temporary spawn failure'));
    assert.equal(spawns, 1, 'one manual action makes at most one process launch attempt');
    assert.equal(f.capture.getStatus().status, 'error');
    await f.capture.refresh();
    assert.equal(spawns, 2);
    children.at(-1).stdout.write('{"detected":true,"title":""}\n');
    assert.equal(f.capture.getStatus().platformDetected, true);
  });
}

for (const fails of [false, true]) {
  test(`WeSing ignores a superseded cache discovery ${fails ? 'failure' : 'success'}`, async (t) => {
    const pending = deferred();
    let calls = 0;
    const saved = [];
    const f = captureFixture(t, {}, {
      discoverCachePath: () => (++calls === 1 ? pending.promise : ''),
      saveCachePath: (value) => saved.push(value),
    });
    const oldStart = f.capture.setActive(true);
    await new Promise(setImmediate);
    await f.capture.setActive(false);
    await f.capture.setActive(true);
    if (fails) pending.reject(new Error('old directory error'));
    else pending.resolve(cachePath);
    await oldStart;
    assert.equal(f.samples.length, 2);
    assert.deepEqual(saved, []);
    assert.equal(f.capture.getStatus().active, true);
    assert.equal(f.capture.getStatus().status, 'waiting');
    await f.capture.setActive(false);
    await f.capture.setActive(true);
    f.samples[0]({ detected: true, title: '旧监视样本' });
    assert.equal(f.capture.getStatus().trackTitle, '');
  });
}

test('WeSing shares concurrent discovery and persists its unique result once', async (t) => {
  const pending = deferred();
  const discoveredPath = path.join(path.dirname(cachePath), 'found', 'WeSingCache');
  const saved = [];
  let calls = 0;
  const f = captureFixture(t, {}, {
    discoverCachePath: () => { calls += 1; return pending.promise; },
    saveCachePath: (value) => saved.push(value),
  });
  const starting = f.capture.setActive(true);
  const refreshing = f.capture.refresh();
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  pending.resolve(discoveredPath);
  await Promise.all([starting, refreshing]);
  assert.deepEqual(saved, [discoveredPath]);
  assert.equal(f.capture.getStatus().cachePath, discoveredPath);
  assert.equal(f.capture.getStatus().cacheReady, true);
});

test('WeSing manual selection wins over pending automatic discovery', async (t) => {
  const pending = deferred();
  const manualPath = path.join(path.dirname(cachePath), 'manual', 'WeSingCache');
  const saved = [];
  const f = captureFixture(t, {}, {
    discoverCachePath: () => pending.promise,
    saveCachePath: (value) => saved.push(value),
  });
  const starting = f.capture.setActive(true);
  await new Promise(setImmediate);
  await f.capture.setCachePath(manualPath);
  pending.resolve(cachePath);
  await starting;
  assert.deepEqual(saved, [manualPath]);
  assert.equal(f.capture.getStatus().cachePath, manualPath);
});

test('WeSing recovers from a failed automatic save through manual configuration', async (t) => {
  let saves = 0;
  const manualPath = path.join(path.dirname(cachePath), 'manual', 'WeSingCache');
  const f = captureFixture(t, {}, {
    discoverCachePath: async () => cachePath,
    saveCachePath: async () => { if (++saves === 1) throw new Error('save failed'); },
  });
  await assert.rejects(f.capture.setActive(true), /save failed/);
  assert.equal(f.capture.getStatus().cacheReady, false);
  await f.capture.setCachePath(manualPath);
  assert.equal(f.capture.getStatus().cachePath, manualPath);
  assert.equal(saves, 2);
});

test('WeSing does not discover on inactive or unsupported captures', async (t) => {
  let calls = 0;
  const f = captureFixture(t, {}, {
    platform: 'linux',
    discoverCachePath: async () => { calls += 1; return cachePath; },
  });
  await f.capture.refresh();
  await f.capture.setActive(true);
  await f.capture.refresh();
  assert.equal(calls, 0);
});

test('WeSing automatically retries a failed cache save on a later monitor sample', async (t) => {
  let timestamp = 0;
  let available = false;
  let attempts = 0;
  const discoveredPath = path.join(path.dirname(cachePath), 'automatic', 'WeSingCache');
  const f = captureFixture(t, {
    './wesing-lyric-resolver': { resolveWeSingLyrics: async () => ({ result: null }) },
  }, {
    now: () => timestamp,
    discoverCachePath: async () => available ? discoveredPath : '',
    saveCachePath: async () => { if (++attempts === 1) throw new Error('temporary save failure'); },
  });
  await f.capture.setActive(true);
  available = true;
  const sample = { detected: true, title: '春泥', currentSec: 1, totalSec: 250 };
  f.samples[0](sample);
  await f.capture.waitForRefresh();
  assert.equal(f.capture.getStatus().cachePath, cachePath);
  timestamp = 3001;
  f.samples[0](sample);
  await f.capture.waitForRefresh();
  assert.equal(f.capture.getStatus().cachePath, discoveredPath);
  assert.equal(attempts, 2);
});

for (const interruptedAt of ['queue', 'validation', 'save']) {
  test(`WeSing resumes a discovered cache after window loss during ${interruptedAt}`, async (t) => {
    const entered = deferred();
    const release = deferred();
    const discovered = deferred();
    const automaticPath = path.join(path.dirname(cachePath), 'automatic', 'WeSingCache');
    let invalidManualPath;
    let timestamp = 0;
    let persistedPath = cachePath;
    let block = true;
    let driveScans = 0;
    let songMid = 'before-close';
    const f = captureFixture(t, {
      './wesing-cache': {
        ...cache,
        async ensureWeSingCacheDirectory(value) {
          if (block && (interruptedAt === 'validation' && value === automaticPath || value === invalidManualPath)) {
            block = false; entered.resolve(); await release.promise;
          }
          if (value === invalidManualPath) return ensureWeSingCacheDirectory(value);
          return value;
        },
        createWeSingCacheReader: () => ({
          read: async value => ({ cacheReady: value === automaticPath, logEntry: { mid: songMid } }),
          loadLyrics: async ({ logEntry }) => ({ songMid: logEntry.mid, artists: [], durationMs: 60000,
            lines: [{ startMs: 0, endMs: 60000, text: logEntry.mid }] }),
          clear() {},
        }),
      },
    }, {
      now: () => timestamp,
      setTimer: () => ({ unref() {} }), clearTimer() {},
      async discoverCachePath({ includeDriveRoots, hintedPaths }) {
        if (!includeDriveRoots) return hintedPaths.includes(automaticPath) ? automaticPath : '';
        driveScans += 1;
        discovered.resolve();
        return automaticPath;
      },
      async saveCachePath(value) {
        if (block && interruptedAt === 'save' && value === automaticPath) {
          block = false; entered.resolve(); await release.promise;
        }
        persistedPath = value;
      },
    });
    await f.capture.setActive(true);
    const song = { detected: true, title: '同名歌曲', currentSec: 1, totalSec: 60 };
    let queued;
    if (interruptedAt === 'queue') {
      invalidManualPath = path.join(createScratchDirectory('wesing-invalid-manual-', t), 'WeSingCache');
      fs.mkdirSync(invalidManualPath);
      queued = assert.rejects(f.capture.setCachePath(invalidManualPath));
      await entered.promise;
    }
    f.samples[0](song);
    const oldRefresh = f.capture.waitForRefresh();
    await discovered.promise;
    if (interruptedAt === 'queue') await new Promise(setImmediate);
    else await entered.promise;
    f.samples[0]({ detected: false });
    songMid = 'reopened';
    timestamp = 1000;
    f.samples[0](song);
    release.resolve();
    await Promise.all([oldRefresh, queued]);
    await f.capture.waitForRefresh();
    timestamp = 4000;
    f.samples[0](song);
    await f.capture.waitForRefresh();
    assert.equal(f.capture.getStatus().cachePath, automaticPath);
    assert.equal(persistedPath, automaticPath, 'runtime and persisted directory agree after resumption');
    assert.equal(f.capture.getStatus().lyricState.lineText, 'reopened');
    assert.ok(!f.timelines.some(timeline => timeline.lines.some(line => line.text === 'before-close')));
    assert.equal(driveScans, 1, 'the already discovered path does not require another fixed-disk scan');
  });
}

test('WeSing manual configuration supersedes a discovered path whose save was interrupted by window loss', async (t) => {
  const entered = deferred();
  const release = deferred();
  const automaticPath = path.join(path.dirname(cachePath), 'automatic', 'WeSingCache');
  const manualPath = path.join(path.dirname(cachePath), 'manual', 'WeSingCache');
  let timestamp = 0;
  let persistedPath = cachePath;
  let driveScans = 0;
  const f = captureFixture(t, {}, {
    now: () => timestamp,
    setTimer: () => ({ unref() {} }), clearTimer() {},
    discoverCachePath({ includeDriveRoots, hintedPaths }) {
      if (!includeDriveRoots) return hintedPaths.includes(automaticPath) ? automaticPath : '';
      driveScans += 1;
      return automaticPath;
    },
    async saveCachePath(value) {
      if (value === automaticPath) { entered.resolve(); await release.promise; }
      persistedPath = value;
    },
  });
  await f.capture.setActive(true);
  const song = { detected: true, title: '同名歌曲', currentSec: 1, totalSec: 60 };
  f.samples[0](song);
  const oldRefresh = f.capture.waitForRefresh();
  await entered.promise;
  f.samples[0]({ detected: false });
  const manual = f.capture.setCachePath(manualPath);
  timestamp = 1000;
  f.samples[0](song);
  release.resolve();
  await Promise.all([oldRefresh, manual]);
  timestamp = 4000;
  f.samples[0](song);
  await f.capture.waitForRefresh();
  assert.equal(persistedPath, manualPath);
  assert.equal(f.capture.getStatus().cachePath, manualPath);
  assert.equal(driveScans, 1);
});

for (const change of ['title', 'stop', 'manual']) {
  test(`WeSing ignores an automatic directory result after ${change} changes`, async (t) => {
    const pending = deferred();
    const saved = [];
    let requests = 0;
    const automaticPath = path.join(path.dirname(cachePath), 'automatic', 'WeSingCache');
    const manualPath = path.join(path.dirname(cachePath), 'manual', 'WeSingCache');
    const f = captureFixture(t, {
      './wesing-lyric-resolver': { resolveWeSingLyrics: async () => ({ result: null }) },
    }, {
      discoverCachePath: () => ++requests === 1 ? '' : pending.promise,
      saveCachePath: (value) => saved.push(value),
    });
    await f.capture.setActive(true);
    f.samples[0]({ detected: true, title: '天若有情', currentSec: 1 });
    const refreshing = f.capture.waitForRefresh();
    await new Promise(setImmediate);
    if (change === 'title') f.samples[0]({ detected: true, title: '春泥', currentSec: 0 });
    if (change === 'stop') f.capture.stop();
    if (change === 'manual') await f.capture.setCachePath(manualPath);
    pending.resolve(automaticPath);
    await refreshing;
    assert.deepEqual(saved, change === 'manual' ? [manualPath] : []);
    assert.equal(f.capture.getStatus().cachePath, change === 'manual' ? manualPath : cachePath);
  });
}

for (const stop of ['disable', 'stop']) {
  test(`WeSing ${stop} invalidates an old lyric result even after reactivation`, async (t) => {
    const pending = deferred();
    let calls = 0;
    const f = captureFixture(t, {
      './wesing-lyric-resolver': {
        resolveWeSingLyrics: () => (++calls === 1 ? pending.promise : Promise.resolve({ result: null })),
      },
    });
    await f.capture.setActive(true);
    f.samples[0]({
      detected: true,
      title: '测试歌曲',
      currentSec: 0,
      totalSec: 8,
    });
    const oldRefresh = f.capture.waitForRefresh();
    if (stop === 'disable') await f.capture.setActive(false);
    else f.capture.stop();
    await f.capture.setActive(true);
    const state = f.capture.getStatus();
    const events = [f.states.length, f.timelines.length];
    pending.resolve({
      result: {
        lines: [{ startMs: 0, endMs: 8000, text: '旧歌词' }],
        artists: [],
        durationMs: 8000,
      },
    });
    await oldRefresh;
    assert.deepEqual(f.capture.getStatus(), state);
    assert.deepEqual([f.states.length, f.timelines.length], events);
  });
}

for (const reopenFirst of [false, true]) {
  test(`WeSing drops a late lyric when the same song reopens ${reopenFirst ? 'before' : 'after'} its reply`, async (t) => {
    const oldLyrics = deferred();
    const started = deferred();
    const song = { detected: true, title: '测试歌曲', currentSec: 1, totalSec: 60 };
    const lines = text => ({ source: 'qq', lines: [{ startMs: 0, endMs: 60000, text }] });
    let requests = 0;
    const f = captureFixture(t, {}, {
      resolveFallbackLyrics: createWeSingOnlineLyricResolver({
        registry: {}, platforms: ['qq'],
        catalogService: { searchMusicTracks: async () => ({ tracks: [
          { source: 'qq', sourceTrackId: 'test', title: song.title, artists: [], durationMs: 60000 },
        ] }) },
        lyricsService: { getMusicTrackLyrics() {
          if (++requests > 1) return lines('重开的歌词');
          started.resolve();
          return oldLyrics.promise;
        } },
      }),
    });
    await f.capture.setActive(true);
    const sample = f.samples[0];
    sample(song);
    const oldRefresh = f.capture.waitForRefresh();
    await started.promise;
    sample({ detected: false });
    const events = [f.states.length, f.timelines.length];
    if (reopenFirst) {
      sample(song);
      await new Promise(setImmediate);
    }
    oldLyrics.resolve(lines('旧歌第一行'));
    await oldRefresh;
    if (!reopenFirst) {
      assert.equal(f.capture.getStatus().status, 'waiting');
      assert.deepEqual([f.states.length, f.timelines.length], events);
      await f.capture.refresh();
      assert.equal(requests, 1, 'manual cache detection while the window is absent');
      sample(song);
    }
    await f.capture.waitForRefresh();
    assert.equal(f.capture.getStatus().lyricState.lineText, '重开的歌词');
    assert.ok(!f.timelines.some(timeline => timeline.lines.some(line => line.text === '旧歌第一行')));
    assert.ok(!f.states.some(state => state.lyricState.lineText === '旧歌第一行'));

    sample({ detected: false });
    sample(song);
    await f.capture.waitForRefresh();
    assert.equal(f.capture.getStatus().status, 'ready');
    assert.equal(f.capture.getStatus().lyricState.lineText, '重开的歌词');
    assert.equal(requests, 2, 'a completed same-song match can be reused');
  });
}

test('WeSing keeps the reopened rendition when an earlier same-title cache scan finishes', async (t) => {
  let mid = 'first';
  let delayNextRead = false;
  let watcher;
  const reading = deferred();
  const release = deferred();
  const f = captureFixture(t, {
    './wesing-cache': { ...cache, createWeSingCacheReader: () => ({
      async read() {
        const logEntry = { mid };
        if (delayNextRead) {
          delayNextRead = false;
          reading.resolve();
          await release.promise;
        }
        return { cacheReady: true, logEntry };
      },
      loadLyrics: async ({ logEntry }) => ({ songMid: logEntry.mid, artists: [], durationMs: 60000,
        lines: [{ startMs: 0, endMs: 60000, text: logEntry.mid }] }),
      clear() {},
    }) },
    './wesing-qrc-watcher': { createWeSingQrcWatcher(options) {
      watcher = options;
      return { sync: async () => {}, stop() {} };
    } },
  }, { discoverCachePath: async () => '' });
  await f.capture.setActive(true);
  const song = { detected: true, title: '同名歌曲', currentSec: 1, totalSec: 60 };
  f.samples[0](song);
  await f.capture.waitForRefresh();
  assert.equal(f.capture.getStatus().songMid, 'first');
  delayNextRead = true;
  const oldScan = f.capture.refresh();
  await reading.promise;
  f.samples[0]({ detected: false });
  delayNextRead = true;
  const scanWhileClosed = f.capture.refresh();
  mid = 'second';
  watcher.onRefresh();
  watcher.onSongChange();
  await f.capture.waitForRefresh();
  assert.equal(f.capture.getStatus().status, 'waiting');
  f.samples[0](song);
  await f.capture.waitForRefresh();
  assert.equal(f.capture.getStatus().songMid, 'second');
  release.resolve();
  await Promise.all([oldScan, scanWhileClosed]);
  assert.equal(f.capture.getStatus().lyricState.lineText, 'second');
});

test('WeSing same-title rendition change invalidates an older lyric request', async (t) => {
  const pending = deferred();
  let onSongChange;
  let calls = 0;
  const lyricResult = (mid) => ({ songMid: mid, result: {
    songMid: mid, artists: [mid], durationMs: 60000,
    lines: [{ startMs: 1000, endMs: 60000, text: mid }],
  } });
  const f = captureFixture(t, {
    './wesing-cache': { ...cache, createWeSingCacheReader: () => ({
      read: async () => ({ cacheReady: false, log: null, logEntry: { mid: 'alin' } }),
      clear() {},
    }) },
    './wesing-qrc-watcher': { createWeSingQrcWatcher(options) {
      onSongChange = options.onSongChange;
      return { sync: async () => {}, stop() {} };
    } },
    './wesing-lyric-resolver': {
      resolveWeSingLyrics: () => ++calls === 1 ? pending.promise : Promise.resolve(lyricResult('alin')),
    },
  });
  await f.capture.setActive(true);
  f.samples[0]({ detected: true, title: '天若有情', currentSec: 30, totalSec: 60 });
  const oldRefresh = f.capture.waitForRefresh();
  onSongChange();
  await f.capture.waitForRefresh();
  const current = f.capture.getStatus();
  assert.equal(current.songMid, 'alin');
  assert.equal(current.currentMs, 0);
  pending.resolve(lyricResult('en'));
  await oldRefresh;
  assert.deepEqual(f.capture.getStatus(), current);
});

test('WeSing manual refresh does not reuse a log entry after the playing title changes', async (t) => {
  const pending = deferred();
  let holdRead = false;
  const snapshot = (title) => ({ cacheReady: true, logEntry: { mid: title, songName: title } });
  const f = captureFixture(t, {
    './wesing-cache': { ...cache, createWeSingCacheReader: () => ({
      read: async (_path, title) => {
        if (holdRead) { holdRead = false; return pending.promise; }
        return snapshot(title);
      },
      clear() {},
    }) },
    './wesing-lyric-resolver': { async resolveWeSingLyrics({ cachePath, title, logEntry, readLogEntry }) {
      const entry = logEntry === undefined ? await readLogEntry(cachePath, title) : logEntry;
      return { songMid: entry.mid, result: { songMid: entry.mid, artists: [], durationMs: 5000,
        lines: [{ startMs: 0, endMs: 5000, text: entry.songName }] } };
    } },
  });
  await f.capture.setActive(true);
  f.samples[0]({ detected: true, title: 'first', currentSec: 0 });
  await f.capture.waitForRefresh();
  holdRead = true;
  const refreshing = f.capture.refresh({ discover: false });
  f.samples[0]({ detected: true, title: 'second', currentSec: 0 });
  await f.capture.waitForRefresh();
  pending.resolve(snapshot('first'));
  await refreshing;
  assert.equal(f.capture.getStatus().songMid, 'second');
  assert.equal(f.capture.getStatus().lyricState.lineText, 'second');
});

test('WeSing watcher cancels pending directory checks and keeps same-path listeners live', async () => {
  const pending = deferred();
  let calls = 0;
  let refreshes = 0;
  let songChecks = 0;
  let closed = 0;
  const events = [];
  const timers = [];
  const { createWeSingQrcWatcher } = load('wesing-qrc-watcher', {
    './wesing-cache': {
      isDirectory: () => (++calls === 1 ? pending.promise : Promise.resolve(true)),
    },
  });
  const watcher = createWeSingQrcWatcher({
    getCachePath: () => cachePath,
    isActive: () => true,
    watchFactory(_path, _options, callback) {
      events.push(callback);
      return {
        close() {
          closed += 1;
        },
      };
    },
    setTimer(callback) {
      timers.push(callback);
      return timers.length;
    },
    clearTimer() {},
    onRefresh() {
      refreshes += 1;
    },
    onSongChange() { songChecks += 1; },
  });
  try {
    const oldSync = watcher.sync();
    watcher.stop();
    await watcher.sync();
    pending.resolve(true);
    await oldSync;
    assert.equal(events.length, 1);
    await watcher.sync();
    events[0]('change', 'song.qrc');
    timers[0]();
    assert.equal(refreshes, 1);
    events[0]('change', 'song.qrc');
    watcher.stop();
    await watcher.sync();
    events[0]('change', 'old.qrc');
    timers[1]();
    assert.equal(refreshes, 1);
    assert.equal(timers.length, 2);
    assert.equal(closed, 1);
    events[1]('change', 'Log\\WeSing\\song.log');
    events[1]('change', 'Log\\WeSing\\song.log');
    assert.equal(timers.length, 3, 'continuous log writes do not postpone the scheduled check');
    timers[2]();
    assert.equal(songChecks, 1);
    events[1]('change', 'Log\\WeSing\\song.log');
    watcher.stop();
    timers[3]();
    assert.equal(songChecks, 1, 'stopped log callbacks cannot refresh a new capture');
  } finally {
    watcher.stop();
  }
});
