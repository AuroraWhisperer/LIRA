'use strict';

const { randomUUID } = require('node:crypto');
const { readBoundedSse, parseEventBlock } = require('../shared/bounded-sse-reader');
const { createCancellableDelay } = require('../shared/cancellable-delay');
const { readRetryAfter } = require('../shared/http-retry-after');
const { isDnsHostname, normalizeRemoteOverlayUrl } = require('../shared/remote-url-policy');
const { readAuthorizedIdentity } = require('./authorized-identity');
const { accountScope } = require('../shared/account-scope');

const MAX_RETRY_MS = 30_000;

function getSceneOwner(licenseManager) {
  const identity = readAuthorizedIdentity(licenseManager);
  return identity ? { scope: accountScope(identity.origin, identity.streamerId), epoch: identity.generation } : null;
}

function getComponentPreviewOwner(licenseManager) {
  return getSceneOwner(licenseManager);
}

function createSceneCloudController({ licenseManager, publish, publishSettings, subscribeDemand, writeLog = () => {}, fetchImpl = fetch, timers = globalThis, now = Date.now }) {
  let started = false;
  let disposed = false;
  let unsubscribe = null;
  let unsubscribeDemand = null;
  let demanded = false;
  let current = null;
  const retry = createCancellableDelay(timers);
  let retryFloor = null;
  let retryDelay = 1000;
  const operations = new Set();

  function context() {
    const owner = getSceneOwner(licenseManager);
    return owner ? { ownerScope: owner.scope, authorizationEpoch: owner.epoch } : null;
  }

  function matches(left, right) {
    return left?.ownerScope === right?.ownerScope && left?.authorizationEpoch === right?.authorizationEpoch;
  }

  function active(captured) {
    if (!started || current !== captured || captured.controller.signal.aborted) return false;
    if (matches(captured, context())) return true;
    refresh();
    return false;
  }

  function update(captured, status, event) {
    if (!active(captured)) return;
    publish({
      ownerScope: captured.ownerScope,
      authorizationEpoch: captured.authorizationEpoch,
      connectionEpoch: captured.connectionEpoch,
      status,
      ...(event ? { event } : {}),
    });
  }

  function offline(previous) {
    const owner = context();
    publish({ ownerScope: owner?.ownerScope ?? null, authorizationEpoch: owner?.authorizationEpoch ?? null,
      connectionEpoch: previous?.connectionEpoch ?? randomUUID(), status: 'offline' });
  }

  function cancel() {
    retry.cancel();
    const previous = current;
    current = null;
    if (previous) {
      timers.clearTimeout(previous.timeout);
      previous.controller.abort();
    }
  }

  function refresh() {
    if (!started) return;
    const next = demanded ? context() : null;
    if (current && matches(current, next)) return;
    const previous = current;
    if (previous) writeLog('scene-cloud', { event: 'stopped',
      reason: !demanded ? 'DISPLAY_IDLE' : next ? 'OWNER_CHANGED' : 'AUTHORIZATION_UNAVAILABLE' });
    cancel();
    retryDelay = 1000;
    if (next) connect(next);
    else offline(previous);
  }

  function connect(owner) {
    const captured = { ...owner, connectionEpoch: randomUUID(), controller: new AbortController(), timeout: null, connectedAt: null };
    current = captured;
    if (matches(retryFloor, owner)) {
      const remaining = retryFloor.until - now();
      if (remaining > 0) {
        scheduleConnect(captured, remaining);
        return;
      }
    }
    retryFloor = null;
    writeLog('scene-cloud', { event: 'connecting' });
    update(captured, 'connecting');
    if (active(captured)) {
      const operation = consume(captured);
      operations.add(operation);
      void operation.then(() => operations.delete(operation), () => operations.delete(operation));
    }
  }

  function deadline(captured, delay, reason) {
    timers.clearTimeout(captured.timeout);
    captured.timeout = timers.setTimeout(() => disconnect(captured, reason), delay);
    captured.timeout?.unref?.();
  }

  function disconnect(captured, reason, status, retryAfterMs) {
    if (!active(captured)) return;
    if (captured.connectedAt !== null && now() - captured.connectedAt >= MAX_RETRY_MS) retryDelay = 1000;
    const delay = Math.max(retryDelay, retryAfterMs || 0);
    if (retryAfterMs > 0) {
      retryFloor = { ownerScope: captured.ownerScope, authorizationEpoch: captured.authorizationEpoch, until: now() + retryAfterMs };
    }
    writeLog('scene-cloud-error', { reason, retryDelayMs: delay,
      ...(Number.isInteger(status) ? { status } : {}) });
    update(captured, 'offline');
    timers.clearTimeout(captured.timeout);
    captured.controller.abort();
    if (!started || current !== captured) return;
    scheduleConnect(captured, delay);
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
  }

  function scheduleConnect(captured, delay) {
    retry.schedule(() => {
      if (!started || current !== captured) return;
      const next = context();
      if (!matches(captured, next)) refresh();
      else connect(next);
    }, delay);
  }

  async function consume(captured) {
    let initialized = false;
    let liveSessionId = null;
    let failure = 'SETTINGS_UNAVAILABLE';
    let status;
    let retryAfterMs;
    deadline(captured, 15000, 'INITIAL_STATE_TIMEOUT');
    try {
      const settings = await licenseManager.getOverlaySettings({ signal: captured.controller.signal });
      if (!active(captured)) return;
      failure = 'INVALID_OVERLAY_URL';
      const url = streamUrl(settings?.overlayUrl);
      publishSettings?.({ ownerScope: captured.ownerScope, authorizationEpoch: captured.authorizationEpoch, settings });
      failure = 'NETWORK_ERROR';
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal: captured.controller.signal,
      });
      status = response.status;
      if (status === 429 || status === 503) retryAfterMs = readRetryAfter(response, now());
      failure = response.ok ? 'INVALID_STREAM_RESPONSE' : 'HTTP_ERROR';
      if (!active(captured) || !response.ok || status === 206 || response.redirected ||
          (response.url && response.url !== url) ||
          !/^text\/event-stream(?:\s*;|$)/iu.test(response.headers?.get('content-type') || '') ||
          !response.body?.getReader) {
        disconnect(captured, failure, status, retryAfterMs);
        void response.body?.cancel?.().catch(() => {});
        return;
      }
      failure = 'STREAM_READ_FAILED';
      await readBoundedSse(response, {
        signal: captured.controller.signal,
        createLimitError: () => new Error('EVENT_TOO_LARGE'),
        onOpen: () => active(captured), // connect() already published this connection epoch.
        onBlock: (block) => {
          if (!active(captured)) return;
          const { eventName, data } = parseEventBlock(block);
          if (!eventName && !data) {
            if (initialized) deadline(captured, 45000, 'HEARTBEAT_TIMEOUT');
            return;
          }
          requireValid(eventName === 'overlay-event' && data);
          const event = displayEvent(JSON.parse(data));
          if (!initialized) {
            requireValid(event.type === 'overlay-state');
            initialized = true;
            liveSessionId = event.liveSessionId;
            captured.connectedAt = now();
            writeLog('scene-cloud', { event: 'connected' });
          } else {
            requireValid(event.type !== 'overlay-state');
            if (event.type === 'live-started') {
              requireValid(liveSessionId === null);
              liveSessionId = event.liveSessionId;
            } else if (!['overlay-settings', 'room-guard'].includes(event.type)) {
              if (event.type === 'superchat-delete' && event.liveSessionId !== liveSessionId) return;
              requireValid(liveSessionId !== null && liveSessionId === event.liveSessionId);
              if (event.type === 'live-ended') liveSessionId = null;
            }
          }
          deadline(captured, 45000, 'HEARTBEAT_TIMEOUT');
          update(captured, 'connected', event);
        },
      });
    } catch (error) {
      if (failure === 'STREAM_READ_FAILED') {
        if (error?.message === 'INVALID_OVERLAY_EVENT' || error?.message === 'EVENT_TOO_LARGE') failure = error.message;
        else if (error instanceof SyntaxError) failure = 'INVALID_EVENT_JSON';
      }
      if (failure === 'SETTINGS_UNAVAILABLE' && (error?.status === 429 || error?.status === 503)) {
        status = error.status;
        retryAfterMs = error.retryAfterMs;
      }
      disconnect(captured, failure, status, retryAfterMs);
      return;
    }
    disconnect(captured, 'STREAM_ENDED', status);
  }

  function start() {
    if (started || disposed) return;
    started = true;
    unsubscribe = licenseManager.onStateChanged(refresh);
    unsubscribeDemand = subscribeDemand((active) => {
      demanded = active;
      refresh();
    });
  }

  function stop() {
    if (!started) return;
    started = false;
    unsubscribe?.();
    unsubscribe = null;
    unsubscribeDemand?.();
    unsubscribeDemand = null;
    demanded = false;
    const previous = current;
    if (previous) writeLog('scene-cloud', { event: 'stopped', reason: 'APP_STOPPED' });
    cancel();
    offline(previous);
  }

  function dispose() {
    disposed = true;
    stop();
  }

  async function whenIdle() {
    while (operations.size) await Promise.allSettled([...operations]);
  }

  return { start, stop, dispose, whenIdle };
}

function requireValid(condition) {
  if (!condition) throw new Error('INVALID_OVERLAY_EVENT');
}

function streamUrl(value) {
  const normalized = normalizeRemoteOverlayUrl(value);
  requireValid(normalized);
  const url = new URL(normalized);
  return `${url.origin}/api/public/overlay/events?token=${url.pathname.slice('/overlay/'.length)}&superchatDelete=1&roomGuard=1`;
}

function text(value, maximum, minimum = 1) {
  requireValid(typeof value === 'string' && value.length >= minimum && value.length <= maximum);
  return value;
}

function integer(value, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  requireValid(Number.isSafeInteger(value) && value >= minimum && value <= maximum);
  return value;
}

function amount(value, positive = false) {
  requireValid(Number.isFinite(value) && (positive ? value > 0 : value >= 0));
  return value;
}

function timestamp(value) {
  text(value, 64);
  requireValid(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Number.isFinite(Date.parse(value)));
  return value;
}

function superChatMessageId(value) {
  requireValid(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
  return value;
}

function imageUrl(value) {
  if (value === '') return '';
  text(value, 2048);
  const url = new URL(value);
  requireValid(url.protocol === 'https:' && isDnsHostname(url.hostname) && url.hostname.endsWith('.hdslb.com') &&
    !url.username && !url.password && !url.port);
  return `${url.origin}${url.pathname}`;
}

function roomMedal(value) {
  requireValid(value && typeof value === 'object' && !Array.isArray(value));
  if (value.isLight !== undefined) requireValid(typeof value.isLight === 'boolean');
  const result = {
    name: text(value.name, 32), level: integer(value.level, 1),
    guardLevel: integer(value.guardLevel, 0, 3),
    ...(value.isLight === undefined ? {} : { isLight: value.isLight }),
  };
  for (const key of ['colorStart', 'colorEnd', 'colorBorder', 'colorText']) {
    if (value[key] === undefined) continue;
    requireValid(typeof value[key] === 'string' && [7, 9].includes(value[key].length) && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/iu.test(value[key]));
    result[key] = value[key];
  }
  return result;
}

function roomGuardState(value) {
  requireValid(value && typeof value === 'object' && !Array.isArray(value));
  requireValid(typeof value.roomId === 'string' && /^(?:[1-9]\d{0,19})?$/.test(value.roomId));
  return { roomId: value.roomId, count: value.count === null ? null : integer(value.count, 0) };
}

function displayEvent(value) {
  requireValid(value && typeof value === 'object' && !Array.isArray(value));
  const { type } = value;
  if (type === 'overlay-state') {
    requireValid(['stopped', 'starting', 'waiting-live', 'connecting', 'running', 'reconnecting', 'error'].includes(value.state));
    requireValid([null, 0, 1].includes(value.liveStatus));
    const liveSessionId = value.liveSessionId === null ? null : text(value.liveSessionId, 128);
    const confirmationMessage = value.confirmationMessage === null ? null : text(value.confirmationMessage, 200);
    requireValid((liveSessionId === null) === (confirmationMessage === null));
    requireValid(liveSessionId === null || value.liveStatus === 1);
    return { type, state: value.state, liveStatus: value.liveStatus, liveSessionId, confirmationMessage,
      ...(value.roomGuard === undefined ? {} : { roomGuard: roomGuardState(value.roomGuard) }) };
  }
  if (type === 'overlay-settings') return { type, timestamp: timestamp(value.timestamp) };
  if (type === 'room-guard') return { type, ...roomGuardState(value), timestamp: timestamp(value.timestamp) };
  requireValid(['live-started', 'live-ended', 'danmaku', 'gift', 'superchat', 'superchat-delete', 'entry'].includes(type));
  const result = { type, liveSessionId: text(value.liveSessionId, 128), timestamp: timestamp(value.timestamp) };
  if (type === 'live-ended') return result;
  if (type === 'live-started') return { ...result, message: text(value.message, 200) };
  if (type === 'superchat-delete') {
    requireValid(Array.isArray(value.messageIds) && value.messageIds.length > 0 && value.messageIds.length <= 128);
    requireValid(new Set(value.messageIds).size === value.messageIds.length);
    return { ...result, messageIds: value.messageIds.map(superChatMessageId) };
  }
  result.name = text(value.name, 80);
  if (type === 'entry') return { ...result, guardLevel: integer(value.guardLevel, 0, 3) };
  if (type === 'gift') {
    if (value.guardAction !== undefined) requireValid(['open', 'renew'].includes(value.guardAction));
    if (value.guardAction !== undefined || value.guardAccompanyDays !== undefined) {
      requireValid([1, 2, 3].includes(value.giftGuardLevel));
    }
    return {
      ...result,
      giftName: text(value.giftName, 100),
      giftCount: integer(value.giftCount, 1),
      ...(value.giftTotalPrice === undefined ? {} : { giftTotalPrice: amount(value.giftTotalPrice) }),
      ...(value.giftImageUrl === undefined ? {} : { giftImageUrl: imageUrl(value.giftImageUrl) }),
      ...(value.avatarUrl === undefined ? {} : { avatarUrl: imageUrl(value.avatarUrl) }),
      ...(value.giftGuardLevel === undefined ? {} : { giftGuardLevel: integer(value.giftGuardLevel, 1, 3) }),
      ...(value.guardAction === undefined ? {} : { guardAction: value.guardAction }),
      ...(value.guardAccompanyDays === undefined ? {} : { guardAccompanyDays: integer(value.guardAccompanyDays, 0) }),
      ...(value.honorLevel === undefined ? {} : { honorLevel: integer(value.honorLevel, 1) }),
    };
  }
  result.message = text(value.message, type === 'danmaku' ? 500 : 64 * 1024);
  result.avatarUrl = imageUrl(value.avatarUrl);
  if (type === 'superchat') {
    requireValid(/\S/u.test(result.message));
    result.price = amount(value.price, true);
    if (value.messageId !== undefined) result.messageId = superChatMessageId(value.messageId);
    if (value.colors !== undefined) {
      requireValid(value.colors && typeof value.colors === 'object' && !Array.isArray(value.colors));
      result.colors = {};
      for (const key of ['backgroundColor', 'accentColor', 'priceColor']) {
        if (value.colors[key] === undefined) continue;
        requireValid(typeof value.colors[key] === 'string' && /^#[0-9a-f]{6}$/iu.test(value.colors[key]));
        result.colors[key] = value.colors[key];
      }
    }
    return result;
  }
  result.guardLevel = integer(value.guardLevel, 0, 3);
  if (value.isWelcome !== undefined) {
    requireValid(typeof value.isWelcome === 'boolean');
    result.isWelcome = value.isWelcome;
  }
  result.medalName = text(value.medalName, 32, 0);
  result.medalLevel = integer(value.medalLevel, 0);
  if (value.honorLevel !== undefined) result.honorLevel = integer(value.honorLevel, 1);
  if (value.roomGuardLevel !== undefined) result.roomGuardLevel = integer(value.roomGuardLevel, 0, 3);
  if (value.onlineRank !== undefined) result.onlineRank = integer(value.onlineRank, 1, 3);
  if (value.roomMedal !== undefined) result.roomMedal = roomMedal(value.roomMedal);
  if (value.isStreamer !== undefined) {
    requireValid(typeof value.isStreamer === 'boolean');
    result.isStreamer = value.isStreamer;
  }
  requireValid(Array.isArray(value.emotes) && value.emotes.length <= 32);
  result.emotes = value.emotes.map((emote) => {
    requireValid(emote && typeof emote === 'object' && !Array.isArray(emote));
    requireValid(emote.kind === undefined || ['inline', 'sticker'].includes(emote.kind));
    requireValid(emote.url !== '');
    return {
      text: text(emote.text, 80), url: imageUrl(emote.url),
      width: integer(emote.width, 0, 512), height: integer(emote.height, 0, 512),
      ...(emote.kind === undefined ? {} : { kind: emote.kind }),
    };
  });
  return result;
}

module.exports = { createSceneCloudController, getSceneOwner, getComponentPreviewOwner };
