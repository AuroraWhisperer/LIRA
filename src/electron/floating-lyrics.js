'use strict';

const { isMainWindowIpcSource } = require('./ipc/main-window-ipc');
const { PAGE, PAGE_URL, createFloatingLyricsSession, createFloatingLyricsWindow } = require('./floating-lyrics-window');

const CONTROL = 'floating-lyrics:control';
const PUBLISH = 'floating-lyrics:publish';
const STATUS = 'floating-lyrics:status';
const SCALE_CHANGED = 'floating-lyrics:scale-changed';
const UPDATE = 'floating-lyrics:update';
const KINDS = new Set(['appearance', 'state', 'timeline']);
const CLOSED = Object.freeze({ open: false, locked: false });

function registerFloatingLyrics({ ipcMain, BrowserWindow, screen, session, getMainWindow, getDesktopBaseUrl,
  getAuthorizedIdentity, onAuthorizationChanged }) {
  const admin = { getMainWindow, getDesktopBaseUrl, allowedPaths: new Set(['/admin']) };
  let active = null;
  let viewSession = null;
  let disposed = false;

  function isAdmin(source) {
    return isMainWindowIpcSource(source, admin) && !source.senderFrame.detached
      && source.senderFrame.origin === new URL(getDesktopBaseUrl()).origin;
  }

  function owns(entry, identity = getAuthorizedIdentity()) {
    return identity && entry.identity.origin === identity.origin && entry.identity.streamerId === identity.streamerId
      && entry.identity.generation === identity.generation && isAdmin(entry.source);
  }

  function status() {
    return active?.ready ? { open: true, locked: active.locked } : CLOSED;
  }

  function announce(entry) {
    const value = status();
    entry.view.webContents.mainFrame.send(UPDATE, { kind: 'status', value });
    entry.source.senderFrame.send(STATUS, value);
  }

  function close(entry, notify) {
    if (!entry || active !== entry) return;
    active = null;
    entry.unbind();
    if (!entry.view.isDestroyed()) entry.view.destroy();
    if (notify && entry.ready && owns(entry)) entry.source.senderFrame.send(STATUS, CLOSED);
  }

  function checkOwner() {
    if (active && !owns(active)) close(active, false);
  }

  async function open(event, identity) {
    if (active) {
      const entry = active;
      await entry.loaded;
      return active === entry ? status() : CLOSED;
    }
    const owner = getMainWindow();
    const source = { sender: event.sender, senderFrame: event.senderFrame };
    viewSession ??= createFloatingLyricsSession(session, getDesktopBaseUrl());
    const { view, fit, setLocked } = createFloatingLyricsWindow({ BrowserWindow, screen, ...viewSession, owner,
      onScaleChanged(percent) {
        if (active === entry && entry.ready && owns(entry)) source.senderFrame.send(SCALE_CHANGED, percent);
      },
    });
    const entry = { view, fit, setLocked, source, identity, ready: false, locked: false };
    active = entry;
    const ownerGone = () => close(entry, false);
    const viewGone = () => close(entry, true);
    const navigate = ({ isMainFrame, isSameDocument, url }) => {
      if (isMainFrame && (!isSameDocument || new URL(url).pathname !== '/admin')) ownerGone();
    };
    owner.once('close', ownerGone);
    owner.once('closed', ownerGone);
    source.sender.once('render-process-gone', ownerGone);
    source.sender.on('did-start-navigation', navigate);
    // A queued open can arrive from the old document after navigation has started.
    source.sender.once('did-navigate', ownerGone);
    source.sender.on('did-navigate-in-page', checkOwner);
    entry.unbind = () => {
      owner.removeListener('close', ownerGone);
      owner.removeListener('closed', ownerGone);
      source.sender.removeListener('render-process-gone', ownerGone);
      source.sender.removeListener('did-start-navigation', navigate);
      source.sender.removeListener('did-navigate', ownerGone);
      source.sender.removeListener('did-navigate-in-page', checkOwner);
    };
    view.once('closed', viewGone);
    view.webContents.once('render-process-gone', viewGone);
    view.webContents.on('did-start-navigation', ({ isMainFrame, url }) => {
      if (isMainFrame && (entry.ready || url !== PAGE_URL)) viewGone();
    });
    entry.loaded = view.loadFile(PAGE).then(() => {
      if (active !== entry) return;
      if (!owns(entry) || view.webContents.mainFrame.url !== PAGE_URL) return ownerGone();
      entry.ready = true;
      view.showInactive();
      announce(entry);
    }).catch(() => {
      if (active !== entry) return;
      close(entry, false);
      throw new Error('FLOATING_LYRICS_LOAD_FAILED');
    });
    await entry.loaded;
    return active === entry ? status() : CLOSED;
  }

  function setLocked(locked) {
    if (active?.ready && active.locked !== locked) {
      active.setLocked(locked);
      active.locked = locked;
      announce(active);
    }
    return status();
  }

  ipcMain.handle(CONTROL, (event, action, ...args) => {
    if (!isAdmin(event)) throw new Error('IPC_SOURCE_INVALID');
    const identity = getAuthorizedIdentity();
    if (active && !owns(active, identity)) close(active, false);
    if (!identity) throw new Error('LICENSE_NOT_AUTHORIZED');
    if (action === 'set-locked' && args.length === 1 && typeof args[0] === 'boolean') return setLocked(args[0]);
    if (!args.length) {
      if (action === 'open') return open(event, identity);
      if (action === 'get-status') return status();
      if (action === 'close') {
        close(active, true);
        return CLOSED;
      }
    }
    throw new Error('IPC_ARGUMENTS_INVALID');
  });

  function publish(event, kind, value, ...extra) {
    if (!active?.ready || event.sender !== active.source.sender || event.senderFrame !== active.source.senderFrame
      || extra.length || !KINDS.has(kind)) return;
    checkOwner();
    if (!active) return;
    if (kind === 'appearance') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      active.fit(value);
    }
    active.view.webContents.mainFrame.send(UPDATE, { kind, value });
  }

  ipcMain.on(PUBLISH, publish);
  const unsubscribe = onAuthorizationChanged(checkOwner);
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    close(active, false);
    ipcMain.removeHandler(CONTROL);
    ipcMain.removeListener(PUBLISH, publish);
    if (viewSession) {
      viewSession.partition.webRequest.onBeforeRequest(null);
      viewSession.partition.setPermissionCheckHandler(null);
      viewSession.partition.setPermissionRequestHandler(null);
    }
  };
}

module.exports = { registerFloatingLyrics };
