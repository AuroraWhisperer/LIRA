import { eventBus, Events } from '../shared/event-bus.js';
import { stateService } from './state.js';

// The display relay carries invalidations and preview choice, never the unlimited audience list.
const listeners = new Map();
let mode = 'live';
let epoch = 0;
let revision = 0;
let connected = !stateService.hasConnected || stateService.ws?.readyState === 1;
let view = stateService.getAppState()?.gifts?.viewRevision;
let stopGift;
let timer;
let midnightTimer;

function snapshot(metrics) {
  if (!metrics && mode === 'sample') return { mode };
  return { mode, epoch: connected && !stateService.shuttingDown && view !== null ? epoch : null, revision };
}
function updateGiftSubscription() {
  const live = snapshot(true).epoch !== null && listeners.size && (mode === 'live' || [...listeners.values()].includes(true));
  if (live && !stopGift) {
    stopGift = eventBus.on(Events.GIFT_RECEIVED, () => {
      if (timer == null) timer = setTimeout(refreshBlindboxPreview, 500);
    });
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    midnightTimer = setTimeout(() => {
      stopGift(); stopGift = null;
      epoch++;
      refreshBlindboxPreview();
    }, midnight.getTime() - Date.now());
  } else if (!live && stopGift) {
    stopGift(); stopGift = null;
    clearTimeout(timer); timer = null;
    clearTimeout(midnightTimer);
  }
}
function publish() {
  updateGiftSubscription();
  for (const [receive, metrics] of listeners) receive(snapshot(metrics));
}
function disconnect() {
  connected = false;
  view = null;
  publish();
}
eventBus.on('ws:disconnected', disconnect);
eventBus.on('app:shutdown', disconnect);
eventBus.on(Events.STATE_LOADED, ({ state, isConnectionSnapshot }) => {
  const next = state?.gifts?.viewRevision;
  if (!isConnectionSnapshot && (!connected || next === view)) return;
  connected = true;
  view = next;
  epoch++;
  publish();
});

export function setBlindboxPreviewMode(value) {
  if (mode === value) return;
  mode = value;
  publish();
}
export function refreshBlindboxPreview() {
  clearTimeout(timer); timer = null;
  revision++;
  publish();
}
export function subscribeBlindboxPreviewSource(receive, { metrics = false } = {}) {
  listeners.set(receive, metrics);
  updateGiftSubscription();
  receive(snapshot(metrics));
  return () => {
    listeners.delete(receive);
    updateGiftSubscription();
  };
}
