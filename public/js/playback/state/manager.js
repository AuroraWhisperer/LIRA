// 编写人：Aurora
// 播放状态管理器
'use strict';

import { isAccountMusicSource, normalizeQuality } from '../utils.js';

const PLAYBACK_SOURCES = ['qq', 'netease', 'wesing', 'kugou'];

/**
 * 创建初始播放状态
 * @returns {Object} 初始状态对象
 */
export function createInitialState() {
  return {
    current: null,
    currentOrigin: '',
    requestedQueue: [],
    normalQueue: [],
    normalQueueTracks: [], // 完整歌单备份，用于循环重播
    radioQueue: [],
    radioOffset: 0,
    queueType: 'queue',
    queueTitle: '播放队列',
    queueSourceKey: '',
    playlistIndex: -1,
    pendingRequests: [],
    importedSongRequestKeys: [],
    history: [],
    displayHistory: [],
    mode: 'sequence',
    volume: 0.3,
    selectedSource: 'qq',
    importPlatform: 'auto',
    lastOnlineSource: 'qq',
    qualityPreferences: { qq: 'standard', netease: 'standard', kugou: 'standard' },
    shuffleOrder: [],
    shuffleCursor: 0,
    restoredTime: 0,
  };
}

/**
 * 验证状态对象
 * @param {Object} state - 待验证的状态
 * @returns {boolean} 是否有效
 */
export function validateState(state) {
  if (!state || typeof state !== 'object') return false;

  // 验证必需字段
  const requiredFields = ['mode', 'volume', 'selectedSource'];
  for (const field of requiredFields) {
    if (!(field in state)) return false;
  }

  // 验证数组字段
  const arrayFields = [
    'requestedQueue',
    'normalQueue',
    'radioQueue',
    'pendingRequests',
    'importedSongRequestKeys',
    'history',
    'displayHistory',
    'shuffleOrder',
  ];
  for (const field of arrayFields) {
    if (field in state && !Array.isArray(state[field])) return false;
  }

  // 验证播放模式
  const validModes = ['sequence', 'loop', 'single', 'shuffle', 'repeat-one'];
  if (!validModes.includes(state.mode)) return false;

  // 验证音量范围
  if (typeof state.volume !== 'number' || state.volume < 0 || state.volume > 1) return false;

  // 验证音乐源
  if (!PLAYBACK_SOURCES.includes(state.selectedSource)) return false;

  return true;
}

/**
 * 规范化状态对象（填充缺失字段）
 * @param {Object} state - 待规范化的状态
 * @returns {Object} 规范化后的状态
 */
export function normalizeState(state) {
  const initial = createInitialState();
  const normalized = { ...initial };

  if (!state || typeof state !== 'object') return normalized;

  // 合并状态
  Object.keys(initial).forEach((key) => {
    if (key in state) {
      normalized[key] = state[key];
    }
  });

  // 确保数组字段
  const arrayFields = [
    'requestedQueue',
    'normalQueue',
    'normalQueueTracks',
    'radioQueue',
    'pendingRequests',
    'importedSongRequestKeys',
    'history',
    'displayHistory',
    'shuffleOrder',
  ];
  arrayFields.forEach((field) => {
    if (!Array.isArray(normalized[field])) {
      normalized[field] = [];
    }
  });
  normalized.importedSongRequestKeys = [...new Set(normalized.importedSongRequestKeys.filter(
    (key) => typeof key === 'string' && key,
  ))];

  // 确保音量在合法范围
  if (typeof normalized.volume !== 'number' || normalized.volume < 0 || normalized.volume > 1) {
    normalized.volume = 0.3;
  }

  // 确保播放模式合法
  if (normalized.mode === 'single') normalized.mode = 'repeat-one';
  const validModes = ['sequence', 'loop', 'shuffle', 'repeat-one'];
  if (!validModes.includes(normalized.mode)) {
    normalized.mode = 'sequence';
  }

  // 确保音乐源合法
  if (!PLAYBACK_SOURCES.includes(normalized.selectedSource)) {
    normalized.selectedSource = 'qq';
  }
  if (!isAccountMusicSource(normalized.importPlatform)) normalized.importPlatform = 'auto';
  if (isAccountMusicSource(normalized.selectedSource)) normalized.lastOnlineSource = normalized.selectedSource;
  else if (!isAccountMusicSource(normalized.lastOnlineSource)) normalized.lastOnlineSource = 'qq';

  const qualityPreferences = normalized.qualityPreferences;
  normalized.qualityPreferences = {
    qq: normalizeQuality('qq', qualityPreferences?.qq),
    netease: normalizeQuality('netease', qualityPreferences?.netease),
    kugou: 'standard',
  };

  // 确保 queueType 合法
  const validQueueTypes = ['queue', 'playlist', 'radio'];
  if (!validQueueTypes.includes(normalized.queueType)) {
    normalized.queueType = 'queue';
  }
  if (!Number.isSafeInteger(normalized.radioOffset) || normalized.radioOffset < 0) {
    normalized.radioOffset = 0;
  }

  // 确保 playlistIndex 是数字
  if (typeof normalized.playlistIndex !== 'number') {
    normalized.playlistIndex = -1;
  }

  // 确保 shuffleCursor 是数字
  if (typeof normalized.shuffleCursor !== 'number') {
    normalized.shuffleCursor = 0;
  }

  // 确保 restoredTime 是数字
  if (typeof normalized.restoredTime !== 'number' || !Number.isFinite(normalized.restoredTime)) {
    normalized.restoredTime = 0;
  }

  return normalized;
}
