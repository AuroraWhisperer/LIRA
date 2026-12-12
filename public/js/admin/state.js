// 编写人：Aurora
// 全局状态管理和数据加载
'use strict';

import { showError } from '../shared/utils.js';
import { eventBus, Events } from '../shared/event-bus.js';
import { applyRoomGuardState } from '../shared/bilibili-guard-icons.js';

const SONG_HISTORY_REASONS = new Set(['queue:add', 'database:clear', 'database:clear-all']);

/**
 * 状态管理服务
 * 负责管理应用状态、歌曲数据和WebSocket连接
 */
export class StateService {
  constructor() {
    this.appState = null;
    this.songs = [];
    this.songReloadTimer = null;
    this.songReloadVersion = 0;
    this.songInvalidationVersion = 0;
    this.pendingSongReload = null;
    this.readSongFilters = () => ({});
    this.stateReloadVersion = 0;
    this.pendingStateReload = null;
    this.liveStatusRequest = 0;
    this.liveStatusConnectionVersion = 0;
    this.realtimeVersion = 0;
    this.realtimeFields = new Map();
    this.shuttingDown = false;
    this.songLanguages = new Set();
    this.songArtists = new Set();
    this.songTags = new Set();
    this.ws = null;
    this.hasConnected = false;
    this.hasConnectionSnapshot = false;
    this.reconnectTimer = null;
    this.lyricVersion = { generation: null, sequence: 0 };
    this.giftCatalogVersion = '';
  }

  /**
   * 连接WebSocket
   */
  connectSocket() {
    if (this.shuttingDown || this.ws || this.reconnectTimer !== null) return;
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = window.__API_TOKEN__;
    const wsUrl = `${protocol}//${location.host}/ws?snapshot=music-events-v1${token ? '&token=' + encodeURIComponent(token) : ''}`;
    this.ws = new WebSocket(wsUrl);
    const connection = this.ws;
    let lastAcceptedRequestId;

    this.ws.addEventListener('open', () => {
      if (this.ws !== connection || this.shuttingDown) return;
      if (this.hasConnected) this.scheduleSongReload();
      this.hasConnected = true;
      eventBus.emit('ws:connected');
    });

    this.ws.addEventListener('message', (event) => {
      if (this.ws !== connection || this.shuttingDown) return;
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch (_) {
        return;
      }
      if (!isRecord(payload)) return;
      if (payload.type === 'shutdown') {
        this.setShuttingDown(true);
      } else if (payload.type === 'snapshot' || payload.type === 'snapshot:patch') {
        if (!isStateSnapshot(payload.state)) return;
        const connectionSnapshot = payload.type === 'snapshot' && payload.reason === 'connect';
        this.realtimeVersion += 1;
        if (connectionSnapshot) {
          this.liveStatusRequest += 1;
          this.liveStatusConnectionVersion = this.realtimeVersion;
        }
        for (const key of Object.keys(payload.state)) {
          if (key === 'liveStatus' && !connectionSnapshot && !this.acceptLiveStatus(payload.state.liveStatus)) continue;
          this.realtimeFields.set(key, this.realtimeVersion);
        }
        this.applySnapshot(payload.type === 'snapshot:patch' ? { ...this.appState, ...payload.state } : payload.state,
          Infinity, connectionSnapshot);
        const reasons = Array.isArray(payload.reasons) ? payload.reasons : [payload.reason];
        // SC 新增与撤回共用广播原因；按入板回执识别点歌，离板也不会漏掉这次成功。
        const results = payload.state.queue?.requestResults;
        const acceptedId = Array.isArray(results) ? results.findLast(result => result?.accepted === true)?.id : null;
        const newlyAccepted = acceptedId && acceptedId !== lastAcceptedRequestId;
        if (acceptedId) lastAcceptedRequestId = acceptedId;
        if (connectionSnapshot || newlyAccepted || reasons.some(reason => SONG_HISTORY_REASONS.has(reason))) {
          eventBus.emit('queue:song-statistics-changed');
        }
        const giftReason = reasons.findLast(isGiftSnapshotReason);
        if (giftReason) {
          eventBus.emit(Events.GIFT_RECEIVED, { reason: giftReason });
        }
        if (reasons.includes('component:styles')) window.dispatchEvent(new Event('component-styles:changed'));
        if (reasons.some(isSongsSnapshotReason)) {
          this.scheduleSongReload();
        }
      } else if (payload.type === 'overtime:update') {
        this.applyOvertimeUpdate(payload);
      } else if (payload.type === 'gift-catalog:update') {
        const snapshot = payload.snapshot;
        if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.gifts)) return;
        const version = String(snapshot.version || '').trim();
        // A catalog update without a revision cannot be safely ordered or
        // deduplicated. Ignore malformed wire messages instead of replacing a
        // usable picker state with an anonymous payload.
        if (!version) return;
        // A catalog revision can keep the same version while its freshness
        // metadata changes (for example, crossing the server's stale cutoff).
        // Deduplicate the full observable signature instead of dropping those
        // updates based on version alone.
        const signature = JSON.stringify({
          version,
          updatedAt: String(snapshot.updatedAt || snapshot.refreshedAt || ''),
          assetsUpdatedAt: String(snapshot.assetsUpdatedAt || ''),
          stale: parseBooleanLike(snapshot.stale),
          sources: snapshot.sources || null,
          gifts: snapshot.gifts.map((gift) => [String(gift?.id ?? '').trim(), String(gift?.imagePath ?? '').trim()]),
        });
        if (signature === this.giftCatalogVersion) return;
        this.giftCatalogVersion = signature;
        eventBus.emit(Events.GIFT_CATALOG_UPDATED, { snapshot });
      } else if (payload.type === 'wesing-state') {
        if (payload.state !== null && !isRecord(payload.state)) return;
        this.applyRealtimeField('weSing', payload.state);
        dispatchRealtimeState('app:wesing-state', payload.state);
      } else if (payload.type === 'lyric-source') {
        if (!isRecord(payload.state)) return;
        this.applyRealtimeField('lyricSource', payload.state);
        dispatchRealtimeState('app:lyric-source', payload.state);
      } else if (payload.type === 'lyric-state') {
        if (!this.acceptLyricState(payload.state)) return;
        this.applyRealtimeField('lyricState', payload.state);
        dispatchRealtimeState('app:lyric-state', payload.state);
      } else if (payload.type === 'lyric-timeline') {
        if (payload.timeline !== null && !isRecord(payload.timeline)) return;
        this.applyRealtimeField('lyricTimeline', payload.timeline);
        dispatchRealtimeState('app:lyric-timeline', payload.timeline);
      } else if (payload.type === 'now-playing') {
        if (!isRecord(payload.state)) return;
        this.applyRealtimeField('nowPlaying', payload.state);
        dispatchRealtimeState('app:now-playing', payload.state);
      } else if (payload.type === 'game:update') {
        dispatchRealtimeState('app:game-update', payload.session, true);
      } else if (payload.type === 'game:patch' && payload.state) {
        dispatchRealtimeState('app:game-patch', payload, true);
      } else if (payload.type === 'interaction:update') {
        dispatchRealtimeState('app:interaction-update', payload.state, true);
      } else if (payload.type === 'wheel:update') {
        dispatchRealtimeState('app:wheel-update', payload.state, true);
      }
    });

    this.ws.addEventListener('close', () => {
      if (this.ws !== connection) return;
      this.ws = null;
      this.hasConnectionSnapshot = false;
      if (this.shuttingDown) return;
      eventBus.emit('ws:disconnected');
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connectSocket();
      }, 1600);
    });
  }

  /**
   * 重新加载所有数据
   */
  async reloadAll() {
    // A completed local mutation may have no WebSocket echo while disconnected.
    this.songInvalidationVersion += 1;
    eventBus.emit(Events.SONG_LIBRARY_CHANGED, this.songInvalidationVersion);
    clearTimeout(this.songReloadTimer);
    this.songReloadTimer = null;
    await this.reloadState();
    await this.reloadSongs({ reloadState: false });
  }

  /**
   * 重新加载应用状态
   */
  reloadState() {
    const requestVersion = ++this.stateReloadVersion;
    const startedAtVersion = this.realtimeVersion;
    this.pendingStateReload = (async () => {
      const response = await fetch('/api/state', { headers: { 'X-Lira-Snapshot': 'music-events-v1' } });
      const payload = await response.json();
      if (requestVersion !== this.stateReloadVersion) return this.pendingStateReload;
      if (!payload?.ok) throw new Error(payload?.error || '读取状态失败');
      if (!isStateSnapshot(payload.data)) throw new Error('读取状态失败：数据格式错误');
      this.applySnapshot(payload.data, startedAtVersion);
      return this.appState;
    })();
    return this.pendingStateReload;
  }

  applyRealtimeField(key, state) {
    this.realtimeFields.set(key, ++this.realtimeVersion);
    this.appState = this.appState || {};
    this.appState[key] = state;
  }

  beginLiveStatusRefresh() {
    const request = ++this.liveStatusRequest;
    const startedAt = this.realtimeVersion;
    return (liveStatus) => {
      if (!this.acceptLiveStatus(liveStatus, startedAt, request)) return;
      this.realtimeFields.set('liveStatus', ++this.realtimeVersion);
      this.applySnapshot({ ...this.appState, liveStatus });
    };
  }

  acceptLiveStatus(next, startedAt = Infinity, request = this.liveStatusRequest) {
    if (startedAt < this.liveStatusConnectionVersion) return false;
    const current = this.appState?.liveStatus;
    if (Number.isSafeInteger(next?.revision) && Number.isSafeInteger(current?.revision)) {
      return next.revision >= current.revision;
    }
    // Legacy socket frames are ordered even when the server clock moves back.
    if (startedAt === Infinity) return true;
    if (request !== this.liveStatusRequest || (this.realtimeFields.get('liveStatus') ?? 0) > startedAt) return false;
    const order = Date.parse(next?.updatedAt) - Date.parse(current?.updatedAt);
    return Number.isNaN(order) || order >= 0;
  }

  applyOvertimeUpdate(payload) {
    const { state, reason } = payload;
    if (!isRecord(state)) return;
    const current = this.appState?.overtime;
    if ((Number(state.revision) || 0) > (Number(current?.revision) || 0)) {
      this.applyRealtimeField('overtime', state);
      eventBus.emit(Events.OVERTIME_UPDATED, payload);
      return;
    }

    // A quantity-limit failure updates the ledger at the current machine revision.
    const { revision, pendingCount, quantityLimitedCount } = state;
    if (reason !== 'quantity-limit' || !isNonnegativeInteger(revision) || revision !== current?.revision) return;
    if (!isNonnegativeInteger(pendingCount) || !isNonnegativeInteger(quantityLimitedCount) ||
        quantityLimitedCount > pendingCount) return;
    if (pendingCount === current.pendingCount && quantityLimitedCount === current.quantityLimitedCount) return;

    const counts = { revision, pendingCount, quantityLimitedCount };
    this.applyRealtimeField('overtime', { ...current, ...counts });
    eventBus.emit(Events.OVERTIME_UPDATED, { type: payload.type, reason, state: counts });
  }

  applySnapshot(snapshot, startedAtVersion = Infinity, isConnectionSnapshot = false) {
    if (!isStateSnapshot(snapshot)) return;
    if (isConnectionSnapshot) this.hasConnectionSnapshot = true;
    const previous = this.appState || {};
    const next = { ...snapshot };
    // HTTP hydrates untouched fields but cannot undo realtime work received
    // after that request started, including partial lyric/WeSing updates.
    for (const [key, version] of this.realtimeFields) {
      if (key !== 'liveStatus' && version > startedAtVersion) next[key] = previous[key];
    }
    if (!isConnectionSnapshot && !this.acceptLiveStatus(next.liveStatus, startedAtVersion)) {
      next.liveStatus = previous.liveStatus;
    }
    if (!this.acceptLyricState(next.lyricState) && previous.lyricState) {
      next.lyricState = previous.lyricState;
    }
    if (
      !isConnectionSnapshot &&
      previous.overtime &&
      Number(next.overtime?.revision) <= Number(previous.overtime.revision)
    ) {
      next.overtime = previous.overtime;
    }
    const changedKeys = [...new Set([...Object.keys(previous), ...Object.keys(next)])].filter(
      (key) => !sameSnapshotValue(previous[key], next[key]),
    );
    this.appState = next;
    if (changedKeys.includes('roomGuard')) applyRoomGuardState(next.roomGuard);
    if (changedKeys.includes('tags')) this.songTags = new Set(next.tags || []);
    for (const [key, eventName] of [
      ['settings', 'app:settings-state'],
      ['weSing', 'app:wesing-state'],
      ['lyricSource', 'app:lyric-source'],
      ['lyricState', 'app:lyric-state'],
      ['lyricTimeline', 'app:lyric-timeline'],
      ['nowPlaying', 'app:now-playing'],
      ['nowPlayingConfig', 'app:now-playing-config'],
    ]) {
      if (changedKeys.includes(key)) dispatchRealtimeState(eventName, next[key], key === 'nowPlaying');
    }
    if (!changedKeys.length && !isConnectionSnapshot) return;
    eventBus.emit(Events.STATE_LOADED, {
      state: this.appState,
      songs: this.songs,
      changedKeys,
      isConnectionSnapshot,
    });
  }

  /**
   * 由歌库页面提供当前筛选，供手动刷新、实时失效和重连共用。
   */
  setSongFiltersReader(readFilters) {
    this.readSongFilters = readFilters;
  }

  /**
   * 重新加载歌曲列表
   */
  async reloadSongs(options = {}) {
    clearTimeout(this.songReloadTimer);
    this.songReloadTimer = null;
    const filters = options.filters ?? this.readSongFilters();
    const params = new URLSearchParams();
    if (filters.query) params.set('query', filters.query);
    for (const category of filters.categories || []) {
      params.append('category', category);
    }
    if (filters.language) params.set('language', filters.language);
    if (filters.artist) params.set('artist', filters.artist);
    for (const tag of filters.tags || []) {
      params.append('tag', tag);
    }
    if (filters.enabledOnly === true) params.set('enabledOnly', 'true');

    const key = params.toString();
    const pending = this.pendingSongReload;
    if (pending?.key === key && pending.invalidationVersion === this.songInvalidationVersion
      && pending.reloadState === (options.reloadState === true)) return pending.promise;
    const requestVersion = ++this.songReloadVersion;
    const next = { key, invalidationVersion: this.songInvalidationVersion, reloadState: options.reloadState === true };
    this.pendingSongReload = next;
    next.promise = this.fetchSongs(params, options, requestVersion);
    try {
      return await next.promise;
    } finally {
      if (this.pendingSongReload === next) this.pendingSongReload = null;
    }
  }

  async fetchSongs(params, options, requestVersion) {
    const response = await fetch(`/api/songs?${params}`);
    const payload = await response.json();
    // 只接纳最新请求，避免旧筛选结果覆盖当前列表。
    if (requestVersion !== this.songReloadVersion) return;
    if (!payload.ok) throw new Error(payload.error || '读取歌库失败');

    this.songs = payload.data || [];
    if (options.reloadState === true) {
      await this.reloadState();
    }
    if (requestVersion !== this.songReloadVersion) return;

    // 发布歌曲更新事件
    eventBus.emit(Events.SONG_UPDATED, {
      songs: this.songs,
      languages: this.songLanguages,
      artists: this.songArtists,
      tags: this.songTags,
      // 按本次请求判断是否为完整歌库，不读取请求返回时已变化的筛选框。
      complete: params.toString() === '',
    });
  }

  /**
   * 延迟重新加载歌曲
   */
  scheduleSongReload() {
    if (this.shuttingDown) return;
    this.songInvalidationVersion += 1;
    eventBus.emit(Events.SONG_LIBRARY_CHANGED, this.songInvalidationVersion);
    clearTimeout(this.songReloadTimer);
    this.songReloadTimer = setTimeout(() => {
      this.songReloadTimer = null;
      if (this.shuttingDown) return;
      this.reloadSongs({ reloadState: false }).catch(showError);
    }, 240);
  }

  /**
   * 获取应用状态
   */
  getAppState() {
    return this.appState;
  }

  /**
   * 获取歌曲列表
   */
  getSongs() {
    return this.songs;
  }

  /**
   * 设置关闭状态
   */
  setShuttingDown(value) {
    const wasShuttingDown = this.shuttingDown;
    this.shuttingDown = value;
    if (value) {
      clearTimeout(this.songReloadTimer);
      this.songReloadTimer = null;
    }
    if (value && this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (value && !wasShuttingDown) eventBus.emit('app:shutdown');
  }

  acceptLyricState(state) {
    if (!isRecord(state)) return false;
    const generation = Number(state.generation);
    const sequence = Number(state.sequence);
    if (!Number.isFinite(generation) || !Number.isFinite(sequence)) {
      return this.lyricVersion.generation === null;
    }
    if (this.lyricVersion.generation === null || generation > this.lyricVersion.generation) {
      this.lyricVersion = { generation, sequence };
      return true;
    }
    if (generation < this.lyricVersion.generation || sequence <= this.lyricVersion.sequence) return false;
    this.lyricVersion.sequence = sequence;
    return true;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonnegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

// State consumers retain references, so compare current JSON values instead of
// caching fingerprints that could outlive an in-place update.
function sameSnapshotValue(previous, next) {
  if (previous === next) return true;
  if (previous === null || next === null || typeof previous !== 'object' || typeof next !== 'object') return false;
  if (Array.isArray(previous) || Array.isArray(next)) {
    return Array.isArray(previous) && Array.isArray(next) && previous.length === next.length &&
      previous.every((value, index) => sameSnapshotValue(value, next[index]));
  }
  const previousKeys = Object.keys(previous).filter((key) => previous[key] !== undefined);
  const nextKeys = Object.keys(next).filter((key) => next[key] !== undefined);
  return previousKeys.length === nextKeys.length && previousKeys.every((key, index) =>
    key === nextKeys[index] && sameSnapshotValue(previous[key], next[key]));
}

function isStateSnapshot(value) {
  return isRecord(value) && ['categories', 'tags'].every((key) => value[key] == null || Array.isArray(value[key]));
}

function parseBooleanLike(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0 || value === null || value === undefined) return false;
  const text = String(value).trim().toLowerCase();
  return text === 'true' || text === '1' || text === 'yes';
}

function dispatchRealtimeState(eventName, state, allowEmpty = false) {
  if ((!state && !allowEmpty) || typeof CustomEvent === 'undefined') return;
  window.dispatchEvent(new CustomEvent(eventName, { detail: state }));
}

function isGiftSnapshotReason(reason) {
  return (
    reason === 'bilibili:gift' ||
    reason === 'gift:blind-box-viewers' ||
    reason === 'gift:source' ||
    reason === 'connect' ||
    reason === 'gift:clear-recent' ||
    reason === 'database:clear-gifts' ||
    reason === 'database:clear-all'
  );
}

function isSongsSnapshotReason(reason) {
  const snapshotReason = String(reason || '');
  return ['cloud:songs', 'database:clear', 'database:clear-all'].includes(snapshotReason) || snapshotReason.startsWith('songs:');
}

// 创建单例实例
export const stateService = new StateService();
