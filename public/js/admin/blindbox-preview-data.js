import { usesHeartBoxStats } from '../shared/blindbox-styles.js';

export const BLINDBOX_PREVIEW_SAMPLE = Object.freeze({
  summary: { boxCount: 26, totalCost: 390, totalValue: 4699, totalProfit: 4309 },
  heartBoxProgress: { totalDraws: 26, openedSinceCastle: 7, lastCastleDraws: 15, previousCastleDraws: 4 },
  perUser: [
    { userName: '心动测试', boxCount: 20, totalProfit: 4223 },
    { userName: '雾岛听雨', boxCount: 4, totalProfit: 98 },
    { userName: '星川折纸', boxCount: 1, totalProfit: 1 },
    { userName: '晚风不归', boxCount: 1, totalProfit: -13 },
  ],
});

// One read per visible box filter. Changing the gift source invalidates even a late, successful response.
export function createBlindboxStatsReader(readStats) {
  const filters = new Map();
  let source;
  function notify(entry) {
    for (const receive of entry.listeners) receive(entry.data, Boolean(entry.request), Boolean(entry.failed));
  }
  function cancel(entry) {
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
    entry.request?.abort();
    entry.request = null;
  }
  async function read(entry) {
    if (source?.epoch == null || filters.get(entry.heartOnly) !== entry || entry.waitingForSource) return;
    if (entry.request) { entry.dirty = true; return; }
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
    const { epoch, revision } = source;
    const request = new AbortController();
    entry.request = request;
    entry.dirty = false;
    const current = () => entry.request === request && !request.signal.aborted
      && source?.epoch === epoch && source?.revision === revision;
    notify(entry);
    try {
      if (!current()) return;
      const value = await readStats(entry.heartOnly, request.signal, epoch);
      if (current()) { entry.data = value; entry.retries = 0; entry.failed = false; }
    } catch (error) {
      if (!current()) return;
      const transient = !error.status || error.status === 408 || error.status === 429 || error.status >= 500;
      if (!transient) entry.data = null;
      entry.failed = true;
      entry.waitingForSource = !transient;
      if (transient && entry.retries < 2) {
        entry.retryTimer = setTimeout(() => {
          if (source?.epoch !== epoch || source?.revision !== revision || filters.get(entry.heartOnly) !== entry) return;
          entry.retryTimer = null;
          void read(entry);
        }, 1000 * ++entry.retries);
      }
    } finally {
      if (entry.request === request && !request.signal.aborted) {
        entry.request = null;
        if (entry.dirty) void read(entry);
        else notify(entry);
      }
    }
  }
  return {
    update(next) {
      if (source?.epoch === next?.epoch && source?.revision === next?.revision) return;
      const changedSource = source?.epoch !== next?.epoch;
      source = next;
      for (const entry of filters.values()) {
        clearTimeout(entry.retryTimer);
        entry.retryTimer = null;
        entry.retries = 0;
        if (changedSource) {
          cancel(entry);
          entry.waitingForSource = false;
          entry.data = null;
          entry.failed = false;
          notify(entry);
        }
        void read(entry);
      }
    },
    subscribe(heartOnly, receive) {
      let entry = filters.get(heartOnly);
      if (!entry) {
        entry = { heartOnly, listeners: new Set(), data: null, retries: 0 };
        filters.set(heartOnly, entry);
      }
      entry.listeners.add(receive);
      receive(entry.data, Boolean(entry.request), Boolean(entry.failed));
      if (entry.listeners.size === 1) void read(entry);
      return () => {
        if (!entry.listeners.delete(receive) || entry.listeners.size) return;
        cancel(entry);
        filters.delete(heartOnly);
      };
    },
  };
}

export function createBlindboxCanvasData(startDisplay, readStats, sendMode) {
  const reader = createBlindboxStatsReader(readStats);
  const layers = new Set();
  const panels = new Set();
  let mode = 'live';
  let lastDesktopMode;
  let source;
  let stopDisplay;
  function selectMode(value) {
    if (mode === value) return;
    mode = value;
    for (const render of panels) render(mode);
  }
  function sync() {
    reader.update(!document.hidden && mode === 'live' && source?.mode === 'live' ? source : null);
    for (const render of layers) render();
  }
  return {
    setMode(value) {
      selectMode(value);
      sync();
      if (source && sendMode) void sendMode(value).catch(() => {
        if (source && mode === value) { selectMode(source.mode); sync(); }
      });
    },
    subscribeMode(render) {
      panels.add(render);
      render(mode);
      return () => panels.delete(render);
    },
    startData({ emit, controller }) {
      let stats;
      let failed = false;
      let last;
      let lastFailed;
      const render = () => {
        const data = mode === 'sample' ? BLINDBOX_PREVIEW_SAMPLE : stats;
        const error = mode === 'live' && failed;
        if (data !== last || error !== lastFailed) {
          last = data; lastFailed = error;
          emit(error ? { ...data, previewError: true } : data);
        }
      };
      layers.add(render);
      if (!stopDisplay) {
        document.addEventListener('visibilitychange', sync);
        stopDisplay = startDisplay(display => {
          source = display?.previewData?.blindbox;
          if (source && source.mode !== lastDesktopMode) selectMode(source.mode);
          lastDesktopMode = source?.mode;
          sync();
        });
      }
      let heartOnly;
      let stopStats;
      const stopConfig = controller.subscribe(({ draft }) => {
        const next = usesHeartBoxStats(draft.blindboxStyle, draft.heartBoxOnly);
        if (heartOnly === next && stopStats) return;
        heartOnly = next;
        stopStats?.();
        stopStats = reader.subscribe(heartOnly, (value, _loading, error) => { stats = value; failed = error; render(); });
      });
      return () => {
        if (!layers.delete(render)) return;
        stopConfig(); stopStats();
        if (!layers.size) {
          stopDisplay(); stopDisplay = null;
          document.removeEventListener('visibilitychange', sync);
          source = null;
          reader.update(null);
        }
      };
    },
  };
}
