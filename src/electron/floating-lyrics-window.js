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

function lyricThickness({ fontSize, layout, showTranslation }) {
  const size = Number.isFinite(fontSize) ? clamp(fontSize, 24, 72) : 48;
  const row = Math.ceil(size * 1.2) + 4;
  const translation = showTranslation === false ? 0 : Math.ceil(size * 0.48) + 2;
  return 10 + (layout === 'single' ? 1 : 2) * (row + translation);
}

function fitBounds(bounds, area) {
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return {
    width, height,
    x: clamp(bounds.x, area.x, area.x + area.width - width),
    y: clamp(bounds.y, area.y, area.y + area.height - height),
  };
}

function createFloatingLyricsWindow({ BrowserWindow, screen, partition, fontStylesheet, owner }) {
  const area = screen.getDisplayMatching(owner.getBounds()).workArea;
  let horizontalWidth = 960;
  let verticalHeight = 640;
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

  function fit(appearance) {
    if (appearance) {
      if (Number.isFinite(appearance.width)) horizontalWidth = clamp(appearance.width, 480, 1600);
      if (Number.isFinite(appearance.height)) verticalHeight = clamp(appearance.height, 320, 1600);
      const thickness = lyricThickness(appearance);
      size = appearance.orientation === 'vertical'
        ? { width: thickness, height: verticalHeight }
        : { width: horizontalWidth, height: thickness };
    }
    const bounds = view.getBounds();
    const next = fitBounds({ ...bounds, ...size }, screen.getDisplayMatching(bounds).workArea);
    if (bounds.x !== next.x || bounds.y !== next.y || bounds.width !== next.width || bounds.height !== next.height) {
      view.setBounds(next);
      // Windows rounds the physical edges outward at fractional display scales.
      const actual = view.getBounds();
      if (actual.width > next.width || actual.height > next.height) {
        view.setBounds({ ...next, width: next.width - Math.max(0, actual.width - next.width),
          height: next.height - Math.max(0, actual.height - next.height) });
      }
    }
    if (typeof appearance?.alwaysOnTop === 'boolean' && appearance.alwaysOnTop !== view.isAlwaysOnTop()) {
      view.setAlwaysOnTop(appearance.alwaysOnTop);
    }
  }
  const refit = () => fit();
  refit();
  view.on('moved', refit);
  screen.on('display-removed', refit);
  screen.on('display-metrics-changed', refit);
  view.once('closed', () => {
    screen.removeListener('display-removed', refit);
    screen.removeListener('display-metrics-changed', refit);
  });
  return { view, fit };
}

module.exports = { PAGE, PAGE_URL, createFloatingLyricsSession, createFloatingLyricsWindow };
