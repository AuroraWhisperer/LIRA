'use strict';

const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { isAllowedLocalUrl } = require('./external-url-policy');
const { fonts } = require('../fonts/catalog.json');

const PUBLIC = path.resolve(__dirname, '../../public');
const PAGE = path.join(PUBLIC, 'pages/desktop/floating-lyrics.html');
const PAGE_URL = pathToFileURL(PAGE).href;
const FONT_STYLESHEET = '/css/shared/display-fonts.css';
const FONT_PATHS = new Set(fonts.flatMap(font => [
  `/font-library/${font.id}`, ...font.bundled.map(file => `/fonts/${file.path}`),
]));

function allowResource({ url, method, resourceType }, fontOrigin) {
  if (method !== 'GET') return false;
  if (resourceType === 'mainFrame') return url === PAGE_URL;
  try {
    const target = new URL(url);
    if (fontOrigin && target.origin === fontOrigin && !target.username && !target.password) {
      if (resourceType === 'stylesheet') return target.href === fontOrigin + FONT_STYLESHEET;
      return resourceType === 'font' && FONT_PATHS.has(target.pathname)
        && (!target.search || /^\?v=[a-f0-9]{64}$/.test(target.search));
    }
    if (target.protocol !== 'file:' || target.host) return false;
    const name = path.relative(PUBLIC, fileURLToPath(target)).split(path.sep).join('/');
    return (resourceType === 'script' && name.startsWith('js/') && name.endsWith('.js'))
      || (resourceType === 'stylesheet' && name.startsWith('css/') && name.endsWith('.css'))
      || (resourceType === 'font' && name.startsWith('fonts/') && /\.(woff2?|otf|ttf)$/i.test(name));
  } catch {
    return false;
  }
}

function createFloatingLyricsSession(session, baseUrl) {
  const fontOrigin = isAllowedLocalUrl(baseUrl) ? new URL(baseUrl).origin : '';
  const partition = session.fromPartition('lira-floating-lyrics');
  partition.setPermissionCheckHandler(() => false);
  partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  partition.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !allowResource(details, fontOrigin) }));
  return { partition, fontStylesheet: fontOrigin && fontOrigin + FONT_STYLESHEET };
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function lyricThickness({ fontSize, layout, showTranslation, showRoma }) {
  const size = Number.isFinite(fontSize) ? clamp(fontSize, 24, 72) : 34;
  const row = Math.ceil(size * 1.2) + 4;
  const auxiliaryLines = Number(showTranslation !== false) + Number(showRoma === true);
  const auxiliary = auxiliaryLines * (Math.ceil(size * 0.48) + 2);
  return 10 + (layout === 'single' ? 1 : 2) * (row + auxiliary);
}

function fitBounds(bounds, area, scalePercent = 100) {
  const scale = Math.min(scalePercent / 100, area.width / bounds.width, area.height / bounds.height);
  const width = Math.round(bounds.width * scale);
  const height = Math.round(bounds.height * scale);
  return {
    width, height,
    x: clamp(bounds.x, area.x, area.x + area.width - width),
    y: clamp(bounds.y, area.y, area.y + area.height - height),
  };
}

// The four corner targets match .edit-grip in floating-lyrics.css, in window DIPs.
function gripDirection(position, length) {
  const reach = Math.min(20, length / 2);
  if (position < reach) return -1;
  if (position >= length - reach) return 1;
  return 0;
}

function createFloatingLyricsWindow({ BrowserWindow, screen, partition, fontStylesheet, owner, onScaleChanged }) {
  const area = screen.getDisplayMatching(owner.getBounds()).workArea;
  let horizontalWidth = 680;
  let verticalHeight = 440;
  let scalePercent = 100;
  let coverTaskbar = false;
  let alwaysOnTop = true;
  let topLevel = 'floating';
  let gesture = null;
  let locked = false;
  let size = { width: horizontalWidth, height: lyricThickness({}) };
  const view = new BrowserWindow({
    ...fitBounds({ ...size, x: area.x + (area.width - size.width) / 2, y: area.y + area.height - size.height - 32 }, area),
    title: '桌面歌词', show: false, frame: false, transparent: true, backgroundColor: '#00000000',
    hasShadow: false, movable: true, focusable: false, closable: false,
    resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, 'floating-lyrics-preload.js'), session: partition,
      additionalArguments: fontStylesheet ? [`--lira-lyric-fonts=${fontStylesheet}`] : [],
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
      backgroundThrottling: false,
    },
  });
  const contents = view.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const blockNavigation = event => event.preventDefault();
  contents.on('will-frame-navigate', blockNavigation);
  contents.on('will-redirect', blockNavigation);
  view.on('system-context-menu', event => event.preventDefault());

  function applyBounds(next) {
    const bounds = view.getBounds();
    if (bounds.x === next.x && bounds.y === next.y && bounds.width === next.width && bounds.height === next.height) return;
    view.setBounds(next);
    // Windows rounds the physical edges outward at fractional display scales.
    const actual = view.getBounds();
    if (actual.width > next.width || actual.height > next.height) {
      view.setBounds({ ...next, width: next.width - Math.max(0, actual.width - next.width),
        height: next.height - Math.max(0, actual.height - next.height) });
    }
  }

  function fit(appearance) {
    if (appearance) {
      gesture = null;
      if (Number.isFinite(appearance.width)) horizontalWidth = clamp(appearance.width, 480, 1600);
      if (Number.isFinite(appearance.height)) verticalHeight = clamp(appearance.height, 320, 1600);
      if (Number.isFinite(appearance.scalePercent)) scalePercent = clamp(appearance.scalePercent, 50, 200);
      if (typeof appearance.coverTaskbar === 'boolean') coverTaskbar = appearance.coverTaskbar;
      if (typeof appearance.alwaysOnTop === 'boolean') alwaysOnTop = appearance.alwaysOnTop;
      const thickness = lyricThickness(appearance);
      size = appearance.orientation === 'vertical'
        ? { width: thickness, height: verticalHeight }
        : { width: horizontalWidth, height: thickness };
    }
    const bounds = view.getBounds();
    applyBounds(fitBounds({ ...bounds, ...size }, availableArea(bounds), scalePercent));
    const level = coverTaskbar ? 'pop-up-menu' : 'floating';
    if (alwaysOnTop !== view.isAlwaysOnTop() || topLevel !== level) {
      view.setAlwaysOnTop(alwaysOnTop, level);
      topLevel = level;
    }
  }

  function availableArea(bounds) {
    const display = screen.getDisplayMatching(bounds);
    return coverTaskbar ? display.bounds : display.workArea;
  }
  function finishGesture() {
    if (!gesture) return;
    const changed = scalePercent !== gesture.startPercent;
    gesture = null;
    fit();
    if (changed) onScaleChanged(scalePercent);
  }

  function handleMouse(_event, mouse) {
    if (locked) return;
    if (mouse.type === 'mouseDown' && mouse.button === 'left') {
      finishGesture();
      const bounds = view.getBounds();
      gesture = { bounds, area: availableArea(bounds), startPercent: scalePercent,
        x: mouse.globalX, y: mouse.globalY, lastX: mouse.globalX, lastY: mouse.globalY,
        horizontal: gripDirection(mouse.x, bounds.width),
        vertical: gripDirection(mouse.y, bounds.height) };
      return;
    }
    if (!gesture) return;
    if (mouse.type === 'mouseUp' && mouse.button === 'left') return finishGesture();
    if (mouse.type !== 'mouseMove') return;
    // Resizing a HWND also generates hover events with no button held.
    if (mouse.button !== 'left' && !mouse.modifiers?.includes('leftButtonDown')) return;
    if (gesture.lastX === mouse.globalX && gesture.lastY === mouse.globalY) return;
    gesture.lastX = mouse.globalX;
    gesture.lastY = mouse.globalY;
    const { bounds, area, horizontal, vertical } = gesture;
    const dx = mouse.globalX - gesture.x;
    const dy = mouse.globalY - gesture.y;
    if (!horizontal || !vertical) {
      // Keep the gesture's size so fractional-DPI rounding cannot accumulate while moving.
      applyBounds({ ...bounds, x: Math.round(bounds.x + dx), y: Math.round(bounds.y + dy) });
      return;
    }

    const right = bounds.x + bounds.width;
    const bottom = bounds.y + bounds.height;
    const widthLimit = horizontal < 0 ? right - area.x : area.x + area.width - bounds.x;
    const heightLimit = vertical < 0 ? bottom - area.y : area.y + area.height - bounds.y;
    // Project the pointer onto the diagonal, keeping the opposite corner fixed.
    const width = bounds.width + horizontal * dx;
    const height = bounds.height + vertical * dy;
    const ratio = (width * size.width + height * size.height) / (size.width ** 2 + size.height ** 2);
    const maxPercent = Math.floor(100 * Math.min(2, widthLimit / size.width, heightLimit / size.height));
    const percent = clamp(ratio * 100, 50, Math.max(50, maxPercent));
    const next = fitBounds({ ...bounds, ...size }, area, percent);
    if (horizontal < 0) next.x = right - next.width;
    if (vertical < 0) next.y = bottom - next.height;
    scalePercent = percent;
    applyBounds(next);
  }

  function setLocked(value) {
    finishGesture();
    locked = value;
    view.setIgnoreMouseEvents(value);
  }

  contents.on('before-mouse-event', handleMouse);
  const refit = () => { if (gesture) finishGesture(); else fit(); };
  fit();
  view.on('moved', () => { if (!gesture) fit(); });
  screen.on('display-removed', refit);
  screen.on('display-metrics-changed', refit);
  view.once('closed', () => {
    screen.removeListener('display-removed', refit);
    screen.removeListener('display-metrics-changed', refit);
  });
  return { view, fit, setLocked };
}

module.exports = { PAGE, PAGE_URL, createFloatingLyricsSession, createFloatingLyricsWindow };
