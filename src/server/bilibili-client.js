'use strict';

const { BilibiliDanmakuClient } = require('../bilibili/danmaku-client');
const { isBilibiliCommandText } = require('../bilibili/danmaku/command-text');
const { createLiveReplySender } = require('../bilibili/danmaku/live-reply-sender');
const { logSongRequest, songRequestReason } = require('../bilibili/diagnostics');

function createBilibiliClient(roomId, context) {
  const {
    isShuttingDown,
    aiDanmakuDeliveryVerifier,
    domainServices,
    aiAssistant,
    danmakuSender,
    broadcastSnapshot,
    publishDanmaku,
    publishSuperChatDelete,
    updateLiveStatus,
    bilibiliDiagnostics,
    bilibiliAuthCache,
    games,
    userInfoService,
  } = context;
  const fanScope = context.getFanScope?.() || null;
  const fixedReplies = createLiveReplySender({
    sender: danmakuSender,
    captureReplySession: context.captureReplySession,
    isShuttingDown,
  });
  let client = null;
  client = new BilibiliDanmakuClient(
    roomId,
    {
      onRealtimeDanmaku: (event) => {
        if (!isShuttingDown()) context.onRealtimeDanmaku?.(event);
      },
      onRealtimeStatus: () => {
        if (!isShuttingDown()) context.onRealtimeStatus?.();
      },
      onLiveLottery: (event) => {
        if (!isShuttingDown()) context.onLiveLottery?.(event);
      },
      onMessage: (danmaku, simplified) => {
        if (isShuttingDown()) return false;
        let stage = 'dispatch';
        try {
          if (typeof publishDanmaku === 'function' && danmaku.source === 'danmaku') {
            publishDanmaku(danmaku);
          }
          aiDanmakuDeliveryVerifier.observe(danmaku);
          const gameResult = games?.handleDanmaku?.(danmaku);
          if (gameResult?.game === 'draw-guess' && !danmaku.avatarUrl) {
            void client
              .ensureUserInfo(danmaku.uid, { fields: ['name', 'avatarUrl'] })
              .then((snapshot) => {
                if (isShuttingDown() || !snapshot?.avatarUrl) return;
                games?.updateDanmakuAvatar?.({
                  uid: snapshot.uid,
                  userName: snapshot.name || danmaku.userName,
                  avatarUrl: snapshot.avatarUrl,
                });
              })
              .catch((error) => {
                console.warn(`[Bilibili] viewer avatar lookup failed: uid=${danmaku.uid || ''} error=${error.message}`);
              });
          }
          stage = 'request';
          const result = domainServices.messages.handleDanmaku({
            message: danmaku.message,
            userName: danmaku.userName,
            uid: String(danmaku.uid || ''),
            identityType: danmaku.identityType,
            fanScope,
            roomId,
            source: danmaku.source || 'danmaku',
            messageTimestamp: danmaku.messageTimestamp,
            historyCancellation: danmaku.historyCancellation,
            requesterGuardLevel: danmaku.requesterGuardLevel,
            requesterMedalName: danmaku.requesterMedalName,
            requesterMedalLevel: danmaku.requesterMedalLevel,
            requesterGuardVerified: danmaku.requesterGuardVerified,
            requesterMedalVerified: danmaku.requesterMedalVerified,
            currentRoomVerified: danmaku.currentRoomVerified,
            isPinned: danmaku.isPinned,
          }, simplified);
          domainServices.messages.logDanmaku(danmaku, result, simplified);
          stage = 'after-request';
          if (result.reason === 'cloud-owned') return;
          const replySessionKey = context.getReplySessionKey?.();
          const sendingAccountUid = context.getSendingAccountUid?.() ?? bilibiliAuthCache.uid;
          const fromSendingAccount = Boolean(sendingAccountUid && String(danmaku.uid) === String(sendingAccountUid));
          aiAssistant.handleDanmaku({
            roomId: String(roomId),
            message: danmaku.message,
            userName: danmaku.userName,
            uid: /^[1-9]\d{0,19}$/.test(danmaku.uid) ? String(danmaku.uid) : '',
            source: danmaku.source,
            isWelcome: danmaku.isWelcome === true,
            messageTimestamp: danmaku.messageTimestamp,
            sessionKey: replySessionKey,
            isSessionCurrent: () => !isShuttingDown() && replySessionKey === context.getReplySessionKey?.(),
            autoReplyExcluded: Boolean(danmaku.isWelcome === true
              || fromSendingAccount
              || result.accepted || result.command || result.customReply?.command || result.autoReply || result.customReplyReply || gameResult?.game),
            captureReplySession: context.captureReplySession,
          });
          if (result.autoReply) {
            void fixedReplies
              .send(result.autoReply)
              .catch((error) => {
                console.warn(
                  `[Bilibili] random scope auto-reply failed: user=${danmaku.userName || ''} uid=${danmaku.uid || ''} error=${error.message}`,
                );
              });
          }
          if (result.customReplyReply && !fromSendingAccount) {
            void fixedReplies
              .send(result.customReplyReply)
              .catch((error) => {
                console.warn(
                  `[Bilibili] custom auto-reply failed: user=${danmaku.userName || ''} uid=${danmaku.uid || ''} error=${error.message}`,
                );
              });
          }
          if (result.accepted) {
            stage = 'queue-broadcast';
            broadcastSnapshot(danmaku.source === 'superchat' ? 'bilibili:superchat' : 'bilibili:danmaku');
            logSongRequest('queue-broadcast', danmaku, {
              queueId: Number(result.queueItem?.id) || 0,
            });
          } else if (result.command?.type === 'request' || result.command?.type === 'random') {
            broadcastSnapshot('queue:request-result');
          }
          return gameResult?.game === 'draw-guess';
        } catch (error) {
          logSongRequest('command-result', danmaku, {
            status: 'failed',
            stage,
            reason: songRequestReason(error.message),
          });
          console.warn(`[Bilibili] danmaku command failed: reason=${songRequestReason(error.message)}`);
          return false;
        }
      },
      onSuperChat: (superChat) => {
        if (isShuttingDown()) return false;
        try {
          if (domainServices.superChats.isDeleted(superChat.id)) return false;
          publishDanmaku?.(superChat);
          const item = domainServices.superChats.add({
            platformId: superChat.id,
            message: superChat.message,
            price: superChat.price,
            uid: String(superChat.uid || ''),
            userName: superChat.userName,
            requesterGuardLevel: superChat.requesterGuardLevel,
            requesterMedalName: superChat.requesterMedalName,
            requesterMedalLevel: superChat.requesterMedalLevel,
            messageTimestamp: superChat.messageTimestamp,
          });
          if (item) {
            broadcastSnapshot('bilibili:superchat');
          }
        } catch (error) {
          console.warn(
            `[Bilibili] superchat record failed: user=${superChat.userName || ''} uid=${superChat.uid || ''} price=${superChat.price || 0} message=${JSON.stringify(superChat.message)} error=${error.message}`,
          );
        }
      },
      onSuperChatDelete: (platformIds) => {
        if (isShuttingDown()) return;
        publishSuperChatDelete?.(platformIds);
        try {
          if (domainServices.superChats.retract(platformIds) > 0) broadcastSnapshot('bilibili:superchat');
        } catch {
          console.warn('[Bilibili] superchat retraction failed');
        }
      },
      onStatus: updateLiveStatus,
      onLiveStatus: (isLive) => fixedReplies.setLive(isLive),
    },
    {
      diagnostics: bilibiliDiagnostics,
      clientGeneration: context.bilibiliClientGeneration,
      bilibiliAuth: {
        cookieHeader: bilibiliAuthCache.cookieHeader,
        uid: bilibiliAuthCache.uid,
      },
      userInfoService,
      isCommandText: (message, simplified) => isBilibiliCommandText(message, domainServices.customReplies.isCommandText, simplified),
    },
  );
  return client;
}

module.exports = { createBilibiliClient };
