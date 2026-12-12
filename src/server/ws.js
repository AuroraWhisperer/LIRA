// 编写人：Aurora
// WebSocket 连接管理 + 广播。
'use strict';

const crypto = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const { URL } = require('node:url');
const { resolveRequestPrincipal } = require('./access-policy');
const { getOverlayStateFields, projectWebSocketPayload } = require('./overlay-projection');

const MAX_FRAME_BYTES = 256 * 1024; // 256 KB
const MAX_MESSAGE_BYTES = 256 * 1024; // 256 KB across all fragments
const MAX_PENDING_BYTES = 2 * 1024 * 1024; // 2 MB per outbound socket queue
const HEARTBEAT_INTERVAL_MS = 30000;
const SOCKET_TIMEOUT_MS = 90000;
const CLOSE_TIMEOUT_MS = 1000;
const SUBSCRIPTION_TOPICS = new Set(['danmaku']);
// These owners already publish every change; negotiated clients need a full
// music baseline only when connecting, not again on unrelated gift snapshots.
const MUSIC_EVENT_FIELDS = ['lyricState', 'lyricTimeline', 'nowPlaying', 'lyricSource', 'weSing'];
const ACCOUNT_AVATAR_REASON = 'settings:account-avatar';
const HOT_SNAPSHOT_FIELDS = {
  [ACCOUNT_AVATAR_REASON]: ['settings'],
  'gift:blind-box-viewers': [],
  'bilibili:gift': ['gifts', 'giftSprint', 'giftDetection', 'blindBoxMapping', 'overtime', 'danmakuFeed', 'bilibiliDiagnostics'],
  'bilibili:danmaku': ['queue', 'danmakuFeed', 'bilibiliDiagnostics'],
  'bilibili:superchat': ['queue', 'superChats', 'danmakuFeed', 'bilibiliDiagnostics'],
  'queue:add': ['queue', 'danmakuFeed', 'bilibiliDiagnostics'],
  'queue:request-result': ['queue', 'danmakuFeed', 'bilibiliDiagnostics'],
};
// Some pages invalidate an HTTP read on a reason without owning its state field.
const OVERLAY_REASON_SCOPES = new Map([
  ...['next', 'clear', 'live', 'unlive', 'pin', 'unpin', 'delete', 'done', 'skip']
    .map(action => [`queue:${action}`, ['queue']]),
  ...['delete', 'undo', 'assist', 'unassist'].map(action => [`superchat:${action}`, ['queue']]),
  ...['songs:save', 'songs:delete', 'songs:toggle', 'songs:import', 'songs:import-xlsx', 'cloud:songs']
    .map(reason => [reason, ['queue', 'songlist']]),
  ['gift:wishes', ['gift-wishes']], ['gift:heart-box-collection', ['heart-box-collection']],
  ['gift:blind-box-viewers', ['blindbox']],
]);
const SHARED_OVERLAY_REASONS = new Set(['settings', 'live:status', 'database:clear', 'database:clear-all',
  'database:clear-gifts', 'gift:source', 'gift:clear-recent', 'gift:sprint:reset']);

function receivesOverlaySnapshot(scope, reason, feedDeliveredByEvents = false) {
  if (OVERLAY_REASON_SCOPES.has(reason)) return OVERLAY_REASON_SCOPES.get(reason).includes(scope);
  if (!Object.hasOwn(HOT_SNAPSHOT_FIELDS, reason)) return true;
  if (scope === 'blindbox' && reason === 'bilibili:gift') return true;
  return getOverlayStateFields(scope).some(field =>
    !(feedDeliveredByEvents && field === 'danmakuFeed') && HOT_SNAPSHOT_FIELDS[reason].includes(field));
}

function isValidHandshake(req) {
  const headers = req.headers;
  const key = headers['sec-websocket-key'];
  return req.method === 'GET' && Number(req.httpVersion) >= 1.1 &&
    typeof headers.upgrade === 'string' && headers.upgrade.toLowerCase() === 'websocket' &&
    typeof headers.connection === 'string' && headers.connection.toLowerCase().split(',').some((token) => token.trim() === 'upgrade') &&
    headers['sec-websocket-version'] === '13' && typeof key === 'string' &&
    /^[A-Za-z0-9+/]{22}==$/.test(key) && Buffer.from(key, 'base64').toString('base64') === key;
}

function createWebSocketHub(options = {}) {
  const sockets = new Set();
  const closingSockets = new Map();
  const closeTimeoutMs = options.closeTimeoutMs || CLOSE_TIMEOUT_MS;
  let stopped = false;
  const heartbeatIntervalMs = options.heartbeatIntervalMs || HEARTBEAT_INTERVAL_MS;
  const socketTimeoutMs = options.socketTimeoutMs || SOCKET_TIMEOUT_MS;
  const maxPendingBytes = Math.max(1, Math.trunc(Number(options.maxPendingBytes)) || MAX_PENDING_BYTES);
  let heartbeatTimer = null;
  let snapshotFlushQueued = false;
  let pendingSnapshot = null;

  function handleWebSocketUpgrade(context, req, socket, head) {
    if (stopped) {
      socket.destroy();
      return;
    }
    if (!isValidHandshake(req)) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];

    const requestUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const principal = resolveRequestPrincipal(context, req, requestUrl);
    if (!principal) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    // Sandboxed overlays have an opaque origin; only their verified scope may use it.
    const origin = req.headers.origin;
    if (origin) {
      const allowed = origin === 'null' ? principal.type === 'overlay' : context.allowedOrigins?.includes(origin);
      if (!allowed) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
    }

    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        '\r\n',
    );

    // Per-socket state for frame reassembly and heartbeat
    socket._wsBuffer = Buffer.alloc(0);
    socket._wsBufferStorage = null;
    socket._wsFragment = null;
    socket._wsFragmentBytes = 0;
    socket._lastPongAt = performance.now();
    socket._wsCleanedUp = false;
    socket._wsPrincipal = principal;
    socket._wsMusicEvents = principal.type === 'admin' && requestUrl.searchParams.get('snapshot') === 'music-events-v1';
    socket._wsTopics = parseSubscriptionTopics(requestUrl.searchParams);
    socket._wsDanmakuEvents = principal.type === 'overlay' && principal.scope === 'danmaku'
      && socket._wsTopics.has('danmaku') && requestUrl.searchParams.get('snapshot') === 'danmaku-events-v1';
    socket._wsMaxPendingBytes = maxPendingBytes;

    sockets.add(socket);
    if (context.state && context.state.sockets) context.state.sockets.add(socket);
    socket._wsContext = context;
    socket.on('close', () => finishSocket(socket));
    socket.on('error', () => dropSocket(socket));
    socket._wsDataHandler = (chunk) => handleSocketData(socket, chunk);
    socket.on('data', socket._wsDataHandler);

    ensureHeartbeat();

    if (
      !sendWebSocket(socket, {
        type: 'snapshot',
        reason: 'connect',
        state: readSnapshot(context, [socket]),
      })
    ) {
      dropSocket(socket);
      return;
    }
    if (head?.length) handleSocketData(socket, head);
  }

  function dropSocket(socket) {
    try {
      socket.destroy();
    } catch (_) {}
    finishSocket(socket);
  }

  function finishSocket(socket) {
    clearTimeout(closingSockets.get(socket));
    closingSockets.delete(socket);
    cleanupSocket(socket);
  }

  function closeSocket(socket, payload) {
    if (socket._wsCleanedUp) return;
    if (!sendWebSocketFrame(socket, payload, 0x8)) {
      dropSocket(socket);
      return;
    }
    // Remove from broadcasts now, but retain ownership until physical close.
    cleanupSocket(socket);
    const timer = setTimeout(() => dropSocket(socket), closeTimeoutMs);
    timer.unref();
    closingSockets.set(socket, timer);
    try {
      socket.end();
    } catch (_) {
      dropSocket(socket);
    }
  }

  function rejectFrame(socket, code = 1002) {
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    closeSocket(socket, payload);
  }

  function cleanupSocket(socket) {
    if (socket._wsCleanedUp) return;

    socket._wsCleanedUp = true;
    if (socket._wsDataHandler) socket.off('data', socket._wsDataHandler);
    socket._wsDataHandler = null;
    sockets.delete(socket);
    if (socket._wsContext && socket._wsContext.state && socket._wsContext.state.sockets) {
      socket._wsContext.state.sockets.delete(socket);
    }
    socket._wsContext = null;
    socket._wsPrincipal = null;
    socket._wsMusicEvents = false;
    socket._wsDanmakuEvents = false;
    socket._wsBuffer = null;
    socket._wsBufferStorage = null;
    socket._wsFragment = null;
    socket._wsFragmentBytes = 0;
    socket._wsTopics = null;
    socket._wsMaxPendingBytes = null;
  }

  function handleSocketData(socket, chunk) {
    if (socket._wsCleanedUp || !sockets.has(socket) || socket._wsBuffer === null) return;

    const buffered = socket._wsBuffer;
    if (buffered.length === 0) {
      socket._wsBuffer = chunk;
      socket._wsBufferStorage = null;
    } else {
      const length = buffered.length + chunk.length;
      let storage = socket._wsBufferStorage;
      if (!storage || storage.length < length) {
        storage = Buffer.allocUnsafe(Math.max(length, buffered.length * 2));
        buffered.copy(storage);
      } else if (buffered.byteOffset !== storage.byteOffset) {
        buffered.copy(storage);
      }
      chunk.copy(storage, buffered.length);
      socket._wsBufferStorage = storage;
      socket._wsBuffer = storage.subarray(0, length);
    }
    processBufferedFrames(socket);
    if (socket._wsBuffer?.length === 0) socket._wsBufferStorage = null;
  }

  function processBufferedFrames(socket) {
    while (socket._wsBuffer && socket._wsBuffer.length >= 2) {
      const buffer = socket._wsBuffer;
      const opcode = buffer[0] & 0x0f;
      const fin = Boolean(buffer[0] & 0x80);
      const masked = Boolean(buffer[1] & 0x80);
      const control = opcode >= 0x8;
      const lengthCode = buffer[1] & 0x7f;
      if (
        !masked ||
        buffer[0] & 0x70 ||
        ![0x0, 0x1, 0x2, 0x8, 0x9, 0xa].includes(opcode) ||
        (control && (!fin || lengthCode > 125)) ||
        (!control && (opcode === 0x0) !== (socket._wsFragment !== null))
      ) {
        rejectFrame(socket);
        return;
      }

      let length = lengthCode;
      let headerSize = 2;
      if (length === 126) {
        if (buffer.length < 4) break;
        length = buffer.readUInt16BE(2);
        headerSize = 4;
      } else if (length === 127) {
        if (buffer.length < 10) break;
        if (buffer[2] & 0x80) {
          rejectFrame(socket);
          return;
        }
        length = Number(buffer.readBigUInt64BE(2));
        headerSize = 10;
      }

      if ((lengthCode === 126 && length < 126) || (lengthCode === 127 && length < 65536)) {
        rejectFrame(socket);
        return;
      }

      if (length > MAX_FRAME_BYTES) {
        rejectFrame(socket, 1009);
        return;
      }

      const totalFrameSize = headerSize + 4 + length;
      if (buffer.length < totalFrameSize) break; // Partial frame, wait for more data

      const maskKey = buffer.subarray(headerSize, headerSize + 4);

      // Extract and unmask payload
      const payloadStart = headerSize + 4;
      const payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + length));
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= maskKey[i % 4];
      }

      socket._wsBuffer = buffer.subarray(totalFrameSize);

      if (opcode === 0x8) {
        if (payload.length === 1) {
          rejectFrame(socket);
          return;
        }
        if (payload.length >= 2) {
          const code = payload.readUInt16BE(0);
          const validCode =
            (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999);
          if (!validCode) {
            rejectFrame(socket);
            return;
          }
          if (!isUtf8(payload.subarray(2))) {
            rejectFrame(socket, 1007);
            return;
          }
        }
        closeSocket(socket, payload);
        return;
      }

      if (opcode === 0x9) {
        // Ping: reply with pong, echoing payload
        if (!sendWebSocketFrame(socket, payload, 0xa)) {
          dropSocket(socket);
          return;
        }
        continue;
      }

      if (opcode === 0xa) {
        // Pong: update heartbeat timestamp
        socket._lastPongAt = performance.now();
        continue;
      }

      if (socket._wsPrincipal.type === 'overlay') {
        rejectFrame(socket, 1008);
        return;
      }

      // Text (0x1) / Binary (0x2) / Continuation (0x0)
      // Client messages are not consumed; retain only incremental UTF-8 validation state.
      if (opcode !== 0x0 && !fin) {
        socket._wsFragment = opcode === 0x1 ? new TextDecoder('utf-8', { fatal: true }) : true;
        socket._wsFragmentBytes = 0;
      }
      if (socket._wsFragment !== null) {
        if (socket._wsFragmentBytes + payload.length > MAX_MESSAGE_BYTES) {
          rejectFrame(socket, 1009);
          return;
        }
        socket._wsFragmentBytes += payload.length;
        if (socket._wsFragment !== true) {
          try {
            socket._wsFragment.decode(payload, { stream: !fin });
          } catch (_) {
            rejectFrame(socket, 1007);
            return;
          }
        }
        if (fin) {
          socket._wsFragment = null;
          socket._wsFragmentBytes = 0;
        }
      } else if (opcode === 0x1 && !isUtf8(payload)) {
        rejectFrame(socket, 1007);
        return;
      }
    }
  }

  function ensureHeartbeat() {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      const now = performance.now();
      for (const socket of Array.from(sockets)) {
        if (now - socket._lastPongAt > socketTimeoutMs) {
          dropSocket(socket);
        } else if (!sendWebSocketFrame(socket, Buffer.alloc(0), 0x9)) {
          dropSocket(socket);
        }
      }
    }, heartbeatIntervalMs);
    heartbeatTimer.unref();
  }

  function broadcastSnapshot(context, reason) {
    if (sockets.size === 0) return;
    const reasons = pendingSnapshot?.reasons ?? new Set();
    reasons.delete(reason);
    reasons.add(reason);
    pendingSnapshot = { context, reason, reasons };
    if (snapshotFlushQueued) return;
    snapshotFlushQueued = true;
    queueMicrotask(() => {
      snapshotFlushQueued = false;
      const next = pendingSnapshot;
      pendingSnapshot = null;
      if (!next || sockets.size === 0) return;
      const reasons = [...next.reasons];
      // The desktop admin consumes settings patches. Full-snapshot clients such as gift audit do not use the avatar.
      const sharedReasons = next.reasons.has(ACCOUNT_AVATAR_REASON)
        ? reasons.filter(reason => reason !== ACCOUNT_AVATAR_REASON) : reasons;
      const bounded = reasons.every(value => Object.hasOwn(HOT_SNAPSHOT_FIELDS, value));
      const byScope = new Map();
      const recipients = [...sockets].filter(socket => {
        if (socket._wsPrincipal.type === 'admin') return socket._wsMusicEvents || sharedReasons.length > 0;
        const scope = socket._wsPrincipal.scope;
        if (socket._wsDanmakuEvents && sharedReasons.length === 1 && !receivesOverlaySnapshot(scope, sharedReasons[0], true)) return false;
        if (!byScope.has(scope)) byScope.set(scope, sharedReasons.filter(reason => receivesOverlaySnapshot(scope, reason)));
        return byScope.get(scope).length > 0;
      });
      if (!recipients.length) return;
      const changed = bounded ? new Set(reasons.flatMap(value => HOT_SNAPSHOT_FIELDS[value])) : null;
      const payload = {
        type: 'snapshot',
        reason: next.reason,
        state: readSnapshot(next.context, recipients, true, changed),
      };
      const sharedPayload = next.reason === ACCOUNT_AVATAR_REASON
        ? { ...payload, reason: sharedReasons.at(-1) } : payload;
      const frames = new Map();
      for (const socket of recipients) {
        const message = socket._wsMusicEvents ? payload : sharedPayload;
        if (!sendWebSocket(socket, message, frames, changed, byScope.get(socket._wsPrincipal.scope) ?? reasons)) dropSocket(socket);
      }
    });
  }

  function broadcast(payload, options = {}) {
    const topic = String(options.topic || '');
    const frames = new Map();
    for (const socket of Array.from(sockets)) {
      if (topic && !socket._wsTopics?.has(topic)) continue;
      if (!sendWebSocket(socket, payload, frames)) dropSocket(socket);
    }
  }

  function stop(options = {}) {
    if (stopped) return;
    stopped = true;
    pendingSnapshot = null;
    snapshotFlushQueued = false;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const socket of Array.from(sockets)) {
      if (options.shutdownPayload && !sendWebSocket(socket, options.shutdownPayload)) {
        dropSocket(socket);
        continue;
      }
      closeSocket(socket, Buffer.from([0x03, 0xe9])); // 1001 going away
    }
  }

  return {
    handleUpgrade: handleWebSocketUpgrade,
    broadcastSnapshot,
    broadcast,
    stop,
    hasOverlayConnections: () => [...sockets].some((socket) =>
      !socket.destroyed && !socket._wsCleanedUp && socket._wsPrincipal?.type === 'overlay'),
  };
}

function readSnapshot(context, sockets, incremental = false, changed = null) {
  const fields = new Set();
  let admin = false;
  for (const socket of sockets) {
    if (socket._wsPrincipal?.type === 'admin') {
      if (!socket._wsMusicEvents) return context.getState();
      if (!incremental) return context.getState(undefined, { musicEvents: true });
      admin = true;
      continue;
    }
    const requested = getOverlayStateFields(socket._wsPrincipal?.scope);
    for (const field of requested) fields.add(field);
  }
  if (admin) {
    if (!changed) return context.getState(undefined, { exclude: MUSIC_EVENT_FIELDS.filter(field => !fields.has(field)) });
    for (const field of changed) fields.add(field);
  }
  return context.getState([...fields], { includeRecentGifts: admin });
}

function sendWebSocket(socket, payload, frames, changed = null, reasons = []) {
  if (!socket._wsPrincipal) return false;
  const partial = socket._wsMusicEvents && payload.type === 'snapshot' && payload.reason !== 'connect';
  const key = `${socket._wsPrincipal.type}:${socket._wsPrincipal.scope || ''}:${partial ? 'music-events' : ''}`;
  let frame = frames?.get(key);
  if (frame === undefined) {
    let projected = projectWebSocketPayload(socket._wsPrincipal, payload);
    if (partial) projected = { ...projected, type: 'snapshot:patch',
      ...(reasons.length > 1 ? { reasons } : {}),
      state: Object.fromEntries(Object.entries(projected.state).filter(([field]) =>
        changed ? changed.has(field) : !MUSIC_EVENT_FIELDS.includes(field))) };
    if (socket._wsPrincipal.type === 'overlay' && reasons.length && projected) {
      // Unknown causes retain the legacy scalar path. Only public page invalidations may be added to the frame.
      const visible = reasons.filter(reason => Object.hasOwn(HOT_SNAPSHOT_FIELDS, reason)
        || OVERLAY_REASON_SCOPES.has(reason) || SHARED_OVERLAY_REASONS.has(reason));
      projected.reason = reasons.includes(payload.reason) ? payload.reason : reasons.at(-1);
      if (visible.some(reason => reason !== projected.reason)) projected.reasons = visible;
    }
    frame = projected === null ? null : encodeWebSocketFrame(Buffer.from(JSON.stringify(projected)), 0x1);
    frames?.set(key, frame);
  }
  return frame === null || writeWebSocketFrame(socket, frame);
}

function sendWebSocketFrame(socket, payload, opcode) {
  return writeWebSocketFrame(socket, encodeWebSocketFrame(payload, opcode));
}

function encodeWebSocketFrame(payload, opcode) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function writeWebSocketFrame(socket, frame) {
  const pendingBytes = Math.max(0, Number(socket.writableLength) || 0);
  const maxPendingBytes = Math.max(1, Number(socket._wsMaxPendingBytes) || MAX_PENDING_BYTES);
  if (socket.destroyed || pendingBytes + frame.length > maxPendingBytes) return false;
  try {
    socket.write(frame);
    return true;
  } catch (_) {
    return false;
  }
}

function parseSubscriptionTopics(searchParams) {
  const topics = new Set();
  for (const value of searchParams.getAll('topic')) {
    for (const topic of String(value).split(',')) {
      const normalized = topic.trim().toLowerCase();
      if (SUBSCRIPTION_TOPICS.has(normalized)) topics.add(normalized);
    }
  }
  return topics;
}

module.exports = {
  createWebSocketHub,
  sendWebSocket,
};
