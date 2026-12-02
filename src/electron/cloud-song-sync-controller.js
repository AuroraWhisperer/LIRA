'use strict';

const { mapSongForSync, sameCloudSongs } = require('../shared/cloud-song-snapshot');

function snapshotTime(snapshot, summary) {
  if (snapshot.updatedAt !== undefined || snapshot.revision !== summary?.revision) return snapshot.updatedAt;
  return summary?.updatedAt;
}

function createCloudSongSyncController({ runtime, licenseManager, isCurrent, shouldApply, writeScope, seedScope }) {
  const readPending = (accountKey) => runtime.getPendingCloudSongs?.(accountKey) || null;

  return {
    hasPending: (accountKey) => Boolean(runtime.hasPendingCloudSongs?.(accountKey)),

    restorePending(accountKey) {
      const pending = readPending(accountKey);
      if (!pending) return false;
      runtime.replaceCloudSongsSnapshot(pending.songs.map(mapSongForSync), accountKey);
      return true;
    },

    async upload(work) {
      const pending = readPending(work.accountKey);
      const songs = pending ? pending.songs : runtime.getCloudSongsSnapshot(work.accountKey);
      const options = { signal: work.signal };
      const result = await writeScope('songs', work, pending?.mutationId, () => licenseManager.syncSongs(songs, options), async (errorCode) => {
        // A rejected song receipt still needs a valid server count on retry.
        if (errorCode === 'INVALID_RESPONSE') return null;
        const summary = work.cloudState?.songs;
        if (summary?.initialized === false) return null;
        const snapshot = await licenseManager.getCloudSongs(options);
        if (!Number.isSafeInteger(snapshot?.revision) || snapshot.revision < (summary?.revision ?? 0) || !Array.isArray(snapshot.songs)) {
          throw Object.assign(new Error('Invalid cloud song snapshot.'), { code: 'INVALID_RESPONSE' });
        }
        if (snapshot.initialized === false || !sameCloudSongs(songs, snapshot.songs)) return null;
        return { ok: true, count: songs.length, revision: snapshot.revision, updatedAt: snapshotTime(snapshot, summary) };
      }, () => readPending(work.accountKey)?.mutationId === pending?.mutationId);
      if (result && pending && isCurrent(work)) {
        runtime.acknowledgePendingCloudSongs(work.accountKey, pending.mutationId);
      }
      return result;
    },

    async reconcile(state, work) {
      if (!isCurrent(work)) return null;
      if (!state?.initialized) {
        runtime.acceptCloudSongsAccount?.(work.accountKey);
        await seedScope('songs', work);
        return null;
      }
      if (!shouldApply('songs', state.revision, work, state.updatedAt)) return null;
      const result = await licenseManager.getCloudSongs({ signal: work.signal });
      const revision = result?.revision ?? state.revision;
      const updatedAt = snapshotTime({ revision, updatedAt: result?.updatedAt }, state);
      if (!shouldApply('songs', revision, work, updatedAt)) return null;
      if (!Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(result?.songs)) {
        throw Object.assign(new Error('Invalid cloud song snapshot.'), { code: 'INVALID_RESPONSE' });
      }
      await runtime.replaceCloudSongsSnapshot(result.songs, work.accountKey);
      return isCurrent(work) ? { revision, updatedAt } : null;
    },
  };
}

module.exports = { createCloudSongSyncController };
