'use strict';

function createDownloadIdleTimeout(signal, timeoutMs) {
  const idle = new AbortController();
  const expire = () => idle.abort(new DOMException('Download stalled', 'TimeoutError'));
  let timer = setTimeout(expire, timeoutMs).unref();
  let received = 0;
  return {
    signal: AbortSignal.any([signal, idle.signal]),
    progress(size) {
      if (size > received) {
        received = size;
        clearTimeout(timer);
        timer = setTimeout(expire, timeoutMs).unref();
      }
    },
    close() { clearTimeout(timer); },
  };
}

module.exports = { createDownloadIdleTimeout };
