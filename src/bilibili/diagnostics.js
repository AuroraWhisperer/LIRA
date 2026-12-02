'use strict';

const { createHmac, randomBytes } = require('node:crypto');
const { redactCredentials } = require('../shared/log-redaction');
const { toSimplifiedChinese } = require('../shared/chinese-text');
const { isSongRequestCommand, isSongCancelCommand } = require('./danmaku/command-text');
const { NUMBERED_SONG_PREFIX } = require('./numbered-song-request');

// References only correlate commands within this process; never persist the key.
const commandReferenceKey = randomBytes(32);

function logBilibiliDiagnostic(event, details = {}) {
  console.info(`[Bilibili][Diagnostic] ${JSON.stringify(redactCredentials({ event, ...details }))}`);
}

function summarizeAuthState(state = {}) {
  return {
    loggedIn: state.loggedIn === true,
    hasUid: Number(state.uid) > 0,
    hasSessdata: state.hasSessdata === true,
    hasCsrf: state.keyCookieNames?.includes('bili_jct') === true,
    encryptedSnapshotExists: state.encryptedSnapshotExists === true,
    encryptionAvailable: state.encryptionAvailable === true,
  };
}

function summarizeConnectionAuth(auth = {}) {
  const cookieHeader = String(auth.cookieHeader || '');
  return {
    hasUid: Number(auth.uid) > 0,
    hasSessdata: /(?:^|;\s*)SESSDATA=[^;\s]+/.test(cookieHeader),
    hasCsrf: /(?:^|;\s*)bili_jct=[^;\s]+/.test(cookieHeader),
  };
}

function songRequestSummary(danmaku = {}, simplified) {
  const message = String(danmaku.message || '').trim();
  const commandText = simplified ?? toSimplifiedChinese(message);
  if (!isSongRequestCommand(commandText) && !isSongCancelCommand(commandText)) return null;
  return {
    commandRef: createHmac('sha256', commandReferenceKey)
      .update(JSON.stringify([String(danmaku.uid || ''), message, danmaku.messageTimestamp || 0]))
      .digest('hex')
      .slice(0, 16),
    commandType: isSongCancelCommand(commandText) ? 'cancel' : commandText.startsWith(NUMBERED_SONG_PREFIX) ? 'numbered'
      : commandText.startsWith('点歌') ? 'request' : 'random',
    source: ['danmaku', 'history', 'superchat', 'client'].includes(danmaku.source) ? danmaku.source : 'danmaku',
    messageTimestamp: Number(danmaku.messageTimestamp) || 0,
    messageLength: message.length,
    hasUid: Number(danmaku.uid) > 0,
    nameMasked: /\*{2,}/.test(String(danmaku.userName || '')),
    connectionGeneration: Number(danmaku.connectionGeneration) || 0,
    connectionAttempt: Number(danmaku.connectionAttempt) || 0,
  };
}

function logSongRequest(event, danmaku, details = {}, simplified) {
  const summary = songRequestSummary(danmaku, simplified);
  if (summary) logBilibiliDiagnostic(event, { ...summary, ...details });
}

function songRequestReason(reason) {
  const text = String(reason || '');
  if (/不是点歌指令/.test(text)) return 'not-a-song-command';
  if (/没有找到你点的待处理歌曲/.test(text)) return 'no-own-song-request';
  if (/观众取消点歌已关闭/.test(text)) return 'song-request-cancel-disabled';
  if (/SC 点歌已关闭/.test(text)) return 'sc-song-requests-disabled';
  if (/暂停接收点歌/.test(text)) return 'requests-paused';
  if (/点歌内容命中黑名单/.test(text)) return 'song-request-blacklisted';
  if (/你目前已被限制点歌/.test(text)) return 'requester-blacklisted';
  if (/暂时无法确认你的/.test(text)) return 'requester-identity-required';
  if (/每人最多同时排队/.test(text)) return 'user-queue-full';
  if (/点歌需要本直播间.*粉丝牌/.test(text)) return 'requester-medal-required';
  if (/点歌需要本直播间.*身份/.test(text)) return 'requester-guard-required';
  if (/用户冷却中/.test(text)) return 'user-cooldown';
  if (/冷却中|歌曲都在冷却/.test(text)) return 'song-cooldown';
  if (/没有.*可随机歌曲/.test(text)) return 'no-random-candidate';
  if (/歌曲名不能为空/.test(text)) return 'empty-song-name';
  if (/队列已达到上限/.test(text)) return 'queue-full';
  if (/队列里已经有这首歌/.test(text)) return 'song-already-queued';
  if (/歌库里没有这首歌/.test(text)) return 'song-not-in-library';
  return 'unexpected-error';
}

module.exports = {
  logBilibiliDiagnostic,
  summarizeAuthState,
  summarizeConnectionAuth,
  songRequestSummary,
  logSongRequest,
  songRequestReason,
};
