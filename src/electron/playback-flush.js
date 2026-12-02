'use strict';

let pendingFlush = null;
let lastQueryId = 0;

function requestPlaybackFlush(mainWindow, timeoutMs = 2000, { sessionQuery = false } = {}) {
  if (pendingFlush) {
    if (sessionQuery || pendingFlush.queryId === undefined) return pendingFlush.promise;
    // A real close must include edits made since a cancellable session query.
    pendingFlush.finish('superseded');
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    return Promise.resolve({ status: 'skipped' });
  }

  const { promise, resolve } = Promise.withResolvers();
  let timer = null;
  const finish = (status, message) => {
    if (!pendingFlush || pendingFlush.finish !== finish) return;
    if (timer) clearTimeout(timer);
    pendingFlush = null;
    resolve(message ? { status, message } : { status });
  };
  const queryId = sessionQuery ? ++lastQueryId : undefined;
  pendingFlush = { finish, promise, queryId };
  timer = setTimeout(() => finish('timeout'), timeoutMs);
  try {
    if (sessionQuery) mainWindow.webContents.send('app:prepare-shutdown', queryId);
    else mainWindow.webContents.send('app:prepare-shutdown');
  } catch (error) {
    finish('error', error.message || String(error));
  }
  return promise;
}

function acknowledgePlaybackFlush(queryId) {
  if (!pendingFlush || pendingFlush.queryId !== queryId) return false;
  pendingFlush.finish('ack');
  return true;
}

module.exports = { acknowledgePlaybackFlush, requestPlaybackFlush };
