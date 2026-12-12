'use strict';

const crypto = require('node:crypto');
const { MAX_SCENE_BYTES, normalizeSceneId } = require('../scenes/scene-contract');
const { SCENE_TYPES, SHARED_SCENE_TYPES } = require('../shared/scene-component-types');
const { normalizeStyleParameters } = require('../shared/component-style-parameters');
const { normalizeClockPreviewParameters } = require('../../public/js/shared/clock-settings.js');
const { DANMAKU_STYLE_OPTIONS } = require('../shared/danmaku-style-options');

const PREVIEW_SESSION_TYPES = Object.freeze([...SHARED_SCENE_TYPES, 'canvas']);
const SESSION_TTL_MS = 2 * 60 * 1000;
const MAX_WAIT_MS = 20000;
const MAX_PREVIEW_CONFIG_BYTES = MAX_SCENE_BYTES + 1024;
const MAX_PREVIEW_STATE_BYTES = 2 * MAX_PREVIEW_CONFIG_BYTES + 4096;
const MAX_PREVIEW_REQUEST_BYTES = MAX_PREVIEW_STATE_BYTES + 256 * 1024 + 4096;
const copy = (value) => JSON.parse(JSON.stringify(value));
const record = (value) => value && typeof value === 'object' && !Array.isArray(value);

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode, code: 'COMPONENT_PREVIEW_ERROR' });
}

function checkSize(value, limit) {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json, 'utf8') > limit) fail(413, '预览数据过大。');
  return json;
}

function checkConfig(value, component) {
  const json = checkSize(value, MAX_PREVIEW_CONFIG_BYTES);
  if (component === 'canvas' && value.document !== undefined && Buffer.byteLength(json) > MAX_SCENE_BYTES) {
    checkSize(value.document, MAX_SCENE_BYTES);
  }
  return json;
}

// This relay owns no configuration or persistence. Only the originating desktop
// controller can acknowledge edits and publish the result of its existing save.
function createComponentPreviewSessions({ now = Date.now, getOwner = () => null } = {}) {
  const sessions = new Map();
  const anonymousScope = crypto.randomUUID();
  const owner = () => JSON.stringify(getOwner());

  const isAttached = session => Boolean(session.attachmentId && !session.detached && now() - session.browserTouched < 30000);
  const attachmentChanged = (session, known) => session.component === 'canvas' && typeof known === 'boolean' && known !== isAttached(session);
  const desktopState = session => ({ commands: session.commands, closed: session.closed === true,
    ...(session.component === 'canvas' ? { attached: isAttached(session) } : {}) });

  function wake(session, side) {
    session?.waiters?.get(side)?.();
  }

  function checkWait(waitMs) {
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) fail(400, '预览等待时间无效。');
  }

  function waitFor(targets, side, waitMs, signal, read) {
    signal?.throwIfAborted();
    for (const session of targets) {
      session.waiters ||= new Map();
      wake(session, side);
    }
    return new Promise((resolve, reject) => {
      let finished = false;
      const finish = (error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        for (const session of targets) if (session.waiters.get(side) === notify) session.waiters.delete(side);
        try { if (error) reject(error); else resolve(read()); }
        catch (failure) { reject(failure); }
      };
      const notify = () => finish();
      const abort = () => finish(signal.reason);
      const timer = setTimeout(notify, waitMs);
      for (const session of targets) session.waiters.set(side, notify);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  function batch({ entries, waitMs = 0 }, side, { signal } = {}) {
    checkWait(waitMs);
    const action = side === 'browser' ? 'read' : 'exchange';
    const keys = side === 'browser'
      ? ['action', 'id', 'token', 'attachmentId', 'focusId', 'stateRevision', 'displayRevision', 'ack']
      : ['action', 'id', 'ack', 'incremental', 'knownAttached'];
    if (!Array.isArray(entries) || !entries.length || entries.length > PREVIEW_SESSION_TYPES.length
      || entries.some(entry => !record(entry) || entry.action !== action || Object.keys(entry).some(key => !keys.includes(key)))
      || new Set(entries.map(entry => entry.id)).size !== entries.length) fail(400, '预览批量等待参数无效。');
    entries = entries.map(entry => ({ ...entry }));
    const validate = (checkReceipts = true) => entries.map(entry => {
      if (side === 'browser') {
        const session = authenticate(entry.id, entry.token);
        if (now() - session.touched > SESSION_TTL_MS) fail(503, '正在等待客户端恢复连接，未保存修改仍保留。');
        if (!session.attachmentId || entry.attachmentId !== session.attachmentId || session.detached) {
          fail(409, '编辑已在其他页面继续，请刷新此页后重试。');
        }
        return session;
      }
      const session = get(entry.id);
      if (checkReceipts && (entry.incremental !== true || !Number.isSafeInteger(entry.ack)
        || entry.ack < session.ack || entry.ack > session.sequence)) fail(400, '预览确认序号无效。');
      return session;
    });
    // Check the entire batch before any member renews its lease or ACKs a command.
    const targets = validate();
    if (side === 'desktop') for (const entry of entries) exchange(entry);
    const read = () => {
      // A pending response must recheck every member's current authority and attachment.
      const current = validate(false);
      return { updates: entries.map((entry, index) => ({ id: entry.id,
        ...(side === 'browser' ? browser(entry, entry.token)
          : copy(desktopState(current[index]))) })), waitMs };
    };
    const initial = read();
    const idle = initial.updates.every((update, index) => side === 'browser'
      ? !Object.hasOwn(update, 'state') && !Object.hasOwn(update, 'display') && update.ack === entries[index].ack && !update.focus
      : !update.commands.length && !update.closed && !attachmentChanged(targets[index], entries[index].knownAttached));
    return waitMs && idle ? waitFor(targets, side, waitMs, signal, read) : initial;
  }

  function remove(id) {
    const session = sessions.get(id);
    const removed = sessions.delete(id);
    session?.focusRequest?.finish(false);
    wake(session, 'desktop');
    wake(session, 'browser');
    return removed;
  }

  function prune() {
    const currentOwner = owner();
    for (const [id, session] of sessions) {
      if (session.owner !== currentOwner) remove(id);
    }
  }

  function get(id) {
    prune();
    const session = sessions.get(id);
    if (!session) fail(410, '预览连接已结束，请从客户端重新打开预览。');
    return session;
  }

  function authenticate(id, token) {
    const session = get(id);
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)
      || !crypto.timingSafeEqual(session.tokenHash, crypto.createHash('sha256').update(token).digest())) {
      fail(403, '此预览链接无效。');
    }
    if (session.closed) fail(410, '预览连接已结束，请从客户端重新打开预览。');
    return session;
  }

  function checkSelectedItem(entries, selectedId, selectedItemId) {
    if (selectedItemId === undefined) return;
    const canvas = entries.find(({ component }) => component === 'canvas');
    if (typeof selectedItemId !== 'string' || !canvas || !get(canvas.id).state.draft.document?.items
      ?.some((item) => item.id === selectedItemId && item.type === selectedId)) fail(400, '预览组件实例无效。');
  }

  function link({ links, selectedId = null, selectedSize = null, selectedItemId }) {
    if (!Array.isArray(links) || !links.length || links.length > PREVIEW_SESSION_TYPES.length
      || links.some((entry) => !record(entry)) || new Set(links.map(({ id }) => id)).size !== links.length) {
      fail(400, '预览链接无效。');
    }
    const entries = links.map(({ id, token }) => {
      const session = authenticate(id, token);
      return { component: session.component, id, token };
    });
    if (selectedId !== null && (!SCENE_TYPES.includes(selectedId)
      || !entries.some(({ component }) => component === (SHARED_SCENE_TYPES.includes(selectedId) ? selectedId : 'canvas')))) fail(400, '预览组件无效。');
    if (selectedSize !== null && (!selectedId || !record(selectedSize)
      || !['width', 'height'].every((axis) => Number.isFinite(selectedSize[axis])
        && selectedSize[axis] >= 32 && selectedSize[axis] <= 7680))) fail(400, '组件尺寸无效。');
    checkSelectedItem(entries, selectedId, selectedItemId);
    const anchor = get(entries.find(({ component }) => component === 'canvas')?.id || entries[0].id);
    anchor.links ||= new Map();
    const sceneId = anchor.component === 'canvas' ? anchor.state.saved.document?.id : null;
    const selectionKey = anchor.component === 'canvas' ? 'canvas' : JSON.stringify([selectedId, selectedItemId, sceneId]);
    const previous = anchor.links.get(selectionKey);
    const key = previous && JSON.stringify(previous.entries) === JSON.stringify(entries)
      ? previous.key : crypto.randomBytes(16).toString('base64url');
    anchor.links.set(selectionKey, { key, hash: crypto.createHash('sha256').update(key).digest(), entries, selectedId, sceneId,
      ...(selectedItemId === undefined ? {} : { selectedItemId }),
      selectedSize: selectedSize === null ? null : { width: selectedSize.width, height: selectedSize.height } });
    return { key };
  }

  function resolveLink(key) {
    if (typeof key !== 'string' || !/^(?:[A-Za-z0-9_-]{22}|[A-Za-z0-9_-]{43})$/.test(key)) fail(403, '此预览链接无效。');
    prune();
    const hash = crypto.createHash('sha256').update(key).digest();
    const linked = [...sessions.values()].flatMap((session) => session.links ? [...session.links.values()] : [])
      .find((entry) => crypto.timingSafeEqual(entry.hash, hash));
    if (!linked) fail(410, '预览连接已结束，请从客户端重新打开预览。');
    for (const { id, token } of linked.entries) authenticate(id, token);
    const canvas = linked.entries.find(({ component }) => component === 'canvas');
    const sameScene = !linked.sceneId || get(canvas.id).state.saved.document?.id === linked.sceneId;
    const selectedItemExists = linked.selectedItemId === undefined || canvas && get(canvas.id).state.draft.document?.items
      ?.some(item => item.id === linked.selectedItemId && item.type === linked.selectedId);
    const retainSelection = sameScene && selectedItemExists;
    return copy({ links: linked.entries.map(entry => ({ ...entry, draftKey: get(entry.id).draftKey })),
      selectedId: retainSelection ? linked.selectedId : null, selectedSize: retainSelection ? linked.selectedSize : null,
      ...(!retainSelection || linked.selectedItemId === undefined ? {} : { selectedItemId: linked.selectedItemId }) });
  }

  function focus({ key }) {
    const { links, ...selection } = resolveLink(key);
    const session = get(links.find(({ component }) => component === 'canvas')?.id || links[0].id);
    session.focusRequest?.finish(false);
    if (!session.attachmentId || session.detached) return Promise.resolve({ focused: false });
    return new Promise(resolve => {
      const request = { selection: { id: crypto.randomUUID(), ...selection }, attachmentId: session.attachmentId,
        finish(focused) {
          clearTimeout(timer);
          if (session.focusRequest === request) session.focusRequest = null;
          resolve({ focused });
        } };
      const timer = setTimeout(() => request.finish(false), 2000);
      session.focusRequest = request;
      wake(session, 'browser');
    });
  }

  function stateOf(value, component) {
    if (!record(value) || !record(value.draft) || !record(value.saved)
      || !Number.isSafeInteger(value.generation)) fail(400, '预览状态无效。');
    const draft = checkConfig(value.draft, component);
    const saved = checkConfig(value.saved, component);
    // Each null placeholder occupies four UTF-8 bytes in the original state envelope.
    const headerBudget = MAX_PREVIEW_STATE_BYTES - Buffer.byteLength(draft) - Buffer.byteLength(saved) + 8;
    value = JSON.parse(checkSize({ ...value, draft: null, saved: null }, headerBudget));
    return { draft: JSON.parse(draft), saved: JSON.parse(saved), generation: value.generation,
      loaded: value.loaded === true, loading: value.loading === true, saving: value.saving === true,
      dirty: value.dirty === true, conflict: value.conflict === true, applied: value.applied === true,
      error: typeof value.error === 'string' ? value.error.slice(0, 500) : '',
      ...(component === 'canvas' && Array.isArray(value.presets) ? {
        presets: value.presets.map(({ id, title, dirty }) => ({ id, title, dirty: dirty === true })),
        activeSceneId: value.activeSceneId || null,
        activeSceneTitle: value.activeSceneTitle || '',
      } : {}) };
  }

  function publicState(session, { stateRevision, displayRevision } = {}) {
    return copy({ component: session.component, draftKey: session.draftKey,
      ...(stateRevision === session.stateRevision ? {} : { state: session.state }),
      ...(displayRevision === session.displayRevision ? {} : { display: session.display }),
      stateRevision: session.stateRevision, displayRevision: session.displayRevision, ack: session.ack,
      sequence: session.sequence, attachmentId: session.attachmentId || null,
      ...(session.focusRequest ? { focus: session.focusRequest.selection } : {}) });
  }

  function open({ component, state, display = null }) {
    prune();
    if (!PREVIEW_SESSION_TYPES.includes(component)) fail(400, '未知预览组件。');
    const initial = stateOf(state, component);
    const displayJson = checkSize(display, 256 * 1024);
    for (const [id, session] of sessions) if (session.component === component) remove(id);
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(32).toString('hex');
    const scope = getOwner()?.scope || anonymousScope;
    const draftKey = crypto.createHash('sha256').update(JSON.stringify([
      scope, component, component === 'canvas' ? initial.saved.document?.id : null,
    ])).digest('hex');
    sessions.set(id, { component, draftKey, state: initial, display: JSON.parse(displayJson), owner: owner(),
      stateRevision: 1, displayRevision: 1,
      tokenHash: crypto.createHash('sha256').update(token).digest(), touched: now(), ack: 0, sequence: 0, commands: [] });
    return { id, token, draftKey };
  }

  function exchange({ id, state, display, ack, knownAttached, incremental = false, waitMs = 0 }, { signal } = {}) {
    checkWait(waitMs);
    const session = get(id);
    const hasState = state !== undefined || incremental !== true;
    const hasDisplay = display !== undefined || incremental !== true;
    const next = hasState ? stateOf(state, session.component) : session.state;
    const displayJson = hasDisplay ? checkSize(display ?? null, 256 * 1024) : null;
    if (next.generation !== session.state.generation) {
      remove(id);
      fail(410, '配置来源已变化，请重新打开预览。');
    }
    if (!Number.isSafeInteger(ack) || ack < session.ack || ack > session.sequence) fail(400, '预览确认序号无效。');
    if (hasState) { session.state = next; session.stateRevision++; }
    if (hasState && session.component === 'canvas') session.draftKey = crypto.createHash('sha256').update(JSON.stringify([
      getOwner()?.scope || anonymousScope, 'canvas', next.saved.document?.id,
    ])).digest('hex');
    if (hasDisplay) { session.display = JSON.parse(displayJson); session.displayRevision++; }
    const ackChanged = session.ack !== ack;
    session.ack = ack;
    session.commands = session.commands.filter((command) => command.sequence > ack);
    session.touched = now();
    if (hasState || hasDisplay || ackChanged) wake(session, 'browser');
    const read = () => {
      const current = get(id);
      return copy({ ...desktopState(current), ...(waitMs ? { waitMs } : {}) });
    };
    return waitMs && !session.commands.length && !session.closed && !attachmentChanged(session, knownAttached)
      ? waitFor([session], 'desktop', waitMs, signal, read) : read();
  }

  function browser({ id, action, change, baseItemIds, baseDocument, commandId, attachmentId, previousAttachmentId, focusId,
    stateRevision, displayRevision, ack, waitMs = 0 }, token, { signal } = {}) {
    checkWait(waitMs);
    const session = authenticate(id, token);
    // Keep at most one session per component so the original desktop can resume
    // after suspended timers. Browser capabilities cannot revive an idle lease.
    if (action !== 'close' && now() - session.touched > SESSION_TTL_MS) {
      fail(503, '正在等待客户端恢复连接，未保存修改仍保留。');
    }
    if (action === 'attach') {
      if (typeof attachmentId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(attachmentId)) {
        fail(400, '预览页面标识无效。');
      }
      if (attachmentId === session.attachmentId && session.detached) fail(409, '编辑已在其他页面继续，请刷新此页后重试。');
      if (attachmentId !== session.attachmentId) {
        if (previousAttachmentId !== (session.attachmentId || null)) fail(409, '编辑已在其他页面继续，请刷新此页后重试。');
        session.focusRequest?.finish(false);
        session.attachmentId = attachmentId;
        session.detached = false;
        session.lastCommand = undefined;
      }
      session.touched = now();
      session.browserTouched = now();
      wake(session, 'desktop');
      wake(session, 'browser');
      return publicState(session);
    }
    if ((action !== 'read' || attachmentId !== undefined)
      && (attachmentId !== session.attachmentId || session.detached && action !== 'detach')) {
      fail(409, '编辑已在其他页面继续，请刷新此页后重试。');
    }
    if (action === 'detach') {
      if (!attachmentId) fail(400, '预览页面标识无效。');
      session.focusRequest?.finish(false);
      // Keep the last identity so an in-flight startup read can still attach safely.
      session.detached = true;
      wake(session, 'desktop');
      wake(session, 'browser');
      return {};
    }
    if (action === 'close') {
      session.focusRequest?.finish(false);
      session.closed = true;
      session.touched = now();
      wake(session, 'desktop');
      wake(session, 'browser');
      return {};
    }
    if (action === 'read') {
      const attached = isAttached(session);
      session.browserTouched = now();
      if (!attached && isAttached(session)) wake(session, 'desktop');
      if (session.focusRequest && session.focusRequest.selection.id === focusId && session.focusRequest.attachmentId === attachmentId) {
        session.focusRequest.finish(true);
      }
      session.touched = now();
      if (waitMs && stateRevision === session.stateRevision && displayRevision === session.displayRevision
        && ack === session.ack && !session.focusRequest) {
        return waitFor([session], 'browser', waitMs, signal, () => ({
          ...browser({ id, action, attachmentId, stateRevision, displayRevision }, token), waitMs,
        }));
      }
      return { ...publicState(session, { stateRevision, displayRevision }), ...(waitMs ? { waitMs } : {}) };
    }
    if (!['edit', 'save', 'discard'].includes(action)
      && !(session.component === 'canvas' && ['publish', 'source', 'preset', 'favorite', 'blindbox-mode', 'now-playing-mode'].includes(action))
      && !(session.component === 'overtime' && action === 'control')) fail(400, '不支持的预览操作。');
    if (commandId !== undefined) {
      if (!Number.isSafeInteger(commandId) || commandId < 1) fail(400, '预览操作编号无效。');
      if (commandId < session.lastCommand?.id) fail(409, '预览操作已过期，请重新打开预览。');
      if (commandId === session.lastCommand?.id) {
        session.touched = now();
        return { sequence: session.lastCommand.sequence };
      }
    }
    if (!session.state.loaded) fail(409, '配置尚未读取，请稍后重试。');
    if (session.commands.length >= 64) fail(429, '预览操作过于频繁，请稍后重试。');
    if (action === 'edit' && (!record(change) || Object.keys(change).some((key) =>
      (!Object.hasOwn(session.state.draft, key) && !(key === 'styleParameters' && ['clock', 'danmaku'].includes(session.component)))
      || ['__proto__', 'constructor', 'prototype'].includes(key)))) {
      fail(400, '预览参数无效。');
    }
    if (action === 'edit') checkConfig(change, session.component);
    if (action === 'blindbox-mode' || action === 'now-playing-mode') {
      if (!attachmentId) fail(409, '请先连接画布编辑器。');
      if (!['live', 'sample'].includes(change)) fail(400, action === 'blindbox-mode' ? '盲盒预览模式无效。' : '歌曲信息预览模式无效。');
    }
    if (action === 'favorite' && (!record(change) || Object.keys(change).some(key => !['style', 'favorite'].includes(key))
      || typeof change.style !== 'string' || !Object.hasOwn(DANMAKU_STYLE_OPTIONS, change.style) || typeof change.favorite !== 'boolean')) {
      fail(400, '收藏样式无效。');
    }
    if (action === 'control' && (!record(change)
      || (change.action === 'time'
        ? Object.keys(change).some(key => !['action', 'seconds', 'expectedRevision'].includes(key))
          || !Number.isSafeInteger(change.seconds)
          || (change.expectedRevision !== undefined && (!Number.isSafeInteger(change.expectedRevision) || change.expectedRevision < 0))
        : !['enable', 'disable', 'start', 'pause', 'reset'].includes(change.action) || Object.keys(change).length !== 1))) {
      fail(400, '加班机操作无效。');
    }
    if (baseDocument !== undefined) {
      checkSize(baseDocument, MAX_SCENE_BYTES);
      if (action !== 'edit' || session.component !== 'canvas' || !record(baseDocument) || !Array.isArray(baseDocument.items)
        || baseDocument.id !== change.document?.id) fail(400, '画布编辑基线无效。');
    }
    if (baseItemIds !== undefined) {
      checkSize(baseItemIds, MAX_SCENE_BYTES);
      if (action !== 'edit' || session.component !== 'canvas' || !record(change.document)
        || !Array.isArray(baseItemIds) || baseItemIds.some(value => typeof value !== 'string'
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))) {
        fail(400, '画布编辑基线无效。');
      }
    }
    if (action === 'edit' && Object.hasOwn(change, 'styleParameters')) {
      change = { ...change, styleParameters: session.component === 'clock'
        ? normalizeClockPreviewParameters(change.styleParameters) : normalizeStyleParameters(session.component, change.styleParameters) };
    }
    if (action === 'preset' && (!Array.isArray(session.state.presets) || !record(change)
      || (['select', 'delete'].includes(change.action) ? Object.keys(change).some(key => !['action', 'id'].includes(key))
        || !session.state.presets?.some(preset => preset.id === change.id)
        || (change.action === 'delete' && change.id !== session.state.draft.document?.id)
        : change.action === 'refresh' ? Object.keys(change).length !== 1
        : change.action === 'create' ? Object.keys(change).some(key => !['action', 'title', 'duplicate'].includes(key))
          || typeof change.title !== 'string' || !change.title.trim() || change.title.length > 80
          || typeof change.duplicate !== 'boolean' : true))) fail(400, '场景预设参数无效。');
    if (action === 'source' && change !== undefined) {
      if (!record(change) || Object.keys(change).length !== 1) fail(400, '场景图层标识无效。');
      change = { itemId: normalizeSceneId(change.itemId) };
    }
    const sequence = ++session.sequence;
    session.commands.push({ sequence, action, ...(['edit', 'preset', 'control', 'favorite', 'blindbox-mode', 'now-playing-mode'].includes(action) ? { change: copy(change) } : {}),
      ...(action === 'source' && change ? { change } : {}),
      ...(baseDocument === undefined ? {} : { baseDocument: copy(baseDocument) }),
      ...(baseItemIds === undefined ? {} : { baseItemIds: [...baseItemIds] }) });
    if (commandId !== undefined) session.lastCommand = { id: commandId, sequence };
    session.touched = now();
    wake(session, 'desktop');
    return { sequence };
  }

  function authorizeCanvasMedia({ id, attachmentId }, token) {
    const session = authenticate(id, token);
    if (session.component !== 'canvas') fail(403, '此预览无权访问画布素材。');
    if (now() - session.touched > SESSION_TTL_MS) fail(503, '正在等待客户端恢复连接，未保存修改仍保留。');
    if (!session.attachmentId || session.detached || attachmentId !== session.attachmentId) {
      fail(409, '编辑已在其他页面继续，请刷新此页后重试。');
    }
    if (!session.state.loaded) fail(409, '配置尚未读取，请稍后重试。');
  }

  function authorizeBlindboxStats(body, token) {
    authorizeCanvasMedia(body, token);
    const session = get(body.id);
    const source = session.display?.previewData?.blindbox;
    if (source?.mode !== 'live' || !Number.isSafeInteger(body.epoch) || source.epoch !== body.epoch
      || !session.state.draft.document?.items?.some(item => item.type === 'blindbox' && item.visible)) {
      fail(409, '盲盒预览来源已变化。');
    }
  }

  return { open, exchange, browser, link, resolveLink, focus, authorizeCanvasMedia, authorizeBlindboxStats,
    readBatch: (input, options) => batch(input, 'browser', options),
    exchangeBatch: (input, options) => batch(input, 'desktop', options),
    visitAssetReferences(visit) {
      prune();
      for (const session of sessions.values()) {
        if (session.state.presets?.some(preset => preset.dirty && preset.id !== session.state.draft.document?.id)) {
          fail(503, '其他场景还有未保存的草稿，请逐个保存或放弃修改后再清理。');
        }
        visit(session.state.draft); visit(session.state.saved);
        for (const command of session.commands) if (command.change) visit(command.change);
      }
    },
    revoke: remove, clear: () => { for (const id of sessions.keys()) remove(id); } };
}

module.exports = { createComponentPreviewSessions, PREVIEW_SESSION_TYPES, SESSION_TTL_MS, MAX_PREVIEW_REQUEST_BYTES };
