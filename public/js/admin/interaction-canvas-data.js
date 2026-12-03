import { eventBus } from '../shared/event-bus.js';
import { createInteractionClient } from '../shared/interaction-client.js';
import { readApiResponse } from '../shared/json-response.js';

function displaySession(session) {
  if (!session || !['poll', 'rating'].includes(session.kind)) return null;
  const { sessionId, kind, phase } = session;
  if (typeof sessionId !== 'string' || typeof phase !== 'string') return null;
  const display = { sessionId, kind, phase, connected: session.connected === true,
    receptionInterrupted: session.receptionInterrupted === true };
  if (kind === 'poll') {
    for (const key of ['endsAt', 'remainingMs', 'serverNowMs']) {
      if (Number.isFinite(session[key])) display[key] = session[key];
    }
    display.options = session.options.filter(option => typeof option.text === 'string'
      && Number.isFinite(option.votes) && Number.isFinite(option.percentage))
      .map(({ text, votes, percentage }) => ({ text, votes, percentage }));
  } else {
    if (phase !== 'finished') return display;
    display.average = Number.isFinite(session.average) ? session.average : null;
  }
  display.participants = Number.isSafeInteger(session.participants) ? session.participants : 0;
  return display;
}

export function subscribeInteractionPreview(emit) {
  let request;
  let retryTimer;
  let retries = 0;
  let waitingForSource = false;
  let stopped = false;
  let loaded = false;
  const client = createInteractionClient({
    async fetchState() {
      const response = await fetch('/api/interactions/session', { cache: 'no-store',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]) });
      return (await readApiResponse(response, '读取当前互动场次失败')).data;
    },
    onState({ session }) {
      clearTimeout(retryTimer);
      retryTimer = null;
      retries = 0;
      loaded = true;
      emit({ preview: true, session: displaySession(session) });
    },
  });
  async function read() {
    if (stopped || request || loaded || waitingForSource || retryTimer != null) return;
    const current = new AbortController();
    request = current;
    try {
      await client.load();
    } catch (error) {
      if (current.signal.aborted) return;
      const transient = !error.status || error.status === 408 || error.status === 429 || error.status >= 500;
      waitingForSource = !transient;
      if (transient && retries < 2) {
        retryTimer = setTimeout(() => { retryTimer = null; void read(); }, 1000 * ++retries);
      }
      emit(null);
    } finally {
      if (request === current) request = null;
    }
  }
  function reset() {
    client.reset();
    clearTimeout(retryTimer);
    retryTimer = null;
    retries = 0;
    waitingForSource = false;
    request?.abort();
    request = null;
    loaded = false;
  }
  const update = ({ detail }) => {
    client.receive(detail);
    if (!loaded) void read();
  };
  window.addEventListener('app:interaction-update', update);
  const stopConnect = eventBus.on('ws:connected', () => {
    reset();
    emit(null);
    void read();
  });
  void read();
  return () => {
    stopped = true;
    window.removeEventListener('app:interaction-update', update);
    stopConnect();
    reset();
  };
}
