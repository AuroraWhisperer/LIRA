import { eventBus, Events } from '../../shared/event-bus.js';
import { createGiftWishFeed } from '../../shared/gift-wish-client.js';
import { stateService } from '../state.js';

export function subscribeGiftSprintPreview(emit) {
  let previous;
  const receive = state => {
    const sprint = state?.giftSprint;
    const data = sprint?.targetRmb > 0 && Number.isFinite(sprint.remainingCrystalBalls)
      ? { targetRmb: sprint.targetRmb, remainingCrystalBalls: sprint.remainingCrystalBalls } : null;
    if (previous === data || data && previous?.targetRmb === data.targetRmb
      && previous.remainingCrystalBalls === data.remainingCrystalBalls) return;
    previous = data;
    emit(data);
  };
  const stop = eventBus.on(Events.STATE_LOADED, ({ state }) => receive(state));
  receive(stateService.getAppState());
  return stop;
}

export function subscribeHeartBoxPreview(emit) {
  let revision = stateService.getAppState()?.gifts?.viewRevision;
  let lastDataRevision;
  let previous;
  function publish(data) {
    // The feed also reports the read time; only changes visible on the card travel to the frame.
    const key = JSON.stringify(data);
    if (key === previous) return;
    previous = key;
    emit(data);
  }
  const feed = createGiftWishFeed({
    path: '/api/gifts/heart-box-collection',
    onData({ viewRevision, count, target, status, completed, stages }) {
      lastDataRevision = viewRevision;
      publish(revision === undefined || viewRevision === revision ? { count, target, status, completed, stages } : null);
    },
    onError() { publish(null); },
  });
  const stop = eventBus.on(Events.STATE_LOADED, ({ state }) => {
    if (!state.gifts) return;
    const next = state.gifts?.viewRevision;
    if (next === revision) return;
    const previousRevision = revision ?? lastDataRevision;
    const wasUnavailable = revision === null;
    revision = next;
    if (next === null) { publish(null); feed.stop(); }
    else if (wasUnavailable) void feed.start();
    else if (previousRevision !== undefined && next !== previousRevision) {
      publish(null);
      void feed.refresh();
    }
  });
  if (revision !== null) void feed.start();
  return () => { stop(); feed.stop(); };
}
