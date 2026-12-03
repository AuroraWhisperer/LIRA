import { SCENE_TYPES, SCENE_COMPONENTS } from '../shared/scene-components.js';
import { isSceneItemGeometryValid } from '../shared/scene-geometry.js';
import { normalizeBrowserSourceConfig } from '../shared/scene-browser-source.js';
import { normalizeTextBoxConfig } from '../shared/text-box-config.js';

export const MAX_NON_TEXT_BOX_SCENE_ITEMS = 32;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ARRAY_INDEX = /^(0|[1-9]\d*)$/;
const CREDENTIAL_QUERY = /(?:[?&#]|%26|%3f|%23)(?:[^=&\s]*(?:token|secret|password|credential)|authorization|cookie)=/i;
const BEARER = /\bBearer\s+\S/i;
// Desktop session, scene/preview token, scoped overlay token, current/legacy preview link key.
const ISSUED_BEARER = /\bBearer\s+(?:[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}|(?:ov1:[a-z-]+:)?[\da-f]{64}|[a-z\d_-]{22}|[a-z\d_-]{43})(?![a-z\d_-])/i;
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor', 'queue', 'superchats', 'gifts',
  'giftrecords', 'events', 'livesessionid', 'streamerid', 'roomid', 'owner', 'ownerscope', 'data',
  'runtime', 'publication', 'publishedversion', 'revision', 'capability', 'hash', 'encryptedpackage',
  'selectedids', 'selection', 'zoom', 'history', 'cursor', 'epoch', 'remainingseconds', 'deadline']);

function invalid() {
  return new Error('场景模板仅允许有效的显示文档，不允许凭据、运行状态或业务数据。');
}

function validateTextBoxProse(nodes) {
  // Formatting can split a single phrase. Media separates text runs.
  const text = nodes.map(node => node.type === 'text' ? node.text : '\0').join('');
  for (const run of text.split('\0')) {
    if (CREDENTIAL_QUERY.test(run) || /\bauthorization\s*:\s*Bearer\s+\S/i.test(run) || ISSUED_BEARER.test(run)) throw invalid();
  }
}

function safeJson(value, ancestors = new Set(), path = [], itemType) {
  if (path.length > 64) throw invalid();
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const configField = path[2] === 'appearance' && path[3] === 'config';
    const sourceUrl = itemType === 'browser' && configField && path.length === 5 && path[4] === 'url';
    const textBody = itemType === 'text-box' && configField && path.length === 7
      && path[4] === 'nodes' && ARRAY_INDEX.test(path[5]) && path[6] === 'text';
    if (!sourceUrl && !textBody && (CREDENTIAL_QUERY.test(value) || BEARER.test(value))) throw invalid();
    return value;
  }
  if (!value || typeof value !== 'object' || ancestors.has(value)) throw invalid();
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== null && Object.getPrototypeOf(prototype) !== null) throw invalid();
  if (path.length === 2 && path[0] === 'items' && ARRAY_INDEX.test(path[1])) {
    itemType = Object.getOwnPropertyDescriptor(value, 'type')?.value;
  }
  ancestors.add(value);
  const result = Array.isArray(value) ? [] : {};
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === 'length') continue;
    if (typeof key !== 'string') throw invalid();
    const normalized = key.replace(/[-_]/g, '').toLowerCase();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value') || FORBIDDEN.has(key)
      || FORBIDDEN.has(normalized) || /token|secret|password|credential|authorization|cookie/i.test(key)) throw invalid();
    if (Array.isArray(value) && (!ARRAY_INDEX.test(key) || Number(key) >= value.length)) throw invalid();
    result[key] = safeJson(descriptor.value, ancestors, [...path, key], itemType);
  }
  if (Array.isArray(value) && Object.keys(result).length !== value.length) throw invalid();
  ancestors.delete(value);
  return result;
}

function exactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) throw invalid();
}

function name(value) {
  if (typeof value !== 'string' || !value.trim() || Array.from(value).length > 80) throw invalid();
}

export function validateSceneDocumentSize(document) {
  if (new TextEncoder().encode(JSON.stringify(document)).length > 256 * 1024) throw new Error('场景超过 256 KiB，请减少内容后再保存。');
}

export function validateSceneDocument(input) {
  const document = safeJson(input);
  validateSceneDocumentSize(document);
  exactKeys(document, ['schemaVersion', 'id', 'title', 'canvas', 'items']);
  if (document.schemaVersion !== 1 || !UUID.test(document.id)) throw invalid();
  name(document.title);
  document.title = document.title.trim();
  exactKeys(document.canvas, ['width', 'height']);
  if (!Object.values(document.canvas).every((size) => Number.isInteger(size) && size >= 320 && size <= 7680)) throw invalid();
  if (!Array.isArray(document.items) || document.items.filter(item => item?.type !== 'text-box').length > MAX_NON_TEXT_BOX_SCENE_ITEMS) throw invalid();
  const ids = new Set();
  for (const item of document.items) {
    exactKeys(item, ['id', 'type', 'name', 'x', 'y', 'width', 'height', 'visible', 'locked', 'appearance']);
    if (!UUID.test(item.id) || ids.has(item.id.toLowerCase()) || !SCENE_TYPES.includes(item.type)) throw invalid();
    ids.add(item.id.toLowerCase());
    name(item.name);
    item.name = item.name.trim();
    if (typeof item.visible !== 'boolean' || typeof item.locked !== 'boolean'
      || !isSceneItemGeometryValid(item, document.canvas)) throw invalid();
    if (item.appearance?.mode === 'shared') {
      if (SCENE_COMPONENTS[item.type].independentOnly) throw invalid();
      exactKeys(item.appearance, ['mode']);
    }
    else if (item.appearance?.mode === 'independent') {
      exactKeys(item.appearance, ['mode', 'config']);
      if (!item.appearance.config || typeof item.appearance.config !== 'object' || Array.isArray(item.appearance.config)) throw invalid();
      // Provider capabilities are allowed only in this external source URL.
      // Every owned component keeps the ordinary credential-free config rules.
      if (item.type === 'browser') item.appearance.config = normalizeBrowserSourceConfig(item.appearance.config, { allowEmptyUrl: true });
      else if (item.type === 'text-box') {
        item.appearance.config = normalizeTextBoxConfig(item.appearance.config);
        validateTextBoxProse(item.appearance.config.nodes);
      }
    } else throw invalid();
  }
  return document;
}

export function exportSceneTemplate(document) {
  const template = validateSceneDocument(document);
  for (const item of template.items) if (item.type === 'browser') item.appearance.config.url = '';
  return JSON.stringify(template);
}

function collectBindings(document) {
  const bindings = [];
  function add(item, kind, source, path = []) {
    bindings.push({ id: `binding-${bindings.length + 1}`, itemId: item.id, component: item.type,
      kind, source, path, required: true });
  }
  function resources(item, value, path = []) {
    for (const [key, entry] of Object.entries(value)) {
      const nextPath = [...path, key];
      if (entry && typeof entry === 'object') resources(item, entry, nextPath);
      else if (typeof entry === 'string' && entry) {
        if (/fontfamily$/i.test(key)) add(item, 'font', entry, nextPath);
        else if (/(?:path|url|uri|src|image|asset|media)$/i.test(key) && key !== 'giftImage') add(item, 'media', entry, nextPath);
      }
    }
  }
  for (const item of document.items) {
    if (item.type === 'browser') {
      add(item, 'browser-url', '', ['url']);
      continue;
    }
    if (item.appearance.mode === 'shared') add(item, 'source', 'default');
    else resources(item, item.appearance.config);
    if (!['clock', 'text-box', 'background'].includes(item.type)) add(item, 'source', item.type);
  }
  return bindings;
}

export function importSceneTemplate(input, { createId = () => globalThis.crypto.randomUUID() } = {}) {
  if (typeof input === 'string' && new TextEncoder().encode(input).length > 256 * 1024) throw invalid();
  const document = validateSceneDocument(typeof input === 'string' ? JSON.parse(input) : input);
  for (const item of document.items) if (item.type === 'browser') item.appearance.config.url = '';
  const usedIds = new Set([document.id, ...document.items.map((item) => item.id)].map((id) => id.toLowerCase()));
  function freshId() {
    const id = createId();
    if (typeof id !== 'string' || !UUID.test(id) || usedIds.has(id.toLowerCase())) throw invalid();
    usedIds.add(id.toLowerCase());
    return id;
  }
  document.id = freshId();
  for (const item of document.items) item.id = freshId();
  const bindings = collectBindings(document);
  return {
    document: validateSceneDocument(document),
    bindings: safeJson(bindings),
    resolve(resolutions) {
      exactKeys(resolutions, bindings.map((binding) => binding.id));
      const resolved = validateSceneDocument(document);
      for (const binding of bindings) {
        const resolution = resolutions[binding.id];
        exactKeys(resolution, ['confirmed', 'value']);
        if (resolution.confirmed !== true || typeof resolution.value !== 'string') throw new Error('请明确确认每个字体、素材和逻辑来源的绑定。');
        if (binding.kind === 'browser-url') {
          const item = resolved.items.find((entry) => entry.id === binding.itemId);
          item.appearance.config = normalizeBrowserSourceConfig({ ...item.appearance.config, url: resolution.value });
          continue;
        }
        if (binding.kind === 'source') {
          if (resolution.value !== binding.source) throw new Error('逻辑来源必须绑定到当前账户的对应组件。');
          continue;
        }
        let target = resolved.items.find((item) => item.id === binding.itemId).appearance.config;
        for (const key of binding.path.slice(0, -1)) target = target[key];
        target[binding.path.at(-1)] = resolution.value;
      }
      for (const item of resolved.items) if (item.type === 'text-box') {
        item.appearance.config.nodes = item.appearance.config.nodes.filter(node => node.type === 'text' || node.src !== '');
      }
      return validateSceneDocument(resolved);
    },
  };
}
