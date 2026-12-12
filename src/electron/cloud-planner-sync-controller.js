'use strict';

const { isDeepStrictEqual } = require('node:util');
const { sha256, normalizeAccountName } = require('./license/license-protocol');
const { isPlannerRevision, validatePlannerUpdate, plannerSnapshot } = require('./license/planner-protocol');
const { RemoteLicenseError } = require('./license/remote-license-error');

function createCloudPlannerSyncController({ licenseManager, isCurrent, enqueue }) {
  const listeners = new Set();
  let session = null;

  function start(work) {
    const accountName = normalizeAccountName(licenseManager.getCloudSyncIdentity()?.accountName);
    session = {
      ...work,
      account: { owner: sha256(work.accountKey), accountName },
      confirmed: -1,
      notified: -1,
      deferred: null,
      pending: null,
    };
  }

  function getAccount() {
    return session && isCurrent(session) ? session.account : null;
  }

  function notify(revision) {
    const owner = session?.account.owner ?? null;
    for (const listener of listeners) listener({ owner, revision });
  }

  function stop() {
    if (!session) return;
    session = null;
    notify(null);
  }

  function observe(revision, recheck = false) {
    if (!getAccount()) return;
    if (!isPlannerRevision(revision)) {
      if (recheck && !session.pending) notify(null);
      return;
    }
    if (revision <= session.confirmed || revision < session.notified || (!recheck && revision === session.notified)) return;
    // An SSE echo can arrive before the PUT response containing the same snapshot.
    if (session.pending) {
      session.deferred = Math.max(session.deferred ?? 0, revision);
      return;
    }
    session.notified = revision;
    notify(revision);
  }

  async function request(owner, input, write) {
    const work = session;
    if (!getAccount()) throw new RemoteLicenseError('LICENSE_NOT_AUTHORIZED');
    if (owner !== work.account.owner) throw new RemoteLicenseError('PLANNER_OWNER_CHANGED');
    if (write) validatePlannerUpdate(input);
    else if (input !== null && !isPlannerRevision(input)) throw new RemoteLicenseError('INVALID_PLANNER');
    if (work.pending?.write === write && isDeepStrictEqual(work.pending.input, input)) return work.pending.promise;

    const pending = { input, write };
    work.pending = pending;
    pending.promise = enqueue(async () => {
      if (!isCurrent(work)) throw new RemoteLicenseError('PLANNER_OWNER_CHANGED');
      try {
        const options = { signal: work.signal };
        const result = write ? await licenseManager.updatePlanner(input, options) : await licenseManager.getPlanner(input, options);
        if (!isCurrent(work)) throw new RemoteLicenseError('PLANNER_OWNER_CHANGED');
        const data = plannerSnapshot(result, write ? { update: input } : { since: input });
        work.confirmed = data.revision;
        return data;
      } finally {
        if (work === session && work.pending === pending) {
          work.pending = null;
          const revision = work.deferred;
          work.deferred = null;
          if (revision !== null) observe(revision);
        }
      }
    });
    return pending.promise;
  }

  const api = {
    getAccount,
    read: (owner, since) => request(owner, since, false),
    update: (owner, body) => request(owner, body, true),
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { start, stop, observe, api };
}

module.exports = { createCloudPlannerSyncController };
