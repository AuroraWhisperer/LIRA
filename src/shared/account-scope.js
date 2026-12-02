'use strict';

const { createHash } = require('node:crypto');
const { normalizeRemoteRootOrigin } = require('./remote-url-policy');

const digest = value => createHash('sha256').update(value).digest('hex');

function accountScope(origin, streamerId) {
  return JSON.stringify([origin, String(streamerId)]);
}

function workspaceIdentity(serverOrigin, id) {
  const origin = normalizeRemoteRootOrigin(serverOrigin);
  const validId = typeof id === 'string' ? id.length > 0 && id.trim() === id : Number.isSafeInteger(id) && id > 0;
  if (!validId || !origin) throw new TypeError('无效的已验证账号，无法选择本地工作区。');
  const streamerId = String(id);
  const scope = accountScope(origin, streamerId);
  return { origin, streamerId, scope, directoryKey: digest(scope) };
}

function lotteryAccountScope(serverOrigin, streamerId) {
  const origin = normalizeRemoteRootOrigin(serverOrigin);
  if (!origin || typeof streamerId !== 'string' || !streamerId) throw new TypeError('Lottery account scope is required.');
  return lotteryWorkspaceScope(digest(accountScope(origin, streamerId)));
}

const lotteryWorkspaceScope = directoryKey => `lottery-v2:${directoryKey}`;

// Released gift-source-v2 keys include the historical account name.
function createRemoteGiftSourceKey(serverOrigin, streamer) {
  const name = String(streamer?.accountName || '').trim().toLowerCase();
  const id = streamer?.streamerId;
  if (!name || !Number.isSafeInteger(id) || id <= 0) throw new Error('REMOTE_GIFT_SOURCE_UNAVAILABLE');
  const origin = normalizeRemoteRootOrigin(serverOrigin);
  if (!origin) throw new Error('INVALID_GIFT_SOURCE_ORIGIN');
  return digest(['gift-source-v2', origin, name, id].join('\n'));
}

module.exports = { accountScope, workspaceIdentity, lotteryAccountScope, lotteryWorkspaceScope, createRemoteGiftSourceKey };
