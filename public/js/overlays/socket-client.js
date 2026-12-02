'use strict';

import { applyRoomGuardState } from '../shared/bilibili-guard-icons.js';

const DEFAULT_RECONNECT_BASE_DELAY_MS = 800;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30000;
const DEFAULT_RECONNECT_EXPONENT_MAX = 6;
const STABLE_CONNECTION_MS = 30000;
const STALE_OUTPUT_TIMEOUT = 30000;

export function snapshotReasons(payload) {
  return Array.isArray(payload.reasons) ? [...new Set([...payload.reasons, payload.reason])] : [payload.reason];
}

/**
 * Build the WebSocket URL used by browser-source overlays.
 * @param {Object} [options]
 * @param {Location} [options.locationRef]
 * @param {string} [options.token]
 * @param {string} [options.topic] Subscription topic, e.g. the danmaku overlay.
 * @param {string} [options.snapshot] Optional snapshot mode negotiated with the local hub.
 * @returns {string}
 */
export function buildOverlaySocketUrl({
  locationRef = globalThis.location,
  token = globalThis.window?.__API_TOKEN__,
  topic = '',
  snapshot = '',
} = {}) {
  const protocol = locationRef?.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = [];
  if (token) query.push(`token=${encodeURIComponent(String(token))}`);
  if (topic) query.push(`topic=${encodeURIComponent(String(topic))}`);
  if (snapshot) query.push(`snapshot=${encodeURIComponent(String(snapshot))}`);
  return `${protocol}//${locationRef?.host || ''}/ws${query.length ? `?${query.join('&')}` : ''}`;
}

/**
 * Create an idempotent overlay WebSocket lifecycle controller.
 * @param {Object} [options]
 * @param {Function} [options.onOpen]
 * @param {Function} [options.onReconnect]
 * @param {Function} [options.onMessage]
 * @param {Function} [options.onClose] Receives the close event and whether this socket reached open.
 * @param {Function} [options.onError]
 * @param {Function} [options.onParseError]
 * @param {number} [options.reconnectBaseDelayMs]
 * @param {number} [options.reconnectMaxDelayMs]
 * @param {number} [options.reconnectExponentMax]
 * @param {string} [options.topic] Subscription topic appended to the socket URL.
 * @param {string} [options.snapshot] Snapshot mode used on every connection.
 * @param {boolean} [options.closeOnError] Close the current socket on a connection error so the close path reconnects.
 * @param {Function} [options.WebSocketClass]
 * @param {Function} [options.setTimeoutFn]
 * @param {Function} [options.clearTimeoutFn]
 * @returns {{start: Function, connect: Function, dispose: Function}}
 */
export function createOverlaySocket(options = {}) {
  const {
    onOpen,
    onReconnect,
    onMessage,
    onClose,
    onWorkspaceEnd,
    onError,
    onParseError,
    reconnectBaseDelayMs = DEFAULT_RECONNECT_BASE_DELAY_MS,
    reconnectMaxDelayMs = DEFAULT_RECONNECT_MAX_DELAY_MS,
    reconnectExponentMax = DEFAULT_RECONNECT_EXPONENT_MAX,
    locationRef,
    token,
    topic = '',
    snapshot = '',
    closeOnError = false,
    WebSocketClass = globalThis.WebSocket,
    setTimeoutFn = globalThis.setTimeout,
    clearTimeoutFn = globalThis.clearTimeout,
  } = options;

  let socket = null;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let connectionGeneration = 0;
  let openedGeneration = 0;
  let openedAt = 0;
  let workspaceEnded = false;
  let visibilityTimer = null;
  let started = false;
  let disposed = false;

  function clearReconnectTimer() {
    if (reconnectTimer === null) return;
    clearTimeoutFn(reconnectTimer);
    reconnectTimer = null;
  }

  function isCurrentConnection(candidate, generation) {
    return !disposed && started && socket === candidate && connectionGeneration === generation;
  }

  function scheduleReconnect() {
    if (disposed || !started || reconnectTimer !== null) return;
    const exponent = Math.min(reconnectAttempts, reconnectExponentMax);
    const delay = Math.min(reconnectMaxDelayMs, reconnectBaseDelayMs * 2 ** exponent);
    reconnectAttempts += 1;
    reconnectTimer = setTimeoutFn(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function handleOpen(candidate, generation, event) {
    if (!isCurrentConnection(candidate, generation)) return;
    if (visibilityTimer !== null) clearTimeoutFn(visibilityTimer);
    visibilityTimer = null;
    if (workspaceEnded) {
      (locationRef || globalThis.location)?.reload?.();
      return;
    }
    openedGeneration = generation;
    openedAt = event.timeStamp;
    const wasReconnecting = reconnectAttempts > 0;
    clearReconnectTimer();
    onOpen?.(event);
    if (wasReconnecting) onReconnect?.(event);
  }

  function clearWorkspaceOutput() {
    if (workspaceEnded) return;
    workspaceEnded = true;
    globalThis.document?.documentElement?.style.setProperty('display', 'none', 'important');
    onWorkspaceEnd?.();
  }

  function handleMessage(candidate, generation, event) {
    if (!isCurrentConnection(candidate, generation)) return;
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch (error) {
      onParseError?.(error, event);
      return;
    }
    if (!isCurrentConnection(candidate, generation)) return;
    if (payload.type === 'shutdown' && payload.reason === 'account_changed') {
      clearWorkspaceOutput();
      return;
    }
    if (workspaceEnded) return;
    if (payload.type === 'snapshot' && payload.state) applyRoomGuardState(payload.state.roomGuard);
    onMessage?.(payload, event);
  }

  function handleClose(candidate, generation, event) {
    if (!isCurrentConnection(candidate, generation)) return;
    socket = null;
    const wasOpen = openedGeneration === generation;
    if (wasOpen && event.timeStamp - openedAt >= STABLE_CONNECTION_MS) reconnectAttempts = 0;
    if (globalThis.document && visibilityTimer === null && !workspaceEnded) {
      visibilityTimer = setTimeoutFn(clearWorkspaceOutput, STALE_OUTPUT_TIMEOUT);
    }
    onClose?.(event, wasOpen);
    scheduleReconnect();
  }

  function connect() {
    if (disposed) return null;
    started = true;
    if (socket !== null || reconnectTimer !== null) return socket;
    if (typeof WebSocketClass !== 'function') {
      const error = new Error('WebSocket is not available');
      onError?.(error);
      scheduleReconnect();
      return null;
    }

    const generation = ++connectionGeneration;
    let candidate;
    try {
      candidate = new WebSocketClass(buildOverlaySocketUrl({ locationRef, token, topic, snapshot }));
    } catch (error) {
      onError?.(error);
      scheduleReconnect();
      return null;
    }
    socket = candidate;
    candidate.addEventListener('open', (event) => handleOpen(candidate, generation, event));
    candidate.addEventListener('message', (event) => handleMessage(candidate, generation, event));
    candidate.addEventListener('error', (event) => {
      if (!isCurrentConnection(candidate, generation)) return;
      onError?.(event);
      if (closeOnError) candidate.close();
    });
    candidate.addEventListener('close', (event) => handleClose(candidate, generation, event));
    return candidate;
  }

  function start() {
    if (disposed) return false;
    const wasStarted = started;
    started = true;
    connect();
    return !wasStarted;
  }

  function dispose() {
    if (visibilityTimer !== null) clearTimeoutFn(visibilityTimer);
    visibilityTimer = null;
    if (disposed) return;
    disposed = true;
    started = false;
    connectionGeneration += 1;
    clearReconnectTimer();
    const currentSocket = socket;
    socket = null;
    currentSocket?.close();
  }

  return { start, connect, dispose };
}
