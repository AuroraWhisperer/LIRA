'use strict';

import { createDefaultState } from './streamer-planner-model.js';
import { createPlannerStorage } from './streamer-planner-storage.js';
import { mergePlannerSnapshot, mergeUnownedPlanner, nextPlannerBatch, sameItem } from './streamer-planner-merge.js';

export function createPlannerSync({ bridge, getStorage, onPlanner, onStatus }) {
  let active;
  let generation = 0;
  let unsubscribe;
  let accountRetry;
  let stopped = false;

  function getStatus() {
    const record = active?.record;
    const conflict = record?.conflicts[0];
    const item = source => source[conflict.collection].find(value => value.id === conflict.id);
    return {
      ...active?.storage.getStatus(),
      locked: !record,
      cloudState: !active ? 'unavailable' : active.issue || (active.busy ? 'syncing' : 'synced'),
      accountName: active?.accountName,
      canImport: active?.canImport,
      importError: active?.importError,
      conflict: conflict && {
        collection: conflict.collection, local: item(record.planner), remote: item(record.base), count: record.conflicts.length,
      },
    };
  }

  function save(session, next) {
    if (!session.storage.write(next)) {
      onStatus();
      return false;
    }
    session.record = next;
    return true;
  }

  function retry(session, delay) {
    session.issue = 'offline';
    session.check = true;
    session.throttled = delay > 0;
    session.timer = setTimeout(() => {
      session.timer = null;
      void sync(session);
    }, delay || session.backoff);
    session.backoff = Math.min(session.backoff * 2, 60000);
  }

  // One request at a time per account. Read replies against the latest durable
  // local state, not the snapshot that happened to be current when IPC started.
  async function sync(session) {
    if (active !== session || !session.record || session.busy || session.timer) return;
    session.busy = true;
    onStatus();
    try {
      while (active === session) {
        const { record, owner } = session;
        const since = record.base?.revision ?? null;
        const reading = session.check || since === null || session.revision > since;
        session.check = false;
        let response;
        if (reading) {
          session.revision = null;
          response = await bridge.read(owner, session.rejected ? null : since);
        } else {
          if (session.issue) break;
          const changes = nextPlannerBatch(record);
          if (!changes.length) {
            session.backoff = 2000;
            break;
          }
          if (!save(session, { ...record, sending: changes })) break;
          response = await bridge.update(owner, { baseRevision: since, changes });
        }
        if (active !== session) return;
        if (!response?.ok) {
          if (response?.error === 'PLANNER_OWNER_CHANGED' || response?.error === 'LICENSE_NOT_AUTHORIZED') {
            disconnect();
            accountRetry = setTimeout(connect, 2000);
            return;
          }
          if (response?.error === 'PLANNER_CONFLICT' && !reading) {
            session.rejected = true;
            session.check = true;
            continue;
          }
          if (response?.error === 'INVALID_PLANNER' || response?.error === 'PLANNER_LIMIT') {
            if (!reading && !sameItem(session.record.sending, nextPlannerBatch(session.record))) continue;
            session.issue = response.error;
          } else retry(session, response?.retryAfterMs);
          break;
        }
        const { data } = response;
        if (reading && !session.rejected && data?.unchanged && since !== null && data.revision === since) {
          if (session.record.sending.length && !save(session, { ...session.record, sending: [] })) break;
          if (session.issue === 'offline') session.issue = '';
        } else {
          const next = mergePlannerSnapshot(session.record, data, session.rejected);
          if (!next) {
            retry(session);
            break;
          }
          const changed = !sameItem(session.record.planner, next.planner);
          if (!save(session, next)) {
            session.check = true;
            break;
          }
          session.issue = '';
          session.rejected = false;
          if (changed) onPlanner(next.planner, false);
        }
        if (!reading) session.backoff = 2000;
      }
    } catch {
      if (active === session) retry(session);
    } finally {
      session.busy = false;
      if (active === session) onStatus();
    }
  }

  function write(planner, staleEdit) {
    const session = active;
    if (!session?.record) return false;
    const { record } = session;
    const conflicts = [...record.conflicts];
    if (record.base && staleEdit && !conflicts.some(item => item.collection === staleEdit.collection && item.id === staleEdit.id)) {
      conflicts.push(staleEdit);
    }
    const unresolved = conflicts.filter(({ collection, id }) => !sameItem(
      planner[collection].find(item => item.id === id), record.base[collection].find(item => item.id === id),
    ));
    if (!save(session, { ...record, planner, conflicts: unresolved })) return false;
    if (!session.timer) session.issue = '';
    void sync(session);
    return true;
  }

  function resolve(useRemote) {
    const record = active?.record;
    if (!record?.conflicts.length) return;
    const [{ collection, id }, ...conflicts] = record.conflicts;
    const planner = { ...record.planner };
    if (useRemote) {
      const remote = record.base[collection].find(item => item.id === id);
      planner[collection] = planner[collection].filter(item => item.id !== id);
      if (remote) planner[collection].push(remote);
    }
    if (!save(active, { ...record, planner, conflicts })) return;
    if (!active.timer) active.issue = '';
    onPlanner(planner, false);
    void sync(active);
  }

  function checkImport(session) {
    try {
      const local = session.storage.readUnowned();
      session.canImport = Boolean(local && (local.events.length || local.tasks.length || local.notes.length));
      return session.canImport ? local : null;
    } catch {
      session.importError = true;
      return null;
    }
  }

  async function importLocal() {
    const session = active;
    if (!session?.canImport) return;
    let account;
    try { account = await bridge.getAccount(); } catch { return; }
    if (active !== session || !session.canImport) return;
    if (account?.owner !== session.owner) return connect();
    const local = checkImport(session);
    if (!local) return onStatus();
    const planner = mergeUnownedPlanner(session.record.planner, local);
    if (!save(session, { ...session.record, planner, imported: true })) return;
    session.canImport = false;
    onPlanner(planner, false);
    void sync(session);
  }

  function disconnect() {
    generation++;
    clearTimeout(accountRetry);
    clearTimeout(active?.timer);
    active = null;
    if (!stopped) onPlanner(createDefaultState(), true);
  }

  async function connect() {
    if (active) disconnect();
    const current = ++generation;
    clearTimeout(accountRetry);
    let account;
    try {
      account = await bridge.getAccount();
    } catch {
      if (current === generation) accountRetry = setTimeout(connect, 5000);
      return;
    }
    if (current !== generation || !account?.owner) return;
    const storage = createPlannerStorage(getStorage, account.owner);
    const record = storage.read();
    active = { ...account, storage, record, check: true, backoff: 2000 };
    if (record && !record.imported) checkImport(active);
    onPlanner(record?.planner || createDefaultState(), true);
    void sync(active);
  }

  function start() {
    unsubscribe = bridge.onChange(({ owner, revision }) => {
      if (stopped) return;
      if (!owner) return disconnect();
      if (owner !== active?.owner) return void connect();
      if (revision === null) active.check = true;
      else if (revision > (active.record?.base?.revision ?? -1)) active.revision = Math.max(active.revision ?? 0, revision);
      else return;
      if (active.timer && !active.throttled) {
        clearTimeout(active.timer);
        active.timer = null;
      }
      void sync(active);
    });
    void connect();
  }

  function dispose() {
    stopped = true;
    unsubscribe?.();
    disconnect();
  }

  return {
    start, dispose, write, getStatus, resolve, importLocal,
    skipImport() {
      if (active) active.canImport = false;
      onStatus();
    },
  };
}
