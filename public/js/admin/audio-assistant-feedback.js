'use strict';

import { toast } from '../shared/toast.js';

const START_PHASES = new Map([
  ['正在确认最终输出；若播放器暂停，请继续播放。', '确认播放器原输出'],
  ['正在识别播放器的当前歌曲。', '识别当前歌曲'],
  ['正在检查播放器通道；可随时关闭当前歌曲处理。', '切换原声通道'],
  ['正在启动音频处理…', '启动音频引擎'],
]);

// The existing desktop snapshot reports normal states and failures in the same status field.
const NORMAL_STATUSES = new Set([
  '', '电音助手尚未启动。', '选择音乐来源，开启当前歌曲的处理。', '音乐来源和设备已刷新。',
  '本地歌曲已就绪，开启当前歌曲即可处理。', '设置已保存。',
  ...START_PHASES.keys(), '正在处理当前歌曲', '当前歌曲处理已关闭', '当前歌曲处理已关闭，播放器输出已还原',
  '已停止；后台将在播放器下次启动时恢复原声。', '后台将在播放器下次启动时恢复原声。', '原声恢复完成。',
  '原声通道已恢复；播放器的输出设置将在下次播放时自动还原。', '正在恢复原声。',
  '正在试听原声', '正在处理本地歌曲', '原声已隔离 · 原声对比',
  '原声已隔离 · 正在输出处理后的音乐', '原声已隔离 · 等待播放器声音',
  '正在处理输入声音', '正在等待输入声音', '正在等待播放器声音',
]);

const OCCUPIED_CHANNEL = /原声通道正被|其他程序开始使用原声通道/;
const NO_SPARE_CHANNEL = /没有空闲的独立原声通道/;

const FAILURE_MESSAGES = [
  [/输入设备不可用|输入设备已停止/, '输入设备已断开或不可用。请检查连接和 Windows 麦克风访问设置，刷新设备后重新选择并开启「处理声音」。'],
  [/输入声道无效|所选输入声道不可用/, '所选声道无法使用。请刷新设备，将「输入声道」改为「自动」，或重新选择声卡上实际可用的声道。'],
  [/采集的播放设备与最终输出不能相同/, '声音会回送到采集设备。请换一个最终输出。'],
  [/0x88890004|AUDCLNT_E_DEVICE_INVALIDATED/i, '音频设备已断开或设置有变。请刷新设备后重试。'],
  [/0x8889000A|AUDCLNT_E_DEVICE_IN_USE/i, '其他程序正独占设备。请关闭独占输出或换一个设备。'],
  [/请从 Windows 桌面客户端/, '请在 Windows 版 LIRA 客户端中打开电音助手。'],
  [/仅检测到一个可用播放通道/, '只有一条播放通道。请接入另一条输出，或改用「本地文件」。'],
  [NO_SPARE_CHANNEL, '没有空闲的原声通道。请腾出一条播放通道，或改用「本地文件」。'],
  [/所选原声通道已断开/, '原声通道已断开。请重新连接，或将「原声通道」改为自动。'],
  [/输出设备不可用|输出设备已断开|WaveOut 设备已断开/, '所选输出不可用。请刷新设备，重新选择「最终输出」。'],
  [/所选 ASIO 输出声道不可用|ASIO 驱动不可用|ASIO 驱动不支持可用的播放格式/, '当前 ASIO 输出不可用。请检查声卡连接，或换一个最终输出。'],
  [/ASIO 最终输出需要指定独立原声通道/, '请为 ASIO 另选可单独静音的原声通道，或将「最终输出」改为自动。'],
  [/原声通道与最终输出不能相同/, '原声和最终输出用了同一条通道。请换一个最终输出。'],
  [OCCUPIED_CHANNEL, '其他程序正在使用原声通道。请释放这条通道，或选一条空闲通道。'],
  [/分轨需要播放器仅在一条原声通道播放/, '播放器正在向多个设备输出。请在播放器中只选一条原声通道。'],
  [/请先关闭当前歌曲的处理/, '声音还在处理中。请先关闭处理开关，再切换声音来源或设备。'],
  [/仍在处理或恢复中|另一个窗口正在处理或恢复|此前的恢复助手仍在运行/, '播放器或原声通道正在被另一个窗口使用或恢复。请先停止那个窗口的处理，等待原声恢复后再试。'],
  [/请先选择一首本地歌曲|本地歌曲不存在|请通过选择歌曲按钮/, '尚未选择歌曲，或之前的文件已不存在。请点击「选择歌曲」，重新打开本地音频文件。'],
  [/只支持单声道或双声道歌曲/, '这首歌曲的声道格式暂不支持。请选择单声道或双声道的音频文件。'],
  [/没有检测到播放器|播放器已退出/, '没有找到正在播放的音乐，或播放器已经退出。请先播放歌曲，再展开「声音来源」重新选择后开启处理。'],
  [/尚未识别当前歌曲/, '尚未识别到当前歌曲。请先播放歌曲，并在播放器中开启系统媒体信息或歌曲窗口标题；仍无法识别时，可改用「本地文件」。'],
  [/无法识别播放器/, '无法读取播放器信息。请以普通权限启动播放器和 LIRA，播放歌曲后重试。'],
  [/播放器同时向多个设备输出/, '播放器有多个输出。请在「最终输出」选你监听或直播采集的设备。'],
  [/播放器未切入原声通道/, '播放器仍在原设备播放。请将播放器输出改为系统默认的共享输出，再试一次。'],
  [/Windows 未应用播放器隔离路由/, 'Windows 没有应用播放器的输出设置，处理已取消。请在「音量混合器」中检查播放器输出设置，重新打开播放器后重试；仍失败时可改用「本地文件」。'],
  [/无法关闭原声通道直通/, '原声通道无法静音。请换一条可单独静音的通道，或改用「本地文件」。'],
  [/NVIDIA Broadcast 转发仍待恢复|NVIDIA Broadcast 转发恢复未完成/, '请打开 NVIDIA Broadcast，接回原来的扬声器，再点击「恢复原声」。'],
  [/无法确认 NVIDIA Broadcast|无法关闭 NVIDIA Broadcast|NVIDIA Broadcast 转发会话已变化/, '请在 NVIDIA Broadcast 的扬声器设置中选择实际听歌的设备，然后重新开启「当前歌曲」。'],
  [/原声通道被解除静音/, '原声通道已解除静音，处理已停止。请检查静音设置后重新开启。', 'warning'],
  [/歌曲已切换|歌曲或播放器已切换|已切换播放器/, '歌曲或播放器已切换，处理已自动关闭。需要继续处理时，请重新开启「当前歌曲」。', 'info'],
  [/外部实时处理需要 Windows/, '实时处理需要 Windows 10 2004 或更新版本，也支持 Windows 11。请更新 Windows，或将音乐来源改为「本地文件」。'],
  [/找不到音频组件/, '找不到音频组件，请重启 LIRA 以重新检查组件文件。'],
  [/音频组件已关闭/, '音频组件已关闭，请重新打开 LIRA。'],
  [/下载音频组件需要 LIRA 账号授权/, '下载音频组件需要 LIRA 账号授权，请确认授权后重试。'],
  [/这台设备不支持音频组件/, '这台设备不支持音频组件。'],
  [/音频组件准备失败/, '音频组件准备失败。请打开「百宝箱 → 设置 → 系统与关于」，在音频组件下载任务旁点击「重试」。'],
  [/音频组件未就绪|人声分离模型校验失败|缺少电音助手数据目录|未知电音助手启动方式|变调引擎初始化失败/, '音频处理组件缺失或损坏。请重新安装完整的 LIRA 客户端后再试。'],
  [/音频组件启动超时/, '音频组件启动超时。请重新打开电音助手；仍无法启动时，请重启客户端。'],
  [/音频操作超时/, '本次音频操作等待超时。请关闭「当前歌曲」，点击「恢复原声」后重试。'],
  [/打开播放器音频超时|没有获取到播放器音频/, '未能获取播放器的声音。请确认歌曲正在播放，关闭播放器的独占模式后重试。'],
  [/音频组件已退出|音频组件连接中断|电音助手正在关闭/, '音频组件已断开，暂时无法处理。请重新打开电音助手；若原声未恢复，请点击「恢复原声」。'],
  [/无法打开 Windows 音量混合器/, '无法打开系统音量混合器。请在 Windows 的「设置 → 系统 → 声音」中打开音量混合器。'],
  [/IPC_ARGUMENTS_INVALID|未知电音助手操作/, '本次音频设置未被接受。请重新选择设置后重试；仍失败时，请重启客户端。'],
  [/无法启动.*恢复助手|恢复助手尚未就绪|隔离助手未就绪/, '原声恢复组件未能启动。请重启客户端；仍失败时，请重新安装完整客户端。'],
  [/恢复|还原|音频停止异常/, '原声尚未完全恢复。请先停止其他窗口的音频处理，再点击「恢复原声」；仍无声音时，请检查系统音量混合器中的播放器输出。'],
];

const OPERATION_FAILURES = {
  get: '无法启动或连接音频组件。请重新打开电音助手；仍失败时，请重启客户端。若原声未恢复，请点击「恢复原声」。',
  configure: '未能保存本次音频参数。请重新调整后重试。',
  start: '声音处理未能启动。',
  stop: '未能确认当前歌曲已经停止处理。请再次关闭「当前歌曲」，并点击「恢复原声」检查输出。',
  refresh: '音乐来源和设备列表未能更新。请检查设备连接，再点击「刷新设备」。',
  recover: '原声恢复失败。请停止其他窗口的音频处理，再点击「恢复原声」；仍无声音时，请检查系统音量混合器中的播放器输出。',
  file: '无法打开所选歌曲。请确认文件仍存在、可以正常播放，再点击「选择歌曲」重新选择。',
  mixer: '无法打开系统音量混合器。请在 Windows 的「设置 → 系统 → 声音」中打开音量混合器。',
  state: '音频处理出现异常。请检查播放器和音频设备后重新开启；若原声未恢复，请点击「恢复原声」。',
};

function needsRecovery(state) {
  return state.pendingRecovery && state.recoveryDeferred !== true;
}

export function formatAudioFailure(error, op = 'state', state = {}, startupStatus = '') {
  const detail = String(error || '').split(/\r?\n/).filter((line) => !NORMAL_STATUSES.has(line)).join('\n');
  const reason = detail.split(' 通道信息：')[0];
  const match = FAILURE_MESSAGES.find(([pattern]) => pattern.test(reason));
  const fixedOutputConflict = (match?.[0] === OCCUPIED_CHANNEL || match?.[0] === NO_SPARE_CHANNEL)
    && Boolean(state.settings?.outputId) && !state.settings.mixerSplit;
  let message = match?.[1] || OPERATION_FAILURES[op] || OPERATION_FAILURES.state;
  if (fixedOutputConflict) {
    message = match[0] === OCCUPIED_CHANNEL ? '原声通道已被占用。' : '所选输出没有可配对的空闲通道。';
    if (!needsRecovery(state)) message += '请将两项改为自动，再开启「当前歌曲」。';
  } else if (!match && (state.source === 'input' || state.source === 'loopback') && (op === 'start' || op === 'state')) {
    message = '未能处理输入声音。请检查输入设备、声道和最终输出；设备被其他程序独占时，先关闭独占再重试。';
  } else if (!match && op === 'start') {
    const phase = START_PHASES.get(startupStatus);
    const code = detail.match(/\b0x[\da-f]{8}\b/i)?.[0];
    message += phase ? `最后确认阶段：${phase}。` : '尚未收到启动阶段信息。';
    if (code) message += `系统错误码：0x${code.slice(2).toUpperCase()}。`;
    message += phase === '启动音频引擎' && state.settings?.outputId?.startsWith('asio:')
      ? '请检查 ASIO 声卡连接，或换一个最终输出。' : '请保留此提示截图以便排查。';
  }
  if (match?.[0] === OCCUPIED_CHANNEL || /播放器未切入原声通道/.test(reason)) {
    const channelInfo = detail.match(/ 通道信息：([^\r\n]+)/)?.[1];
    if (channelInfo) message += ` ${channelInfo.replace(/^所选原声通道：/, '所选：')
      .replace('；Windows 活跃音频会话：', '。活跃会话：').replace('；播放器活跃会话所在通道：', '。播放器所在通道：')}`;
  }
  if (needsRecovery(state) && !message.includes('恢复原声')) {
    message += ' 请先点击「恢复原声」。';
  }
  return { message, type: match?.[2] || 'error', offerAutomaticRouting: fixedOutputConflict && !needsRecovery(state) };
}

// Show quiet signals on a decibel scale. Use the native meter's silence threshold.
export function audioMeterPercent(peak) {
  if (!(peak > 0.00001)) return 0;
  const db = 20 * Math.log10(Math.min(1, peak));
  return Math.max(1, Math.round((db + 60) / 60 * 100));
}

export function formatAudioStatus(state = {}) {
  if (!state.ready) return '音频组件未就绪';
  if (state.starting) return state.status?.startsWith('正在确认最终输出') ? '正在确认输出通道，请保持播放器播放'
    : `正在${START_PHASES.get(state.status) || '开启处理'}…`;
  if (state.running) {
    if (state.source !== 'file' && state.source !== 'input' && state.source !== 'loopback') {
      if (state.settings?.volume === 0) return '已开启 · 输出音量为 0';
      if (audioMeterPercent(state.level)) return state.original ? '原声对比 · 正在输出' : '正在实时输出处理后的音乐';
      return audioMeterPercent(state.inputLevel) ? '已收到播放器声音 · 暂无输出信号' : '等待播放器声音';
    }
    if (state.status === '正在等待输入声音') return '正在等待输入声音';
    if (state.original) return '正在试听原声';
    return state.source === 'file' ? '正在处理本地歌曲' : '正在处理输入声音';
  }
  return needsRecovery(state) ? '等待恢复原声' : state.source === 'input' || state.source === 'loopback' ? '声音处理已关闭' : '当前歌曲处理已关闭';
}

function stateNotice(state) {
  if (!NORMAL_STATUSES.has(state.status || '')) {
    return formatAudioFailure(state.status, state.ready === false ? 'get' : 'state', state);
  }
  if (needsRecovery(state) && !state.starting && !state.running) {
    return { type: 'warning', message: '原声尚待恢复，后台会继续尝试。若播放器已退出，会在它下次启动时恢复；也可点击「恢复原声」重试。' };
  }
  return null;
}

export function createAudioFeedback(notify = toast, useAutomaticRouting) {
  let state = {};
  let startupStatus = '';
  let pending = 0;
  let lastNotice = '';
  let reportDeferredRecovery = false;
  let handle;
  let disposed = false;

  function show(notice) {
    const failedState = state;
    handle = notify(notice.message, { key: 'audio-assistant-feedback', title: '电音助手',
      type: notice.type, className: 'toast-icon-top', update: true, duration: 10000, urgent: notice.type === 'error', topLayer: true,
      ...(notice.offerAutomaticRouting && useAutomaticRouting ? {
        actionLabel: '两项改为自动', onClick: () => {
          if (!disposed && !pending && !needsRecovery(state)) return useAutomaticRouting(failedState);
        },
      } : {}),
    });
  }

  function reportState() {
    const notice = stateNotice(state);
    if (notice && needsRecovery(state) && NORMAL_STATUSES.has(state.status || '')
      && (!reportDeferredRecovery || lastNotice)) return;
    if (notice && notice.message !== lastNotice) show(notice);
    lastNotice = notice?.message || '';
  }

  function fail(op, error) {
    if (disposed) return;
    show(formatAudioFailure(error, op, state, startupStatus));
    lastNotice = stateNotice(state)?.message || '';
  }

  return {
    receive(next) {
      if ((next.starting && !state.starting) || next.running || (next.source && next.source !== state.source)) startupStatus = '';
      if (next.starting && START_PHASES.has(next.status)) startupStatus = next.status;
      // Startup can restore old recovery tasks that only need to wait for a closed player.
      if (next.ready && (!needsRecovery(next) || next.starting || next.running)) reportDeferredRecovery = true;
      state = next;
      if (!disposed && !pending) reportState();
    },
    begin() {
      if (!pending && !state.starting) startupStatus = '';
      pending += 1;
    },
    finish(op, result) {
      pending -= 1;
      if (disposed) return;
      // Native state arrives before the command reply; present that failure only once.
      if (!result?.ok) fail(op, result?.error);
      else if (op === 'recover' && state.pendingRecovery) {
        const notice = stateNotice(state) || { type: 'info',
          message: '原声通道已恢复。已关闭的播放器无需重开，输出设置会在它下次播放时自动还原。' };
        show(notice);
        lastNotice = notice.message;
      } else if (!pending) reportState();
      if (op === 'start' || op === 'stop') startupStatus = '';
    },
    fail,
    dispose() { disposed = true; handle?.close(true); },
  };
}
