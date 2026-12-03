// 编写人：Aurora
// Bilibili 命令诊断、时间戳和粉丝榜数据读取。
'use strict';

const { cleanText, normalizeTimestampMs } = require('../shared/utils');

// ── 诊断记录 ──

function recordBilibiliCommandDiagnostic(diag, cmd) {
  const text = cleanText(cmd);
  if (!text) return;
  diag.lastCommandAt = new Date().toISOString();
  diag.commandCounts[text] = (diag.commandCounts[text] || 0) + 1;
  diag.recentCommands.unshift({ cmd: text, at: diag.lastCommandAt });
  diag.recentCommands = diag.recentCommands.slice(0, 20);
}

// ── 命令解析 ──

function isCapturableBilibiliTimestamp(timestampMs, startedAtMs) {
  const HISTORY_MESSAGE_MAX_AGE_MS = 30 * 60 * 1000;
  const timestamp = normalizeTimestampMs(timestampMs);
  if (!timestamp) return false;
  const currentTime = Date.now();
  if (timestamp < startedAtMs - 5000) return false;
  if (timestamp < currentTime - HISTORY_MESSAGE_MAX_AGE_MS) return false;
  if (timestamp > currentTime + 5 * 60 * 1000) return false;
  return true;
}

function buildBilibiliCommandKey(uid, message, timestampMs) {
  const text = cleanText(message);
  if (!text) return '';
  const normalizedTimestamp = normalizeTimestampMs(timestampMs) || Date.now();
  const secondBucket = Math.floor(normalizedTimestamp / 1000);
  return cleanText(uid) + '|' + secondBucket + '|' + text;
}

function readBilibiliFansMembersRankItems(data) {
  if (!data || typeof data !== 'object') return [];
  const candidates = [data.item, data.items, data.list, data.fans_members, data.fansMembers];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

module.exports = {
  recordBilibiliCommandDiagnostic,
  isCapturableBilibiliTimestamp,
  buildBilibiliCommandKey,
  readBilibiliFansMembersRankItems,
};
