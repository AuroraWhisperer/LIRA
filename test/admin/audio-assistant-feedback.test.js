'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');
const entry = path.resolve('public/js/admin/audio-assistant-feedback.js');

const missingChannel = '没有空闲的独立原声通道；没有可用通道时可使用本地歌曲。';

test('a running player reports output only once its processed signal reaches the meter', async () => {
  const { formatAudioStatus, audioMeterPercent } = await loadModuleExports(entry);
  const player = { ready: true, running: true, source: 'auto', status: '正在处理当前歌曲', inputLevel: 0, level: 0 };
  assert.match(formatAudioStatus(player), /等待播放器声音/);
  player.inputLevel = 0.004;
  assert.match(formatAudioStatus(player), /暂无输出信号/);
  player.level = 0.0027;
  assert.ok(audioMeterPercent(player.level) > 0);
  assert.match(formatAudioStatus(player), /正在实时输出/);
  assert.match(formatAudioStatus({ ...player, settings: { volume: 0 } }), /音量为 0/);
});

test('component errors keep their specific guidance without exposing native diagnostics', async () => {
  const { formatAudioFailure } = await loadModuleExports(entry);
  const diagnostic = 'private-fixture-path/worker.exe';
  for (const [reason, guidance] of [
    ['找不到音频组件', /重新检查组件文件/],
    ['音频组件已关闭', /重新打开 LIRA/],
    ['下载音频组件需要 LIRA 账号授权', /授权/],
    ['这台设备不支持音频组件', /不支持/],
    ['音频组件准备失败', /系统与关于.*重试/],
  ]) {
    const { message } = formatAudioFailure(`${reason}。\n${diagnostic}`, 'get');
    assert.match(message, guidance);
    assert.ok(!message.includes(diagnostic));
  }
  assert.ok(!formatAudioFailure(diagnostic, 'get').message.includes(diagnostic));
});

test('unknown startup failures retain only the current attempt phase and a bounded system code', async () => {
  const { createAudioFeedback } = await loadModuleExports(entry);
  const notices = [];
  const feedback = createAudioFeedback(message => notices.push(message));
  const confirming = '正在确认最终输出；若播放器暂停，请继续播放。';
  const identifying = '正在识别播放器的当前歌曲。';
  const routing = '正在检查播放器通道；可随时关闭当前歌曲处理。';
  const engine = '正在启动音频处理…';
  function attempt(source, stages, error) {
    feedback.begin();
    const state = { ready: true, source, song: 'private-song-title', starting: true };
    for (const status of stages) feedback.receive({ ...state, status });
    // The native failure stops first, then publishes the error before replying.
    const stopped = { ...state, status: '当前歌曲处理已关闭' };
    feedback.receive(stopped);
    const failed = { ...stopped, status: `${error}\n${stopped.status}` };
    feedback.receive(failed);
    feedback.receive({ ...failed, starting: false });
    feedback.finish('start', { ok: false, error });
    const count = notices.length;
    feedback.receive({ ...failed, starting: false });
    assert.equal(notices.length, count, 'The following state must not repeat or replace the command failure');
    return notices.at(-1);
  }

  const qq = attempt('pid:41', [confirming, routing], 'Unknown native failure (0x80004005) C:\\private\\song.mp3');
  assert.match(qq, /切换原声通道/);
  assert.match(qq, /0x80004005/);
  assert.doesNotMatch(qq, /Unknown native failure|private|song\.mp3|检查音乐来源|换一首本地歌曲/);

  const netease = attempt('pid:42', [confirming, identifying], 'private-song-title');
  assert.match(netease, /识别当前歌曲/);
  assert.doesNotMatch(netease, /确认播放器原输出|切换原声通道|0x80004005|private-song-title/);

  const retried = attempt('pid:42', [confirming, routing, engine], 'Unknown native failure');
  assert.match(retried, /启动音频引擎/);
  assert.doesNotMatch(retried, /识别当前歌曲|切换原声通道/);

  const unreported = attempt('pid:42', [], 'private-path HRESULT=-2147467259 0x800040050 0x80004005suffix');
  assert.match(unreported, /未收到启动阶段/);
  assert.doesNotMatch(unreported, /启动音频引擎|private|2147467259|0x|输入设备|独占/);
  assert.equal(notices.length, 4, 'Each explicit retry must report its own failure once');
});

test('restored deferred recovery stays inline during startup and polling, but an explicit retry gives feedback', async () => {
  const { createAudioFeedback } = await loadModuleExports(entry);
  const notices = [];
  const feedback = createAudioFeedback((message, options) => notices.push({ message, options }));
  feedback.receive({ ready: false, status: '电音助手尚未启动。' });
  const state = { ready: true, running: false, pendingRecovery: true, status: '音乐来源和设备已刷新。' };
  feedback.begin();
  feedback.receive(state);
  feedback.finish('get', { ok: true });
  for (const op of ['refresh', 'configure']) {
    feedback.begin();
    feedback.receive(state);
    feedback.finish(op, { ok: true });
  }
  state.status = '后台将在播放器下次启动时恢复原声。';
  for (let i = 0; i < 20; i++) feedback.receive({ ...state });
  assert.equal(notices.length, 0, 'A saved recovery task is not a new failure in the current playback');
  feedback.begin();
  feedback.receive(state);
  feedback.finish('recover', { ok: true });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].options.type, 'warning');
  feedback.receive({ ...state });
  assert.equal(notices.length, 1);
});

test('new deferred recovery still warns after processing, including when old recovery tasks are present', async () => {
  const { createAudioFeedback } = await loadModuleExports(entry);
  for (const inheritedRecovery of [false, true]) {
    const notices = [];
    const feedback = createAudioFeedback((message) => notices.push(message));
    const state = { ready: true, pendingRecovery: inheritedRecovery, status: '音乐来源和设备已刷新。' };
    feedback.receive(state);
    feedback.receive({ ...state, starting: true, status: '正在启动音频处理…' });
    feedback.receive({ ...state, running: true, status: '原声已隔离 · 等待播放器声音' });
    assert.equal(notices.length, 0, 'Existing recovery work must not interrupt the next processing session');
    const stopped = { ...state, pendingRecovery: true, status: '已停止；后台将在播放器下次启动时恢复原声。' };
    feedback.receive(stopped);
    feedback.receive(stopped);
    assert.equal(notices.length, 1, 'Recovery needed after the current session must still be announced');
  }
});

test('a real recovery failure is reported even in the first startup snapshot', async () => {
  const { createAudioFeedback } = await loadModuleExports(entry);
  const notices = [];
  const feedback = createAudioFeedback((message, options) => notices.push({ message, options }));
  feedback.begin();
  feedback.receive({ ready: true, pendingRecovery: true, status: '原声通道恢复未完成：native error' });
  feedback.finish('get', { ok: true });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].options.type, 'error');
});

test('a closed player with restored channels needs no warning or manual restart', async () => {
  const { createAudioFeedback } = await loadModuleExports(entry);
  const notices = [];
  const feedback = createAudioFeedback((message, options) => notices.push({ message, options }));
  const state = { ready: true, pendingRecovery: true, recoveryDeferred: true,
    status: '原声通道已恢复；播放器的输出设置将在下次播放时自动还原。' };
  feedback.receive({ ...state, running: true, status: '正在处理当前歌曲' });
  feedback.begin();
  feedback.receive(state);
  feedback.finish('stop', { ok: true });
  for (let i = 0; i < 20; i++) feedback.receive({ ...state });
  assert.equal(notices.length, 0, 'Normal background cleanup must not be announced as a failure');
  feedback.begin();
  feedback.receive(state);
  feedback.finish('recover', { ok: true });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].options.type, 'info');
  feedback.receive(state);
  assert.equal(notices.length, 1);

  const failed = { ...state, recoveryDeferred: false, status: '原声通道恢复未完成：test error' };
  feedback.receive(failed);
  assert.equal(notices.at(-1).options.type, 'error');
  feedback.receive({ ...failed, recoveryDeferred: true });
  assert.equal(notices.at(-1).options.type, 'error', 'Actual errors must take precedence over deferred flags');
});

test('command failures and repeated background states produce one toast, while an explicit retry can notify again', async () => {
  const { createAudioFeedback } = await loadModuleExports(entry);
  const occupied = '原声通道正被其他活跃音频会话占用。 通道信息：所选原声通道：隔离输出；'
    + 'Windows 活跃音频会话：QQMusic（PID 52）、系统音频会话（PID 0）、未知进程的音频会话（PID 71）。活跃会话不代表正在发声。';
  const migration = '播放器未切入原声通道。 通道信息：所选原声通道：隔离输出；'
    + '播放器活跃会话所在通道：扬声器 A、耳机 B。\nC:\\private\\player.exe';
  for (const [error, facts] of [
    [missingChannel, []],
    [occupied, ['隔离输出', 'QQMusic（PID 52）', '系统音频会话（PID 0）', '未知进程的音频会话（PID 71）']],
    [migration, ['隔离输出', '扬声器 A', '耳机 B']],
  ]) {
    const notices = [];
    const feedback = createAudioFeedback((message, options) => notices.push({ message, options }));
    const state = { ready: true, pendingRecovery: true,
      status: `${error}\n已停止；后台将在播放器下次启动时恢复原声。` };
    feedback.begin();
    feedback.receive(state);
    feedback.receive(state);
    assert.equal(notices.length, 0, 'Wait for the pending operation result instead of announcing its state twice');
    feedback.finish('start', { ok: false, error });
    for (let i = 0; i < 30; i++) feedback.receive(state);
    feedback.receive({ ...state, status: '后台将在播放器下次启动时恢复原声。' });
    assert.equal(notices.length, 1, 'Recovery polling must not replace the failure toast or restart its timer');
    assert.equal(notices[0].options.type, 'error');
    for (const fact of facts) assert.ok(notices[0].message.includes(fact), `The failure must retain ${fact}`);
    assert.doesNotMatch(notices[0].message, /private|player\.exe/);
    feedback.begin();
    feedback.receive(state);
    feedback.finish('start', { ok: false, error });
    assert.equal(notices.length, 2, 'A fresh attempt must give feedback even after the old toast expires');
  }
});

test('asynchronous failures, safe automatic stops and deferred recovery notify without a failed command', async () => {
  const { createAudioFeedback } = await loadModuleExports(entry);
  const notices = [];
  let closed = 0;
  const feedback = createAudioFeedback((message, options) => {
    notices.push({ message, options });
    return { close: () => closed++ };
  });
  feedback.receive({ ready: false, status: '电音助手尚未启动。' });
  feedback.receive({ ready: true, status: '音乐来源和设备已刷新。' });
  feedback.receive({ ready: true, running: true, status: '原声已隔离 · 等待播放器声音' });
  assert.equal(notices.length, 0, 'Normal playback and successful refresh stay quiet');
  const disconnected = { ready: false, status: 'Worker exited unexpectedly' };
  feedback.receive(disconnected);
  feedback.receive(disconnected);
  assert.equal(notices.length, 1);
  feedback.receive({ ready: true, status: '当前歌曲处理已关闭' });
  feedback.receive({ ready: true, status: '歌曲或播放器已切换，需要处理时请重新开启。\n当前歌曲处理已关闭' });
  assert.equal(notices.at(-1).options.type, 'info');
  feedback.begin();
  feedback.receive({ ready: true, pendingRecovery: true, status: '原声恢复未完成：native error' });
  feedback.finish('recover', { ok: true });
  assert.equal(notices.at(-1).options.type, 'error', 'The native recovery command can succeed while its state reports a failure');
  feedback.begin();
  feedback.receive({ ready: true, pendingRecovery: true, status: '后台将在播放器下次启动时恢复原声。' });
  feedback.finish('recover', { ok: true });
  assert.equal(notices.at(-1).options.type, 'warning');
  const count = notices.length;
  feedback.dispose();
  feedback.receive(disconnected);
  feedback.fail('file');
  assert.equal(notices.length, count);
  assert.equal(closed, 1);
});
