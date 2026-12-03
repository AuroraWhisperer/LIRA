// Visible layers share one projected library. Only its revision travels in the desktop preview relay.
export function createSongBoardCanvasData(startDisplay, readSongs) {
  const listeners = new Set();
  let stopDisplay;
  let revision;
  let request;
  let retryTimer;
  let retries;
  let data = { songs: [] };

  function publish(songs) {
    data = { songs };
    for (const listener of listeners) listener(data);
  }
  function cancel() {
    clearTimeout(retryTimer);
    request?.abort();
    request = null;
  }
  async function read() {
    const current = new AbortController();
    request = current;
    try {
      const songs = await readSongs(current.signal);
      if (!current.signal.aborted) publish(songs);
    } catch (error) {
      if (current.signal.aborted) return;
      publish([]);
      if ((!error.status || error.status >= 500) && retries < 2) {
        retryTimer = setTimeout(read, 1000 * ++retries);
      }
    }
  }
  function receive(display) {
    const next = display?.previewData?.songlist?.revision;
    if (next === revision) return;
    cancel();
    revision = next;
    retries = 0;
    if (revision === undefined) publish([]);
    else void read();
  }
  return ({ emit }) => {
    listeners.add(emit);
    emit(data);
    if (!stopDisplay) stopDisplay = startDisplay(receive);
    return () => {
      listeners.delete(emit);
      if (listeners.size) return;
      stopDisplay();
      stopDisplay = null;
      cancel();
      revision = undefined;
      data = { songs: [] };
    };
  };
}
