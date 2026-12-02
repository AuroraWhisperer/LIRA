let initialized = false;
let current = '';
let initialization = Promise.resolve();
const listeners = new Set();
const licenseSources = new Map();

// Subscribe before reading. A notification supersedes even an initial read still in flight.
export function observeLicenseState(bridge, onState, onReadError) {
  let source = licenseSources.get(bridge);
  if (!source) {
    source = { listeners: new Set() };
    licenseSources.set(bridge, source);
    source.stop = bridge?.onStateChanged?.(snapshot => {
      source.latest = Promise.resolve(snapshot);
      for (const notify of source.listeners) {
        try { notify(snapshot); } catch (error) { reportError(error); }
      }
    });
    source.latest ??= Promise.resolve(bridge?.getState?.());
  }
  source.listeners.add(onState);
  const initial = source.latest;
  const isCurrent = () => source.latest === initial && source.listeners.has(onState);
  const ready = initial.then(snapshot => {
    if (isCurrent()) onState(snapshot);
  }, () => {
    if (isCurrent()) onReadError?.();
  });
  return { ready, unsubscribe() {
    if (!source.listeners.delete(onState) || source.listeners.size) return;
    source.stop?.();
    licenseSources.delete(bridge);
  } };
}

export function waitForAuthorizedAccountInitialization() {
  return initialization;
}

function publish(snapshot) {
  const next = snapshot?.state === 'authorized'
    ? JSON.stringify([snapshot.streamer?.accountName, snapshot.streamer?.songPageUrl || '']) : '';
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener(current);
}

// This key only invalidates UI drafts. The local API resolves and checks the real owner.
export function observeAuthorizedAccount(listener) {
  listeners.add(listener);
  listener(current);
  if (!initialized) {
    initialized = true;
    const { ready, unsubscribe } = observeLicenseState(window.liraLicense, publish);
    initialization = ready;
    window.addEventListener('pagehide', () => { unsubscribe(); listeners.clear(); }, { once: true });
  }
  return () => listeners.delete(listener);
}
