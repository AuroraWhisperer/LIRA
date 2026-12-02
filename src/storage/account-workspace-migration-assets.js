'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isOwnedDirectory } = require('../shared/file-retention');
const { webFilePath, localWebReference } = require('../shared/component-web-paths');
const { SCENE_TYPES } = require('../scenes/scene-contract');
const { createSceneCapabilityCodec } = require('../scenes/scene-capability-codec');
const { createSceneBrowserSourceCodec } = require('../scenes/scene-browser-source-codec');
const { validateIndex, createComponentStyleIndex } = require('./component-style-index');
const { installedPackage, packageBytes } = require('./component-style-package');

const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const TEXT_IMAGE = new RegExp(`^/scene-text-images/(${UUID}\\.(?:png|jpg|gif|webp))$`);
const MUSIC = new RegExp(`^/opening-media/(opening-\\d+-${UUID}\\.(?:mp3|flac|wav|aac|ogg|m4a|wma))$`);
const CHARACTER = new RegExp(`^/opening-character/(opening-character-\\d+-${UUID}\\.(?:png|jpg|jpeg|webp|gif|avif|mp4|webm))$`);
const MEDIA_FILE = '[a-f0-9]{64}\\.(?:png|jpg|gif|webp|mp4|webm|svg|woff2)';
const MEDIA = new RegExp(`^/component-media/(${UUID})/(${MEDIA_FILE})$`);
const WEB = new RegExp(`^/component-web/(${UUID})/(.+)$`);

function regularFile(root, relative) {
  const file = path.join(root, relative);
  const stat = fs.lstatSync(file);
  if (!isOwnedDirectory(root, path.dirname(file)) || !stat.isFile() || stat.nlink !== 1) {
    throw new Error('Unsafe referenced upload in legacy account workspace.');
  }
  return file;
}

function fileId(file) {
  const stat = fs.statSync(file, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
}

function verifyDigest(file, digest) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    for (let read; (read = fs.readSync(fd, buffer)) > 0;) hash.update(buffer.subarray(0, read));
  } finally { fs.closeSync(fd); }
  if (hash.digest('hex') !== digest) throw new Error('Referenced component asset digest mismatch.');
}

// The source index's usual reader repairs and mirrors it. Read only, including on fallback.
function readLegacyIndex(root) {
  let damaged;
  for (const name of ['index.json', 'index.backup.json']) {
    try {
      return validateIndex(JSON.parse(fs.readFileSync(regularFile(root, `component-library/${name}`), 'utf8')));
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      if (error.code !== 'STYLE_LIBRARY_INDEX_UNAVAILABLE' && !(error instanceof SyntaxError)) throw error;
      damaged = error;
    }
  }
  if (damaged) throw damaged;
  return null;
}

function importSceneAssets(db, root, output, { scope, sceneSecretCodec, webFileReferences }) {
  const files = new Map();
  const packs = new Map();
  const visited = new Set();
  function copy(relative, digest) {
    const source = regularFile(root, relative);
    const target = path.join(output, relative);
    if (fs.existsSync(target) && files.get(fileId(target)) === fileId(source)) return;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    if (digest) verifyDigest(target, digest);
    const fd = fs.openSync(target, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    files.set(fileId(target), fileId(source));
  }
  function web(pack, entry, documentEntry = entry) {
    const relative = `component-library/${pack}/web/${webFilePath(entry)}`;
    copy(relative);
    const key = JSON.stringify([pack, entry, documentEntry]);
    if (visited.has(key) || !/\.(?:html?|css|m?js)$/i.test(entry)) return;
    visited.add(key);
    if (!webFileReferences) throw new Error('Local web uploads require the component web reference reader.');
    const text = fs.readFileSync(path.join(output, relative), 'utf8');
    for (const { reference, documentEntry: base } of webFileReferences(text, entry, documentEntry)) {
      const name = localWebReference(reference);
      if (!name) continue;
      const decoded = decodeURIComponent(name);
      if (decoded.startsWith('/')) throw new Error('Absolute local web upload reference.');
      web(pack, path.posix.join(path.posix.dirname(entry), decoded), base);
    }
  }
  function styleSource(src, type, config, id, primary = true) {
    if (typeof src !== 'string') return;
    const media = MEDIA.exec(src);
    const page = WEB.exec(src);
    if (!media && !page) return;
    const [, pack, filename] = media || page;
    if (!packs.has(pack)) packs.set(pack, new Map());
    const refs = packs.get(pack);
    if (primary && !refs.has(id || src)) refs.set(id || src, { type, src, config });
    if (media) copy(`component-library/${pack}/${filename}`, filename.slice(0, 64));
    else web(pack, decodeURIComponent(filename));
  }
  function typedFile(src, pattern, directory) {
    const match = typeof src === 'string' && pattern.exec(src);
    if (match) copy(`${directory}/${match[1]}`);
  }
  function visit(type, config) {
    if (!config) return;
    if (type === 'text-box') for (const node of config.nodes || []) {
      if (node.type === 'image' || node.type === 'gift') typedFile(node.src, TEXT_IMAGE, 'scene-text-images');
    }
    if (type === 'opening') {
      typedFile(config.audioUrl, MUSIC, 'opening-music');
      for (const key of ['characterUrl', 'pixelCharacterUrl', 'bunnyLogoUrl', 'bunnyPetUrl']) {
        typedFile(config[key], CHARACTER, 'opening-character');
      }
    }
    if (type === 'browser') styleSource(config.url, type, config);
    for (const style of [config.cssStyle, config.mediaStyle]) if (style) styleSource(style.src, type, config, style.id);
    const style = config.resourceStyle;
    if (style) {
      styleSource(style.preview, type, config, style.id);
      for (const src of Object.values(style.resources || {})) styleSource(src, type, config, style.id, false);
    }
  }
  const capabilities = sceneSecretCodec && createSceneCapabilityCodec(sceneSecretCodec);
  for (const row of db.prepare(`SELECT id,capability_version,capability_hash,capability_encrypted,draft_json,published_json
    FROM component_scenes WHERE owner_scope=?
    ORDER BY revision DESC,id`).iterate(scope)) {
    capabilities?.decode(scope, row.id, { version: row.capability_version, hash: row.capability_hash, encrypted: row.capability_encrypted });
    for (const json of [row.draft_json, row.published_json]) {
      if (!json) continue;
      let document = JSON.parse(json);
      if (document.items?.some(item => item.type === 'browser' && typeof item.appearance?.config?.url === 'object')) {
        document = createSceneBrowserSourceCodec(sceneSecretCodec).decodeDocument(document, scope);
      }
      for (const item of document.items || []) visit(item.type, item.appearance?.config);
    }
  }
  const appearance = db.prepare('SELECT config_json FROM danmaku_appearances WHERE owner_scope=?').get(scope);
  if (appearance) visit('danmaku', JSON.parse(appearance.config_json));

  if (packs.size) {
    const packages = [];
    for (const pack of readLegacyIndex(root)?.packages || []) {
      const refs = packs.get(pack.id);
      if (!refs) continue;
      const styles = [];
      for (const style of pack.styles) {
        const config = style.config || {};
        const src = config.mediaStyle?.src || config.cssStyle?.src || config.resourceStyle?.preview || config.url;
        const ref = refs.get(style.id) || (style.type === 'browser' && refs.get(src));
        if (!ref || ref.src !== src || ref.type !== style.type) continue;
        // A mutable device index labels an installation. Only the bound account
        // snapshot proves its private parameters or grants access to further files.
        styles.push({ id: style.id, type: style.type, name: `已恢复样式 ${style.id.slice(0, 8)}`,
          category: SCENE_TYPES.includes(style.category) ? style.category : style.type, config: ref.config });
      }
      if (!styles.length) continue;
      // Retain scene-facing IDs. Explicit reinstallation can supply the complete ZIP.
      const directory = path.join(output, 'component-library', pack.id);
      const selected = installedPackage({ id: pack.id, name: `已恢复素材 ${pack.id.slice(0, 8)}`, styles }, packageBytes(directory));
      packages.push(selected);
      fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify(selected), { flag: 'wx', flush: true, mode: 0o600 });
    }
    createComponentStyleIndex(path.join(output, 'component-library')).write({ version: 1, packages });
  }
  return files.size;
}

module.exports = { importSceneAssets };
