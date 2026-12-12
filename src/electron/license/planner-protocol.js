'use strict';

const { isDeepStrictEqual } = require('node:util');
const { RemoteLicenseError } = require('./remote-license-error');

const COLLECTIONS = ['events', 'notes', 'tasks'];
const ITEM_FIELDS = {
  events: ['id', 'createdAt', 'title', 'date', 'time', 'reminderTime', 'type', 'detail'],
  notes: ['id', 'createdAt', 'body', 'type', 'promotedTaskId', 'pinned'],
  tasks: ['id', 'createdAt', 'title', 'stage', 'done'],
};

function exact(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

const isPlannerRevision = value => Number.isSafeInteger(value) && value >= 0;
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
const validText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value;
const validTime = value => value === '' || (typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value));

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
}

function validTimestamp(value) {
  return typeof value === 'string' && validDate(value.slice(0, 10)) &&
    /^T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.test(value.slice(10));
}

function validItem(collection, item) {
  if (!exact(item, ITEM_FIELDS[collection]) || !validId(item.id) || !validTimestamp(item.createdAt)) return false;
  if (collection === 'notes') {
    return validText(item.body, 2000) && ['idea', 'promise', 'review'].includes(item.type) &&
      (item.promotedTaskId === '' || validId(item.promotedTaskId)) && typeof item.pinned === 'boolean';
  }
  if (!validText(item.title, 80)) return false;
  if (collection === 'tasks') return ['before', 'live', 'after'].includes(item.stage) && typeof item.done === 'boolean';
  return ['live', 'work', 'personal'].includes(item.type) && (item.detail === '' || validText(item.detail, 500)) && validDate(item.date) &&
    validTime(item.time) && validTime(item.reminderTime) && (!item.time || !item.reminderTime || item.time === item.reminderTime);
}

function validatePlannerUpdate(body) {
  if (!exact(body, ['baseRevision', 'changes']) || !isPlannerRevision(body.baseRevision) ||
    !Array.isArray(body.changes) || !body.changes.length || body.changes.length > 100) throw new RemoteLicenseError('INVALID_PLANNER');
  const seen = new Set();
  for (const change of body.changes) {
    if (!exact(change, ['collection', 'id', 'value']) || !COLLECTIONS.includes(change.collection) || !validId(change.id)) {
      throw new RemoteLicenseError('INVALID_PLANNER');
    }
    const { collection, id, value } = change;
    const key = `${collection}:${id}`;
    if (seen.has(key) || (value !== null && (!validItem(collection, value) || value.id !== id))) {
      throw new RemoteLicenseError('INVALID_PLANNER');
    }
    seen.add(key);
  }
}

function plannerSnapshot(result, { since, update }) {
  if (!isPlannerRevision(result?.revision)) throw new RemoteLicenseError('INVALID_RESPONSE');
  const { revision } = result;
  if (update && revision < update.baseRevision) throw new RemoteLicenseError('INVALID_RESPONSE');
  if (result.unchanged === true) {
    if (since !== revision || COLLECTIONS.some(key => Object.hasOwn(result, key))) throw new RemoteLicenseError('INVALID_RESPONSE');
    return { revision, unchanged: true };
  }
  const snapshot = { revision };
  for (const collection of COLLECTIONS) {
    const items = result[collection];
    if (!Array.isArray(items)) throw new RemoteLicenseError('INVALID_RESPONSE');
    const byId = new Map();
    for (const item of items) {
      if (!validItem(collection, item) || byId.has(item.id)) throw new RemoteLicenseError('INVALID_RESPONSE');
      byId.set(item.id, item);
    }
    for (const change of update?.changes ?? []) {
      if (change.collection === collection && !isDeepStrictEqual(byId.get(change.id) ?? null, change.value)) {
        throw new RemoteLicenseError('INVALID_RESPONSE');
      }
    }
    snapshot[collection] = items;
  }
  return snapshot;
}

module.exports = { isPlannerRevision, validatePlannerUpdate, plannerSnapshot };
