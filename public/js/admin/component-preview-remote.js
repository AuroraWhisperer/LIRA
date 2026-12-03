import { readApiResponse } from '../shared/json-response.js';
import { requestTextBoxMedia } from './text-box-media.js';
import { requestComponentStyles } from './component-style-api.js';
import { requestOpeningSettings } from './opening-settings-api.js';
import { applyRoomGuardState } from '../shared/bilibili-guard-icons.js';
import { clockPreviewPatch, hasNativeClockProfiles, mergeClockPreviewPatch } from '../shared/clock-settings.js';
import { EMPTY_PROGRESS_PREVIEW } from './scene-extra-preview-data.js';

export function createRemotePreviewController(initial, send, component = hasNativeClockProfiles(initial.draft) ? 'clock' : '') {
  let state = initial;
  let stateKey = JSON.stringify(initial);
  let pending = [];
  let acknowledged = 0;
  let chain = Promise.resolve();
  let stopped = false;
  let connectionError = '';
  const listeners = new Set();

  function getState() {
    const current = structuredClone(state);
    if (connectionError) current.error = connectionError;
    for (const command of pending) {
      if (command.action === 'edit') {
        const change = structuredClone(command.change);
        Object.assign(current.draft, component === 'clock' ? mergeClockPreviewPatch(current.draft, change) : change);
        current.dirty = true;
      }
      if (command.action === 'discard') { current.draft = structuredClone(current.saved); current.dirty = false; }
      if (command.action === 'save') current.saving = true;
    }
    return current;
  }
  function notify() { for (const listener of listeners) listener(getState()); }
  function enqueue(action, change) {
    if (stopped || !state.loaded) return;
    const draft = getState().draft;
    if (component === 'clock' && action === 'edit') change = clockPreviewPatch(draft, change);
    const command = { action, ...(change ? { change: structuredClone(change) } : {}) };
    const document = draft.document;
    if (action === 'edit' && change?.document?.id === document?.id && Array.isArray(document?.items)) {
      command.baseDocument = document;
    }
    pending.push(command);
    notify();
    chain = chain.then(async () => {
      if (stopped) return;
      const result = await send(command);
      command.sequence = result.sequence;
      if (command.sequence <= acknowledged) { pending = pending.filter(entry => entry !== command); notify(); }
    }).catch((error) => disconnect(error.message));
    return chain;
  }
  function disconnect(message) {
    if (stopped) return;
    stopped = true;
    state = { ...getState(), loaded: false, saving: false, loading: false,
      error: message || '预览连接已结束，请从客户端重新打开。' };
    pending = [];
    connectionError = '';
    notify();
  }
  async function flush() {
    await chain;
    await new Promise((resolve, reject) => {
      const check = () => {
        if (stopped || !state.loaded) { listeners.delete(check); reject(new Error(state.error || '预览连接已结束。')); }
        else if (!pending.length) { listeners.delete(check); resolve(); }
      };
      listeners.add(check);
      check();
    });
  }
  return {
    getState,
    flush,
    edit: (change) => enqueue('edit', change),
    save: () => enqueue('save'),
    discard: () => enqueue('discard'),
    subscribe(listener) { listeners.add(listener); listener(getState()); return () => listeners.delete(listener); },
    setConnectionError(message) {
      if (stopped || connectionError === message) return;
      connectionError = message;
      notify();
    },
    receive(update) {
      if (stopped) return;
      const nextKey = update.state === undefined ? stateKey : JSON.stringify(update.state);
      const pendingCount = pending.length;
      if (update.state !== undefined) state = update.state;
      acknowledged = Math.max(acknowledged, update.ack);
      pending = pending.filter((command) => command.sequence === undefined || command.sequence > update.ack);
      if (nextKey === stateKey && pending.length === pendingCount) return;
      stateKey = nextKey;
      notify();
    },
    disconnect,
  };
}

export function createBrowserPreviewConnection({ id, token, component, pollBatch }) {
  let closed = false;
  let timer = 0;
  let polling = false;
  let pendingSequence = 0;
  let controller;
  let display;
  let stateRevision;
  let displayRevision;
  let ack = 0;
  let draftKey;
  let attachmentId;
  let focusId;
  let focusListener;
  let operation = Promise.resolve();
  let rejectOperation;
  let commandId = 0;
  let commands = Promise.resolve();
  const requests = new AbortController();
  const displayListeners = new Set();

  async function requestOnce(command, keepalive = false, signal) {
    if (!keepalive && command.action === 'read' && command.waitMs > 0 && pollBatch) {
      return pollBatch.request({ attachmentId, ...command, id, token }, { signal: requests.signal });
    }
    const response = await fetch('/api/component-preview', { method: 'POST', credentials: 'omit', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ attachmentId, ...command, id }), keepalive,
      signal: keepalive ? AbortSignal.timeout(5000)
        : AbortSignal.any([requests.signal, ...(signal ? [signal] : []), AbortSignal.timeout((command.waitMs || 0) + 5000)]) });
    try {
      return (await readApiResponse(response, '预览连接失败，请从客户端重新打开。')).data;
    } catch (error) {
      if (response.ok && error.code === 'INVALID_RESPONSE' && error.payload === undefined) delete error.status;
      else if (response.ok && error.payload) error.status = 400;
      throw error;
    }
  }

  function stop(error) {
    if (closed) return;
    closed = true;
    window.clearTimeout(timer);
    controller?.disconnect(error.message);
    requests.abort(error);
    rejectOperation?.(error);
    focusListener = null;
    if (component === 'canvas' && Object.keys(EMPTY_PROGRESS_PREVIEW).some(type => display?.previewData?.[type] != null)) {
      display = { ...display, previewData: { ...display.previewData, ...EMPTY_PROGRESS_PREVIEW } };
      for (const listener of displayListeners) listener(display);
    }
    displayListeners.clear();
  }

  function wait(delay) {
    if (requests.signal.aborted) return Promise.reject(requests.signal.reason);
    return new Promise((resolve, reject) => {
      const cancel = () => { window.clearTimeout(retryTimer); reject(requests.signal.reason); };
      const retryTimer = window.setTimeout(() => {
        requests.signal.removeEventListener('abort', cancel);
        resolve();
      }, delay);
      requests.signal.addEventListener('abort', cancel, { once: true });
    });
  }

  async function request(command) {
    let delay = 1000;
    while (!closed) {
      try {
        const result = await requestOnce(command);
        if (closed) throw requests.signal.reason;
        controller?.setConnectionError('');
        return result;
      } catch (error) {
        if (closed) throw error;
        if (error.status && error.status !== 408 && error.status !== 429 && error.status < 500) {
          stop(error);
          throw error;
        }
        controller?.setConnectionError('连接暂时中断，正在自动重连；未保存修改仍保留在当前场景。');
        if (component === 'canvas' && (display?.previewData?.blindbox != null || display?.previewData?.['now-playing'] != null)) {
          display = { ...display, previewData: { ...display.previewData, blindbox: null, 'now-playing': null } };
          displayRevision = undefined;
          for (const listener of displayListeners) listener(display);
        }
        if (command.action === 'read' && displayRevision === undefined) delete command.displayRevision;
        await wait(delay);
        delay = Math.min(delay * 2, 5000);
      }
    }
    throw requests.signal.reason;
  }

  function send(command) {
    // One unconfirmed mutation at a time lets the relay retain a bounded replay receipt.
    const next = commands.then(() => request({ ...command, commandId: ++commandId })).then(result => {
      pendingSequence = Math.max(pendingSequence, result.sequence);
      window.clearTimeout(timer);
      void poll();
      return result;
    });
    commands = next.catch(() => {});
    return next;
  }

  async function poll() {
    if (closed || polling) return;
    polling = true;
    try {
      const update = await request({ action: 'read', stateRevision, displayRevision, ack, waitMs: 20000 });
      if (closed) return;
      draftKey = update.draftKey;
      controller.receive(update);
      stateRevision = update.stateRevision;
      if (displayRevision !== undefined || Object.hasOwn(update, 'display')) displayRevision = update.displayRevision;
      ack = update.ack;
      if (Object.hasOwn(update, 'display')) {
        display = update.display;
        applyRoomGuardState(display?.roomGuard);
        for (const listener of displayListeners) listener(display);
      }
      if (update.focus && update.focus.id !== focusId && focusListener) {
        focusListener(update.focus);
        focusId = update.focus.id;
        // Confirm immediately; background tabs may throttle the next polling timer.
        await request({ action: 'read', focusId });
      }
      timer = window.setTimeout(poll, update.waitMs ? 0 : update.ack < pendingSequence || rejectOperation ? 40 : 250);
    } catch (error) {
      if (!closed) {
        stop(error);
      }
    } finally {
      polling = false;
    }
  }

  async function run(action, change) {
    if (!(component === 'canvas' && ['publish', 'source', 'preset', 'favorite'].includes(action))
      && !(component === 'overtime' && action === 'control')) throw new Error('不支持的场景操作。');
    if (action !== 'favorite') await controller.flush();
    const { sequence } = await send({ action, ...(change ? { change } : {}) });
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        displayListeners.delete(receive);
        rejectOperation = null;
        if (error) reject(error); else resolve(result);
      };
      const receive = (data) => {
        if (action === 'control') data = data?.operation;
        if (data?.sequence !== sequence || data.busy) return;
        finish(data.error ? new Error(data.error) : null, data.result);
      };
      rejectOperation = (error) => finish(error);
      if (closed || !controller.getState().loaded) { finish(new Error('预览连接已结束。')); return; }
      displayListeners.add(receive);
      receive(display);
    });
  }

  return {
    component,
    readSongLibrary: signal => requestOnce({ action: 'songlist' }, false, signal),
    readBlindboxStats: (heartOnly, signal, epoch) => requestOnce({ action: 'blindbox-stats', heartOnly, epoch }, false, signal),
    setBlindboxMode: mode => send({ action: 'blindbox-mode', change: mode }),
    setNowPlayingMode: mode => send({ action: 'now-playing-mode', change: mode }),
    async requestAppearance(body, signal) {
      if (closed || component !== 'canvas') throw new Error('预览连接已结束，请从客户端重新打开。');
      const url = new URL('/api/component-preview/appearance', location.origin);
      url.searchParams.set('id', id); url.searchParams.set('attachmentId', attachmentId);
      const response = await fetch(url, { method: 'POST', credentials: 'omit', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body), signal: AbortSignal.any([requests.signal, ...(signal ? [signal] : []), AbortSignal.timeout(10000)]) });
      const payload = await readApiResponse(response, '共享参数暂时不可用，请重试。');
      return payload.data;
    },
    requestOpeningSettings(kind, options) {
      if (closed || component !== 'canvas') return Promise.reject(new Error('预览连接已结束，请从客户端重新打开。'));
      return requestOpeningSettings(kind, options, { id, token, attachmentId });
    },
    requestTextBoxMedia(kind, options) {
      if (closed || component !== 'canvas') return Promise.reject(new Error('预览连接已结束，请从客户端重新打开。'));
      return requestTextBoxMedia(kind, options, { id, token, attachmentId });
    },
    async requestComponentStyles(action, options) {
      if (closed || component !== 'canvas') return Promise.reject(new Error('预览连接已结束，请从客户端重新打开。'));
      if (['inventory', 'cleanup', 'backup'].includes(action)) await controller.flush();
      const result = await requestComponentStyles(action, options, { id, token, attachmentId });
      if (action === 'restore-backup') {
        const next = operation.then(() => run('preset', { action: 'refresh' }));
        operation = next.catch(() => null);
        try { await next; } catch (error) { result.refreshError = error.message; }
      }
      return result;
    },
    get draftKey() { return draftKey; },
    get controller() { return controller; },
    onFocus(listener) { focusListener = listener; },
    execute(action, change) {
      const next = operation.then(() => run(action, change));
      operation = next.catch(() => {});
      return next;
    },
    async start() {
      let initial = await request({ action: 'read' });
      if (closed) return;
      if (initial.component !== component) throw new Error('预览链接不匹配，请重新打开。');
      initial = await request({ action: 'attach', attachmentId: crypto.randomUUID(),
        previousAttachmentId: initial.attachmentId });
      attachmentId = initial.attachmentId;
      // Finish accepted commands before restoring the refreshed page's local draft.
      while (initial.ack < initial.sequence || initial.state.saving || initial.display?.busy) {
        await wait(200);
        initial = await request({ action: 'read' });
      }
      draftKey = initial.draftKey;
      controller = createRemotePreviewController(initial.state, send, component);
      stateRevision = initial.stateRevision;
      displayRevision = initial.displayRevision;
      ack = initial.ack;
      display = initial.display;
      applyRoomGuardState(display?.roomGuard);
      timer = window.setTimeout(poll, 250);
    },
    startActualData(emit) {
      emit(display);
      displayListeners.add(emit);
      return () => displayListeners.delete(emit);
    },
    detach() {
      if (closed) return;
      stop(new Error('预览页面已离开。'));
      if (attachmentId) void requestOnce({ action: 'detach' }, true).catch(() => {});
    },
    close() {
      if (closed) return;
      stop(new Error('预览连接已结束。'));
      void requestOnce({ action: 'close' }, true).catch(() => {});
    },
  };
}
