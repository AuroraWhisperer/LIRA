'use strict';

const { randomUUID } = require('node:crypto');
const { RANK_BOARDS, normalizeRankRoom, rankBoardTitle } = require('./live-rank-provider');

const REFRESH_MS = 500;
const CONTEXT_TTL_MS = 60000;
const AREA_INDEX = RANK_BOARDS.findIndex(board => board.id === 'popular-area');
const AREA_BOARD = RANK_BOARDS[AREA_INDEX];

function versionBoard(board) {
  return { ...board, version: randomUUID() };
}

function emptyBoard({ id, title, limit, unit }) {
  return versionBoard({ id, title, limit, unit, status: 'loading', rows: [], current: null });
}

function areaListKey(area) {
  return area && JSON.stringify([area.type, area.rankId, area.parentAreaId, area.areaId]);
}

// One demand-driven owner serves the admin, canvas previews and every scene source.
function createLiveRankService({ provider, demand, getScope, getRoomProfile, onUpdate = () => {},
  now = Date.now, monotonicNow = () => performance.now(), timers = globalThis }) {
  let run;
  let active = false;
  let disposed = false;
  const scopeKey = scope => scope?.owner && scope.roomId ? JSON.stringify([scope.owner, scope.roomId]) : '';
  const currentKey = () => scopeKey(getScope());
  function stop() {
    if (!run) return;
    timers.clearTimeout(run.timer);
    run.abort.abort();
    run.areaAbort?.abort();
    run = null;
  }
  function publish(entry) {
    if (run !== entry || currentKey() !== entry.key) return;
    entry.version = randomUUID();
    onUpdate();
  }
  function ensure(profile) {
    const key = currentKey();
    if (run?.key !== key) stop();
    if (!key || !active || disposed || run) return;
    run = { key, abort: new AbortController(), version: randomUUID(), room: null, roomExpiresAt: 0, loadingRoom: false,
      area: undefined, areaCheckAt: 0, checkingArea: false, areaFailures: 0, areaAbort: null,
      areaListLimitedUntil: 0, boards: RANK_BOARDS.map(emptyBoard),
      due: new Map(), pending: new Set(), failures: new Map(), timer: null, error: '', roomFailures: 0 };
    void refresh(run, profile);
  }
  const valid = entry => !disposed && active && run === entry && currentKey() === entry.key && !entry.abort.signal.aborted;
  function retryDelay(failures, error) {
    return Math.max(Math.min(30000, 1000 * 2 ** Math.min(5, failures - 1)), error?.retryAfterMs || 0);
  }
  function schedule(entry, delay) {
    if (!valid(entry)) { ensure(); return; }
    timers.clearTimeout(entry.timer);
    entry.timer = timers.setTimeout(() => { entry.timer = null; void refresh(entry); }, Math.max(0, Math.ceil(delay)));
    entry.timer?.unref?.();
  }
  function boardDue(entry, id) {
    if (entry.pending.has(id)) return Infinity;
    if (id === AREA_BOARD.id && (entry.area === undefined || entry.checkingArea || entry.areaFailures)) return Infinity;
    return entry.due.get(id) ?? 0;
  }
  function scheduleNext(entry) {
    if (entry.loadingRoom || entry.error) return;
    const dueBoards = RANK_BOARDS.map(({ id }) => boardDue(entry, id));
    const areaCheck = entry.checkingArea ? Infinity : entry.areaCheckAt;
    schedule(entry, Math.min(entry.roomExpiresAt, areaCheck, ...dueBoards) - monotonicNow());
  }
  function markStale(board, delay) {
    return versionBoard({ ...board, status: 'stale', message: '更新延迟，正在重试', retryAt: now() + delay });
  }
  async function refreshArea(entry) {
    entry.checkingArea = true;
    try {
      const area = await provider.getArea(entry.room, entry.abort.signal);
      if (!valid(entry)) { ensure(); return; }
      if (entry.error) return;
      const previous = entry.area;
      const targetChanged = areaListKey(area) !== areaListKey(previous);
      const recovered = entry.areaFailures > 0;
      entry.area = area;
      entry.areaCheckAt = monotonicNow() + CONTEXT_TTL_MS;
      entry.areaFailures = 0;
      if (targetChanged) {
        entry.areaAbort?.abort();
        entry.areaAbort = new AbortController();
        entry.pending.delete(AREA_BOARD.id);
        const delay = entry.areaListLimitedUntil - monotonicNow();
        // A different category has its own rows, but uses the same area-list endpoint.
        if (area && delay > 0) entry.due.set(AREA_BOARD.id, entry.areaListLimitedUntil);
        else {
          entry.due.delete(AREA_BOARD.id);
          entry.failures.delete(AREA_BOARD.id);
        }
      }
      const retryingList = entry.failures.has(AREA_BOARD.id);
      if (targetChanged || area?.title !== previous?.title || (recovered && retryingList)) {
        const base = targetChanged ? emptyBoard(AREA_BOARD) : entry.boards[AREA_INDEX];
        const board = { ...base, title: rankBoardTitle(AREA_BOARD, area) };
        const delay = (entry.due.get(AREA_BOARD.id) ?? 0) - monotonicNow();
        entry.boards[AREA_INDEX] = retryingList && delay > 0 ? markStale(board, delay) : versionBoard(board);
        publish(entry);
      }
    } catch (error) {
      if (!valid(entry)) { ensure(); return; }
      const delay = retryDelay(++entry.areaFailures, error);
      entry.areaCheckAt = monotonicNow() + delay;
      entry.boards[AREA_INDEX] = markStale(entry.boards[AREA_INDEX], delay);
      publish(entry);
    } finally { entry.checkingArea = false; }
    if (!entry.loadingRoom && !entry.error) refreshBoards(entry);
  }
  async function refreshBoard(entry, definition, index) {
    const { id } = definition;
    const areaSignal = id === AREA_BOARD.id ? entry.areaAbort.signal : null;
    const startedAt = monotonicNow();
    entry.pending.add(id);
    try {
      const board = await provider.getBoard(definition, { room: entry.room, area: entry.area }, areaSignal || entry.abort.signal);
      if (!valid(entry)) { ensure(); return; }
      if (entry.error || areaSignal?.aborted || (areaSignal && entry.areaFailures)) return;
      entry.boards[index] = versionBoard(areaSignal ? { ...board, title: rankBoardTitle(definition, entry.area) } : board);
      entry.failures.delete(id);
      entry.due.set(id, startedAt + REFRESH_MS);
    } catch (error) {
      if (!valid(entry)) { ensure(); return; }
      if (areaSignal?.aborted) return;
      const failures = (entry.failures.get(id) || 0) + 1;
      const delay = retryDelay(failures, error);
      entry.failures.set(id, failures);
      entry.due.set(id, monotonicNow() + delay);
      if (areaSignal && (error?.status === 429 || error?.retryAfterMs > 0)) entry.areaListLimitedUntil = entry.due.get(id);
      if (entry.error || (areaSignal && entry.areaFailures)) return;
      entry.boards[index] = markStale(entry.boards[index], delay);
    } finally {
      if (!areaSignal?.aborted) entry.pending.delete(id);
    }
    publish(entry);
    scheduleNext(entry);
  }
  function refreshBoards(entry) {
    if (!entry.checkingArea && monotonicNow() >= entry.areaCheckAt) void refreshArea(entry);
    RANK_BOARDS.forEach((definition, index) => {
      if (boardDue(entry, definition.id) <= monotonicNow()) {
        void refreshBoard(entry, definition, index);
      }
    });
    scheduleNext(entry);
  }
  async function refresh(entry, confirmedProfile) {
    if (!valid(entry)) { ensure(); return; }
    try {
      if (!entry.room || monotonicNow() >= entry.roomExpiresAt) {
        entry.loadingRoom = true;
        const profile = confirmedProfile === undefined ? await getRoomProfile() : confirmedProfile;
        if (!valid(entry)) { ensure(); return; }
        const previous = entry.room;
        // room_init can confirm the canonical room ID without returning its UID.
        const uid = String(profile?.uid ?? '');
        if (previous && (String(profile?.roomId) !== previous.roomId || (uid && uid !== previous.uid))) {
          stop();
          ensure(profile);
          return;
        }
        entry.room = normalizeRankRoom(profile);
        entry.roomExpiresAt = monotonicNow() + CONTEXT_TTL_MS;
        entry.roomFailures = 0;
        entry.loadingRoom = false;
        if (!previous || entry.error) {
          entry.error = '';
          publish(entry);
        }
      }
      refreshBoards(entry);
    } catch (error) {
      if (!valid(entry)) { ensure(); return; }
      entry.loadingRoom = false;
      entry.error = '直播间或榜单连接暂不可用，正在重试';
      entry.boards = entry.boards.map(board => versionBoard({ ...board, status: 'stale' }));
      publish(entry);
      schedule(entry, retryDelay(++entry.roomFailures, error));
    }
  }
  demand.subscribe(value => {
    active = value;
    if (active) ensure();
    else stop();
  });
  function touch() {
    if (disposed) return;
    demand.touch();
    ensure();
  }
  function getSnapshot() {
    touch();
    return run ? { version: run.version, room: run.room, intervalMs: REFRESH_MS,
      status: run.error ? 'stale' : run.room ? 'ready' : 'loading', message: run.error,
      boards: run.boards.slice(), serverNow: now() }
      : { version: 'unavailable', room: null, boards: [], status: 'unavailable',
        message: '请先登录 LIRA 并配置当前账号的直播间', intervalMs: REFRESH_MS, serverNow: now() };
  }
  return { getSnapshot, touch, dispose() { disposed = true; demand.dispose(); stop(); } };
}

module.exports = { REFRESH_MS, createLiveRankService };
