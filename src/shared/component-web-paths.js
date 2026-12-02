'use strict';

const path = require('node:path');

const WEB_MIME = Object.freeze({ html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  svg: 'image/svg+xml', ico: 'image/x-icon', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg',
  wav: 'audio/wav', ogg: 'audio/ogg', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf' });

function webFilePath(value) {
  const invalid = message => Object.assign(new Error(message), { statusCode: 400 });
  if (typeof value !== 'string' || value.length > 512 || /[\\:*?"<>|\u0000-\u001f]/.test(value)
    || value.split('/').some(part => !part || part.startsWith('.') || /[. ]$/.test(part)
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw invalid('素材路径无效；请使用素材目录内的相对路径。');
  const extension = path.posix.extname(value).slice(1).toLowerCase();
  if (!Object.hasOwn(WEB_MIME, extension)) throw invalid(`不支持的网页资源格式：${value.slice(0, 100)}`);
  return value;
}

function localWebReference(reference) {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(reference)) return null;
  const value = reference.split(/[?#]/)[0];
  const extension = /\.([a-z0-9]+)$/i.exec(value)?.[1].toLowerCase();
  return extension && Object.hasOwn(WEB_MIME, extension) ? value : null;
}

module.exports = { WEB_MIME, webFilePath, localWebReference };
