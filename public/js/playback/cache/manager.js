// 编写人：Aurora
// 缓存管理器 - 对"我喜欢"和"歌单"类数据做跨启动 localStorage 缓存
// 命中后由 ContentLoader 后台刷新，兼顾启动速度和数据新鲜度
'use strict';

const CACHE_PREFIX = 'playbackCache:v2:';

function persistentKey(key) {
  // Older QQ favorites could have been resolved by playlist title.
  return CACHE_PREFIX + (key === 'qq:liked' ? 'qq:liked:201' : key);
}

/** 缓存有效期（毫秒） */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_MEMORY_ENTRIES = 64;
const MAX_MEMORY_BYTES = 8 * 1024 * 1024;
const MAX_PERSISTENT_ENTRIES = 64;
const MAX_PERSISTENT_BYTES = 2 * 1024 * 1024;

/**
 * 缓存管理器
 * - 内存层：当前页面生命周期内最快访问
 * - localStorage 层：页面刷新不丢缓存
 * - 账号登录态变化时由调用方清理对应平台缓存
 */
export class CacheManager {
  constructor() {
    /** @type {Map<string, {data: any, timestamp: number}>} */
    this._mem = new Map();
    // Only reuse a timestamp while localStorage still contains the exact validated string.
    this._persistentEntries = new Map();
    try {
      this._trimPersistent();
    } catch (error) {
      console.warn('[CacheManager] localStorage cleanup failed:', error.message);
    }
  }

  /**
   * 读取缓存（内存优先 → localStorage）
   * @param {string} key - 缓存键
   * @param {number} [ttlMs] - 有效期，默认 24 小时
   * @returns {any|null} 缓存数据，过期或不存在返回 null
   */
  get(key, ttlMs) {
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;

    // 1) 内存缓存
    const memEntry = this._mem.get(key);
    if (memEntry) {
      if (Date.now() - memEntry.timestamp < ttl) {
        this._mem.delete(key);
        this._mem.set(key, memEntry);
        return memEntry.data;
      }
      this._mem.delete(key);
    }

    // 2) localStorage 缓存
    try {
      const storageKey = persistentKey(key);
      const raw = localStorage.getItem(storageKey);
      if (!raw) return null;
      const entry = JSON.parse(raw);
      if (!entry || typeof entry.timestamp !== 'number') return null;
      if (Date.now() - entry.timestamp < ttl) {
        // 回填内存
        this._remember(key, entry.data, entry.timestamp, raw.length * 2);
        return entry.data;
      }
      // 过期则清理
      this._removePersistent(storageKey);
    } catch (_) {
      return null;
    }

    return null;
  }

  /**
   * 写入缓存（同时写内存和 localStorage）
   * @param {string} key - 缓存键
   * @param {any} data - 要缓存的数据
   */
  set(key, data) {
    if (data === null || data === undefined) return;

    const timestamp = Date.now();

    try {
      const raw = JSON.stringify({ data, timestamp });
      const inMemory = this._remember(key, data, timestamp, raw.length * 2);
      const storageKey = persistentKey(key);
      const bytes = (storageKey.length + raw.length) * 2;
      if (!inMemory || bytes > MAX_PERSISTENT_BYTES) {
        this._removePersistent(storageKey);
        this._trimPersistent();
        return;
      }
      this._trimPersistent(storageKey, bytes);
      try {
        localStorage.setItem(storageKey, raw);
      } catch (_) {
        this._trimPersistent(storageKey, bytes, true);
        localStorage.setItem(storageKey, raw);
      }
      this._persistentEntries.set(storageKey, { raw, timestamp });
    } catch (error) {
      // 回收自己的缓存后仍写入失败时，保留内存缓存。
      console.warn('[CacheManager] localStorage write failed:', error.message);
    }
  }

  _trimPersistent(reservedKey = '', reservedBytes = 0, reclaim = false) {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(CACHE_PREFIX)) keys.push(key);
    }
    const entries = [];
    let bytes = reservedBytes;
    for (const key of keys) {
      // Earlier versions persisted KuGou account lists under platform-only keys.
      if (key === reservedKey || key.startsWith(CACHE_PREFIX + 'kugou:')) {
        localStorage.removeItem(key);
        continue;
      }
      const raw = localStorage.getItem(key);
      const known = this._persistentEntries.get(key);
      let timestamp = known?.timestamp;
      if (!known || known.raw !== raw) {
        try { timestamp = JSON.parse(raw)?.timestamp; } catch (_) {
          localStorage.removeItem(key);
          continue;
        }
      }
      if (!Number.isFinite(timestamp) || Date.now() - timestamp >= DEFAULT_TTL_MS) {
        localStorage.removeItem(key);
      } else {
        const size = (key.length + raw.length) * 2;
        entries.push({ key, raw, timestamp, bytes: size });
        bytes += size;
      }
    }
    entries.sort((a, b) => a.timestamp - b.timestamp);
    const entryLimit = MAX_PERSISTENT_ENTRIES - Number(Boolean(reservedKey));
    const byteLimit = reclaim ? reservedBytes : MAX_PERSISTENT_BYTES;
    while (entries.length > entryLimit || bytes > byteLimit) {
      const oldest = entries.shift();
      if (!oldest) break;
      localStorage.removeItem(oldest.key);
      bytes -= oldest.bytes;
    }
    this._persistentEntries = new Map(entries.map(entry => [entry.key, entry]));
  }

  _removePersistent(storageKey) {
    this._persistentEntries.delete(storageKey);
    localStorage.removeItem(storageKey);
  }

  _remember(key, data, timestamp, bytes) {
    this._mem.delete(key);
    const cutoff = Date.now() - DEFAULT_TTL_MS;
    let retainedBytes = 0;
    for (const [existingKey, entry] of this._mem) {
      if (entry.timestamp <= cutoff) this._mem.delete(existingKey);
      else retainedBytes += entry.bytes;
    }
    if (bytes > MAX_MEMORY_BYTES) return false;
    while (this._mem.size >= MAX_MEMORY_ENTRIES || retainedBytes + bytes > MAX_MEMORY_BYTES) {
      const oldest = this._mem.keys().next().value;
      retainedBytes -= this._mem.get(oldest).bytes;
      this._mem.delete(oldest);
    }
    this._mem.set(key, { data, timestamp, bytes });
    return true;
  }

  /**
   * 删除指定缓存
   * @param {string} key
   */
  remove(key) {
    this._mem.delete(key);
    try {
      this._removePersistent(persistentKey(key));
    } catch (_) {
      /* ignore */
    }
  }

  /**
   * 按前缀清缓存
   * @param {string} prefix
   */
  clearByPrefix(prefix) {
    // 内存
    for (const key of this._mem.keys()) {
      if (key.startsWith(prefix)) this._mem.delete(key);
    }

    // localStorage
    const fullPrefix = CACHE_PREFIX + prefix;
    for (const key of this._persistentEntries.keys()) {
      if (key.startsWith(fullPrefix)) this._persistentEntries.delete(key);
    }
    try {
      const keysToRemove = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(fullPrefix)) keysToRemove.push(k);
      }
      for (const k of keysToRemove) localStorage.removeItem(k);
    } catch (_) {
      /* ignore */
    }
  }
}
