'use strict';

import {
  STORAGE_KEY,
  PREVIOUS_STORAGE_KEY,
  LEGACY_STORAGE_KEY,
  createDefaultState,
  normalizeState,
  normalizeTasks,
} from './streamer-planner-model.js';

const CLAIM_KEY = 'admin.streamerWorkbench.claim';

function isPlanner(value) {
  return Array.isArray(value?.tasks) && Array.isArray(value.notes) && Array.isArray(value.events);
}

function validAccountRecord(record, owner) {
  const validItems = value => isPlanner(value) && ['tasks', 'notes', 'events'].every(collection => {
    const items = value[collection];
    return items.every(item => typeof item?.id === 'string' && item.id) && new Set(items.map(item => item.id)).size === items.length;
  });
  const validKeys = entries => Array.isArray(entries) && entries.every(entry =>
    ['tasks', 'notes', 'events'].includes(entry?.collection) && typeof entry.id === 'string' && entry.id);
  return record?.owner === owner && record.planner?.version === 3 && validItems(record.planner) &&
    validKeys(record.conflicts) && validKeys(record.sending) && (record.base === null
      ? !record.conflicts.length && !record.sending.length
      : validItems(record.base) && Number.isSafeInteger(record.base.revision) && record.base.revision >= 0);
}

export function createPlannerStorage(getStorage, owner = '') {
  const key = owner ? `admin.streamerWorkbench.account:${owner}` : STORAGE_KEY;
  let readFailed = false;
  let saveFailed = false;

  function readStoredJson(key) {
    const stored = getStorage().getItem(key);
    return stored === null || stored === undefined ? undefined : JSON.parse(stored);
  }

  function readUnowned() {
    const claim = getStorage().getItem(CLAIM_KEY);
    if (claim != null && claim !== owner) return null;
    const current = readStoredJson(STORAGE_KEY);
    if (current !== undefined) {
      if (current?.owner && current.owner !== owner) return null;
      if (current?.version !== 3 || !isPlanner(current)) throw new Error('Invalid workbench data');
      if (owner) current.events = current.events.filter(event => !event?.readonly && !String(event?.id).startsWith('fan:'));
      return normalizeState(current);
    }
    const previous = readStoredJson(PREVIOUS_STORAGE_KEY);
    if (previous !== undefined) {
      if (previous?.owner && previous.owner !== owner) return null;
      if (!Array.isArray(previous.tasks) || !Array.isArray(previous.notes)) {
        throw new Error('Invalid previous workbench data');
      }
      return normalizeState(previous);
    }
    const legacy = readStoredJson(LEGACY_STORAGE_KEY);
    if (legacy !== undefined && !Array.isArray(legacy)) throw new Error('Invalid legacy workbench data');
    const state = createDefaultState();
    if (legacy) state.tasks = normalizeTasks(legacy, 'migrated-task', true);
    return state;
  }

  function read() {
    try {
      if (!owner) {
        const local = readUnowned();
        if (!local) throw new Error('Workbench already claimed');
        return local;
      }
      const record = readStoredJson(key);
      if (record === undefined) return { owner, planner: createDefaultState(), base: null, conflicts: [], sending: [] };
      if (!validAccountRecord(record, owner)) throw new Error('Invalid account workbench');
      return record;
    } catch {
      // Do not replace unreadable records with an empty workbench.
      readFailed = true;
      return owner ? null : createDefaultState();
    }
  }

  function write(value) {
    if (readFailed) return false;
    try {
      if (owner && value.imported && getStorage().getItem(CLAIM_KEY) !== owner) {
        // Reserve first: even a quota failure between writes must not let another account import it.
        if (getStorage().getItem(CLAIM_KEY) != null) return false;
        getStorage().setItem(CLAIM_KEY, owner);
      }
      getStorage().setItem(key, JSON.stringify(value));
      saveFailed = false;
      return true;
    } catch {
      saveFailed = true;
      return false;
    }
  }

  return {
    read,
    readUnowned,
    write,
    getStatus: () => ({ readFailed, saveFailed }),
  };
}
