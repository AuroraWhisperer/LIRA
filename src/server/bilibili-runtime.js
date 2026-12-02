'use strict';

const { BilibiliApiClient } = require('../bilibili/danmaku/api-client');
const { createDanmakuSenderService } = require('../bilibili/danmaku/sender-service');
const { createGameWinnerProfileResolver } = require('../bilibili/users/game-winner-profile');
const { BilibiliUserProfileProvider } = require('../bilibili/users/profile-provider');
const { UserInfoService } = require('../bilibili/users/user-info-service');
const sharedUtils = require('../shared/utils');
const { normalizeRoomInput } = require('../bilibili/room-input');
const { publicBilibiliErrorMessage } = require('../bilibili/api-error');
const { logBilibiliDiagnostic, summarizeConnectionAuth } = require('../bilibili/diagnostics');
const { createRoomGuardService } = require('../bilibili/room-guard-service');

const MONITORING_KEYS = ['roomId', 'danmakuMonitoringEnabled', 'enableBilibili'];
const LISTENER_SETUP_KEYS = [...MONITORING_KEYS, 'paused', 'onlyFromLibrary'];
const UNAVAILABLE_AUTH = Object.freeze({ cookieHeader: '', uid: 0 });

function monitoringTarget(settings) {
  const roomId = normalizeRoomInput(settings.roomId);
  const enabled = (settings.danmakuMonitoringEnabled ?? settings.enableBilibili) === 'true' && Boolean(roomId);
  return { roomId, enabled };
}

function authUnavailableError(cause) {
  return Object.assign(new Error('直播账号凭据读取失败，请稍后重试。', { cause }), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
}

function createBilibiliRuntime(options) {
  const { settingsStore, domainServices, broadcastSnapshot, buildClient, setActiveDanmakuRoom = () => {} } = options;
  const liveStatus = {
    revision: 0,
    connected: false,
    enabled: false,
    roomId: '',
    mode: 'disabled',
    message: '未启用弹幕监听',
    updatedAt: sharedUtils.now(),
  };
  const diagnostics = {
    lastPacketAt: '',
    lastCommandAt: '',
    lastGiftAt: '',
    parsedGiftCount: 0,
    unparsedGiftCount: 0,
    commandCounts: {},
    recentCommands: [],
    recentGiftLikeCommands: [],
  };
  let authProvider = null;
  let authCache = { cookieHeader: '', uid: 0 };
  let authFailureRevision = 0;
  let client = null;
  let lastRealtimeRoom = '';
  let lastRealtimeInput = '';
  const realtimeListeners = new Set();
  const liveLotteryListeners = new Set();
  const userInfoService = new UserInfoService({
    profileProvider: {
      async fetchProfile(uid) {
        const apiClient = client?.apiClient || new BilibiliApiClient(getConfiguredRoomId(), authCache);
        return new BilibiliUserProfileProvider(apiClient).fetchProfile(uid);
      },
    },
    diagnostics,
  });
  const resolveGameWinnerProfile = createGameWinnerProfileResolver({
    getHostIdentity: () => ({ uid: client?.ownerUid, name: client?.ownerName }),
    resolveRoomInfo: () => getGameApiClient().resolveRoomInfo(),
    ensureProfile: (uid, profileOptions) => userInfoService.ensure(uid, profileOptions),
  });
  let stopped = false;
  let clientGeneration = 0;
  let disabledRoomId = null;
  let listenerBinding = null;
  let replaceClientChain = Promise.resolve();
  let authRetryTimer = null;
  let authRetryAttempts = 0;
  const roomGuard = createRoomGuardService({
    readCount: options.readRoomGuardCount || ((roomId, readOptions) =>
      new BilibiliApiClient(roomId, authCache).fetchRoomGuardCount(readOptions)),
    onChange: () => broadcastSnapshot('bilibili:room-guard'),
  });

  const danmakuSender = createDanmakuSenderService({
    async getAuth() {
      const state = await refreshAuthCache(true);
      return {
        loggedIn: Boolean(state.loggedIn),
        uid: Number(state.uid || authCache.uid) || 0,
        cookieHeader: authCache.cookieHeader,
      };
    },
    async getRoom() {
      return { roomId: getConfiguredRoomId() };
    },
    getSessionKey: () => JSON.stringify([
      stopped, authFailureRevision,
      authProvider?.getIdentityRevision?.() ?? authProvider?.getSessionRevision?.(),
      settingsStore.getRoomRevision?.(), getConfiguredRoomId(),
    ]),
    getLiveStatus: () => liveStatus,
    getMentionTarget: () => domainServices.requesterTargets.getLatestRandomRequester(),
    getAutoReplyEnabled: () => settingsStore.getSettings(['enableRandomTagReply']).enableRandomTagReply === 'true',
    getCheckinBotEnabled: () => settingsStore.getSettings(['enableCheckinBot']).enableCheckinBot === 'true',
    getFortuneBotEnabled: () => settingsStore.getSettings(['enableFortuneBot']).enableFortuneBot === 'true',
    getCustomReplyBotEnabled: () => settingsStore.getSettings(['enableCustomReplyBot']).enableCustomReplyBot === 'true',
    createClient(roomId, auth) {
      if (client && client.roomId === roomId) {
        client.apiClient.updateAuth(auth.cookieHeader, auth.uid);
        return client.apiClient;
      }
      return new BilibiliApiClient(roomId, auth);
    },
  });

  function getConfiguredRoomId() {
    return normalizeRoomInput(settingsStore.getSettings(['roomId']).roomId);
  }

  function getGameApiClient() {
    return client?.apiClient || new BilibiliApiClient(getConfiguredRoomId(), authCache);
  }

  function fetchAvatarImage(value) {
    return getGameApiClient().fetchAvatarImage(value);
  }

  async function getUserAvatar(uid) {
    await refreshAuthCache();
    const profile = await userInfoService.ensure(uid, { fields: ['avatarUrl'] });
    return profile?.avatarUrl || '';
  }

  async function getRoomProfile({ expectedRoomId, includeDetails = false } = {}) {
    const roomId = getConfiguredRoomId();
    if (!roomId) return { roomId: '', uid: '', name: '', avatarUrl: '' };
    await refreshAuthCache();
    const apiClient = new BilibiliApiClient(roomId, authCache);
    const room = await apiClient.resolveRoomInfo({ includeOwner: !includeDetails });
    // The expected display room must belong to this configured room's trusted resolution.
    if (expectedRoomId !== undefined &&
      ![roomId, String(room.roomId), String(room.shortId || '')].includes(String(expectedRoomId))) return null;
    const [owner, details] = includeDetails ? await Promise.all([
      apiClient.fetchOwnerProfile(room.uid).catch(() => null),
      apiClient.fetchRoomDetails(room.roomId).catch(() => null),
    ]) : [null, null];
    const profile = owner?.name && owner.avatarUrl ? owner : await userInfoService.ensure(room.uid, {
      fields: ['name', 'avatarUrl'],
    });
    return {
      roomId: String(room.roomId),
      uid: String(room.uid || ''),
      name: owner?.name || profile?.name || room.ownerName || '',
      avatarUrl: owner?.avatarUrl || profile?.avatarUrl || '',
      ...(includeDetails ? {
        title: details?.title || '',
        liveStatus: details?.liveStatus ?? ([0, 1, 2].includes(room.liveStatus) ? room.liveStatus : null),
        parentAreaName: details?.parentAreaName || '',
        areaName: details?.areaName || '',
        level: owner?.level ?? null,
        followers: owner?.followers ?? null,
        medalName: owner?.medalName ?? null,
        announcement: owner?.announcement ?? null,
      } : {}),
    };
  }

  async function requestRandomSong({ authorize = () => {} } = {}) {
    const requestAuthProvider = authProvider;
    const identityRevision = requestAuthProvider?.getIdentityRevision?.();
    const roomId = getConfiguredRoomId();
    const requestRoomRevision = settingsStore.getRoomRevision?.();
    const readIdentity = () => requestAuthProvider?.getRequestIdentity?.() ?? requestAuthProvider?.getAuthState();
    const isCurrent = () => !stopped && requestAuthProvider === authProvider &&
      identityRevision === requestAuthProvider?.getIdentityRevision?.() &&
      requestRoomRevision === settingsStore.getRoomRevision?.() && roomId === getConfiguredRoomId();
    const cancelled = { accepted: false, reason: '直播账号或房间已变更，已取消本次随机点歌，请重试。' };
    const fanScope = options.getFanScope?.() || null;
    const account = await readIdentity();
    if (!isCurrent()) return cancelled;
    const uid = Number(account?.uid) || 0;
    if (!account?.loggedIn || !uid) {
      return { accepted: false, reason: '请先登录直播账号后再随机点歌。' };
    }
    await refreshAuthCache();
    if (!isCurrent()) return cancelled;
    const profile = await userInfoService.ensure(uid, { fields: ['name'] });
    if (!isCurrent()) return cancelled;
    const currentAccount = await readIdentity();
    if (!isCurrent() || !currentAccount?.loggedIn || Number(currentAccount.uid) !== uid) return cancelled;
    const identity = userInfoService.peek(uid, {
      fields: ['guard', 'fansMedal'],
      roomId: client?.roomId === roomId ? client.roomRunContext?.roomId || roomId : roomId,
    });
    // The message handler inserts synchronously; a later switch must not undo an accepted song.
    authorize();
    return domainServices.messages.handleDanmaku({
      message: '随机点歌',
      userName: profile?.name || `UID ${uid}`,
      uid: String(uid),
      identityType: 'uid',
      fanScope,
      source: 'danmaku',
      messageTimestamp: Date.now(),
      requesterGuardLevel: identity?.guard?.level,
      requesterMedalName: identity?.fansMedal?.value?.name,
      requesterMedalLevel: identity?.fansMedal?.value?.level,
      requesterGuardVerified: identity?.guard?.known === true,
      requesterMedalVerified: identity?.fansMedal?.known === true,
    });
  }

  function setAuthProvider(nextAuthProvider) {
    if (authProvider !== (nextAuthProvider || null)) {
      authCache = { cookieHeader: '', uid: 0 };
      authFailureRevision += 1;
      authRetryAttempts = 0;
      disconnect();
    }
    authProvider = nextAuthProvider || null;
  }

  function readMonitoringSettings() {
    return monitoringTarget(settingsStore.getSettings(MONITORING_KEYS));
  }

  function disableMonitoring(roomId) {
    disconnect();
    updateStatus({
      connected: false,
      enabled: false,
      roomId,
      mode: 'disabled',
      message: roomId ? '未启用弹幕监听' : '未设置直播间',
    });
    disabledRoomId = roomId;
  }

  function configure(force = false, { onlyIfNeeded = false } = {}) {
    if (stopped) return;
    applyMonitoringSettings(readMonitoringSettings(), force, onlyIfNeeded);
  }

  function applyMonitoringSettings({ roomId, enabled }, force, onlyIfNeeded = false) {
    const listeningHere = enabled && listenerBinding?.roomId === roomId &&
      listenerBinding.authRevision === authProvider?.getSessionRevision?.() && (client || listenerBinding.restart);
    // Even an unchanged settings save can restore a listener after auth retries run out.
    if (!force && onlyIfNeeded && (enabled ? listeningHere : disabledRoomId === roomId)) return;
    roomGuard.configure(roomId, force);
    options.onRealtimeStatus?.();
    setActiveDanmakuRoom(enabled ? roomId : '');

    if (!enabled) {
      disableMonitoring(roomId);
      return;
    }

    if (!force && listeningHere) return;

    replaceClient(roomId).catch((error) => {
      if (stopped) return;
      console.warn(`[Bilibili] configure failed: ${error.message}`);
      updateStatus({
        connected: false,
        enabled: true,
        roomId,
        mode: 'bilibili',
        message: publicBilibiliErrorMessage(error, true),
      });
    });
  }

  async function reconnect() {
    if (stopped) throw new Error('Bilibili runtime is shutting down.');
    authRetryAttempts = 0;
    const { roomId, enabled } = readMonitoringSettings();
    logBilibiliDiagnostic('refresh-requested', { roomId, enabled });
    options.onRealtimeStatus?.();
    setActiveDanmakuRoom(enabled ? roomId : '');

    roomGuard.configure(roomId, true);
    if (enabled) await replaceClient(roomId, true);
    else disableMonitoring(roomId);
    return { liveStatus };
  }

  function replaceClient(roomId, restart = false) {
    disconnect();
    const generation = clientGeneration;
    const binding = { roomId, restart, ready: false, authRevision: authProvider?.getSessionRevision?.() };
    listenerBinding = binding;
    const isCurrent = () => !stopped && generation === clientGeneration;
    const run = async () => {
      if (!isCurrent()) return;
      await refreshAuthCache(false, binding);
      if (!isCurrent()) return;
      // A concurrent sender read can invalidate the cache before this continuation installs the client.
      if (authCache === UNAVAILABLE_AUTH || binding.authRevision !== authProvider?.getSessionRevision?.()) {
        throw authUnavailableError();
      }
      // A successful credential read ends its backoff. A separately scheduled recovery keeps its own budget.
      if (!authRetryTimer) authRetryAttempts = 0;
      const settings = settingsStore.getSettings(LISTENER_SETUP_KEYS);
      const { paused, onlyFromLibrary } = settings;
      const target = monitoringTarget(settings);
      if (!matchesListener(target)) {
        listenerBinding = null;
        // A pending retry owns reconciliation. Otherwise switch directly to the newly committed target.
        if (!authRetryTimer) applyMonitoringSettings(target, false);
        return;
      }
      logBilibiliDiagnostic('listener-created', {
        roomId,
        clientGeneration: generation,
        trigger: restart ? 'refresh' : 'configure',
        ...summarizeConnectionAuth(authCache),
        requestsPaused: paused === 'true',
        onlyFromLibrary: onlyFromLibrary === 'true',
      });
      const nextClient = buildClient(roomId, {
        isShuttingDown: () => !isCurrent(),
        getSendingAccountUid: () => authCache.uid,
        getReplySessionKey: () => JSON.stringify([generation, clientGeneration, getConfiguredRoomId(),
          authFailureRevision, authProvider?.getSessionRevision?.()]),
        async captureReplySession() {
          const sessionAuthProvider = authProvider;
          const authSessionRevision = authProvider?.getSessionRevision?.();
          const failureRevision = authFailureRevision;
          let accountUid;
          try {
            accountUid = Number(await (sessionAuthProvider?.getUid?.() ?? authCache.uid)) || 0;
          } catch (_) {
            accountUid = null;
          }
          return (auth) => {
            if (
              isCurrent() &&
              roomId === getConfiguredRoomId() &&
              sessionAuthProvider === authProvider &&
              authSessionRevision === authProvider?.getSessionRevision?.() &&
              failureRevision === authFailureRevision &&
              accountUid !== null &&
              (!auth || (auth.loggedIn && Number(auth.uid) === accountUid))
            ) {
              return;
            }
            const error = new Error('弹幕会话已变更，已取消旧回复。');
            error.code = 'DANMAKU_SESSION_CHANGED';
            throw error;
          };
        },
        danmakuSender,
        updateLiveStatus: (status) => {
          if (isCurrent()) updateStatus(status);
        },
        onRealtimeStatus: () => {
          if (isCurrent()) options.onRealtimeStatus?.();
        },
        onRealtimeDanmaku: (event) => {
          if (isCurrent()) for (const listener of realtimeListeners) listener(event);
        },
        onLiveLottery: (event) => {
          for (const listener of liveLotteryListeners) {
            const settings = settingsStore.getSettings();
            if (!isCurrent() || roomId !== getConfiguredRoomId() ||
              (settings.danmakuMonitoringEnabled ?? settings.enableBilibili) !== 'true') return;
            try {
              Promise.resolve(listener(structuredClone(event))).catch(() => {
                console.warn('[Bilibili] live lottery listener failed');
              });
            } catch {
              console.warn('[Bilibili] live lottery listener failed');
            }
          }
        },
        bilibiliDiagnostics: diagnostics,
        bilibiliAuthCache: authCache,
        bilibiliClientGeneration: generation,
        userInfoService,
      });
      client = nextClient;
      lastRealtimeInput = roomId;
      if (restart) {
        await nextClient.restart();
      } else {
        nextClient.start();
      }
      if (isCurrent() && client === nextClient && binding.authRevision === authProvider?.getSessionRevision?.()) {
        binding.ready = true;
        settleListenerRecovery();
      }
    };
    const result = replaceClientChain.then(run, run).catch((error) => {
      if (!isCurrent()) return;
      if (!client) listenerBinding = null;
      if (error?.code === 'BILIBILI_AUTH_UNAVAILABLE') scheduleAuthRecovery();
      throw error;
    });
    replaceClientChain = result.catch(() => {});
    return result;
  }

  function readRecoverySettings() {
    try {
      return readMonitoringSettings();
    } catch {
      return null; // Keep the bounded retry until the current configuration can be verified.
    }
  }

  function cancelAuthRecovery() {
    if (authRetryTimer) clearTimeout(authRetryTimer);
    authRetryTimer = null;
  }

  function matchesListener(settings) {
    return settings?.enabled && listenerBinding?.roomId === settings.roomId &&
      listenerBinding.authRevision === authProvider?.getSessionRevision?.();
  }

  function settleListenerRecovery() {
    if (authRetryTimer) {
      if (!matchesListener(readRecoverySettings())) return;
      cancelAuthRecovery();
    }
    authRetryAttempts = 0;
  }

  function scheduleAuthRecovery() {
    if (stopped || authRetryTimer || authRetryAttempts >= 3 || readRecoverySettings()?.enabled === false) return;
    armAuthRecovery();
  }

  function armAuthRecovery() {
    const generation = clientGeneration;
    function retry(canWait = true) {
      if (stopped || generation !== clientGeneration || authRetryTimer !== timer) return;
      const settings = readRecoverySettings();
      const sameListener = matchesListener(settings);
      if (canWait && sameListener && !listenerBinding.ready) {
        // Preserve the result of a pending reconnect only while its room and session are still wanted.
        replaceClientChain.then(() => setImmediate(() => retry(false)));
        return;
      }
      authRetryTimer = null;
      if (!settings) {
        if (authRetryAttempts < 3) armAuthRecovery();
      } else if (sameListener && listenerBinding.ready) {
        authRetryAttempts = 0;
      } else {
        applyMonitoringSettings(settings, true);
      }
    }
    const timer = setTimeout(retry, 1000 * (2 ** authRetryAttempts++));
    authRetryTimer = timer;
    timer.unref?.();
  }

  async function refreshAuthCache(includeState = false, listenerRead) {
    const provider = authProvider;
    if (!provider) return { loggedIn: false, uid: 0 };
    const revision = provider.getSessionRevision?.();
    if (listenerRead) listenerRead.authRevision = revision;
    const generation = clientGeneration;
    try {
      const [cookieHeader, uid, state] = await Promise.all([
        Promise.resolve().then(() => provider.getCookieHeader()),
        Promise.resolve().then(() => provider.getUid()),
        includeState ? Promise.resolve().then(() => provider.getAuthState()) : null,
      ]);
      if (provider !== authProvider || revision !== provider.getSessionRevision?.() || generation !== clientGeneration) {
        throw new Error('Bilibili auth session changed during credential read.');
      }
      if (authCache.cookieHeader !== (cookieHeader || '') || authCache.uid !== (Number(uid) || 0)) {
        logBilibiliDiagnostic('auth-cache-changed', {
          clientGeneration,
          ...summarizeConnectionAuth({ cookieHeader, uid }),
        });
      }
      authCache = { cookieHeader: cookieHeader || '', uid: Number(uid) || 0 };
      options.onRealtimeStatus?.();
      return state;
    } catch (cause) {
      const error = authUnavailableError(cause);
      if (provider === authProvider && revision === provider.getSessionRevision?.() && generation === clientGeneration) {
        if (listenerBinding?.ready) settleListenerRecovery();
        authCache = UNAVAILABLE_AUTH;
        authFailureRevision += 1;
        client?.apiClient?.updateAuth('', 0);
        stopClient();
        updateStatus({ connected: false, message: error.message });
        scheduleAuthRecovery();
      }
      logBilibiliDiagnostic('auth-read-failed', { clientGeneration });
      throw error;
    }
  }

  function updateStatus(nextStatus) {
    if (stopped) return;
    disabledRoomId = null;
    if (Object.hasOwn(nextStatus, 'roomId') && String(nextStatus.roomId) !== String(liveStatus.roomId)) {
      liveStatus.ownerName = '';
      liveStatus.ownerAvatarUrl = '';
    }
    Object.assign(liveStatus, {
      ...nextStatus,
      revision: liveStatus.revision + 1,
      updatedAt: sharedUtils.now(),
    });
    options.onRealtimeStatus?.();
    broadcastSnapshot('live:status');
  }

  function stopClient() {
    if (!client) return;
    listenerBinding = null;
    lastRealtimeRoom = client.getRealtimeState?.().roomId || lastRealtimeRoom;
    client.stop();
    client = null;
  }

  function disconnect() {
    disabledRoomId = null;
    listenerBinding = null;
    cancelAuthRecovery();
    clientGeneration += 1;
    stopClient();
    options.onRealtimeStatus?.();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    roomGuard.stop();
    disconnect();
    realtimeListeners.clear();
    liveLotteryListeners.clear();
    userInfoService.dispose();
  }

  function getRealtimeState() {
    const state = client?.getRealtimeState?.();
    const accountUid = String(authCache.uid || '');
    const ready = Boolean(accountUid && state?.ready && state.accountUid === accountUid);
    if (client && !lastRealtimeInput) lastRealtimeInput = client.roomId;
    if (state?.roomId) lastRealtimeRoom = state.roomId;
    return {
      roomId: lastRealtimeRoom,
      ...state,
      ready,
      reason: ready ? '' : state?.reason || '实时弹幕尚未就绪',
      accountUid,
      configuredRoomChanged: Boolean(lastRealtimeInput && lastRealtimeInput !== getConfiguredRoomId()),
    };
  }

  function getLikeState() {
    const roomId = getConfiguredRoomId();
    if (client && client.roomId === roomId) return client.getLikeState();
    return { roomId, count: null, updatedAt: null, connected: false };
  }

  return {
    getRoomGuardState: roomGuard.getSnapshot,
    getRealtimeState,
    getLikeState,
    subscribeRealtime(listener) {
      realtimeListeners.add(listener);
      return () => realtimeListeners.delete(listener);
    },
    subscribeLiveLottery(listener) {
      liveLotteryListeners.add(listener);
      return () => liveLotteryListeners.delete(listener);
    },
    configure,
    disconnect,
    reconnect,
    stop,
    setAuthProvider,
    updateStatus,
    getAuthProvider: () => authProvider,
    getDanmakuSender: () => danmakuSender,
    getDiagnostics: () => diagnostics,
    getLiveStatus: () => liveStatus,
    getViewerCandidates: () => client?.getViewerCandidates?.() || [],
    refreshViewerCandidates: () => client?.refreshViewerCandidates?.() || Promise.resolve(),
    getGameWinnerProfile: resolveGameWinnerProfile,
    getRoomProfile,
    getUserAvatar,
    fetchAvatarImage,
    requestRandomSong,
  };
}

module.exports = { createBilibiliRuntime };
