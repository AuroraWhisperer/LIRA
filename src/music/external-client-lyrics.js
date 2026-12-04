'use strict';

const RECORDING_DURATION_TOLERANCE_MS = 5000;

function recordingDurationChanged(previousMs, currentMs) {
  return previousMs > 0 && Number.isFinite(currentMs) && currentMs > 0 &&
    Math.abs(currentMs - previousMs) > RECORDING_DURATION_TOLERANCE_MS;
}

function qqSongId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && id <= 0xFFFFFFFF ? id : 0;
}

// External players keep their own catalog. WeSing's multi-provider preference
// deliberately does not participate in this resolver.
function createExternalClientLyricResolver({ platform, getRegistry, catalogService, lyricsService }) {
  if (!['qq', 'netease'].includes(platform)) throw new Error('外部播放器平台无效。');

  function prepareSearch(registry, title, artists) {
    const keyword = [title, artists.join(' / ')].filter(Boolean).join(' ');
    let cancelled = false;
    const result = Promise.resolve().then(() => cancelled ? null : catalogService.searchMusicTracks(registry, {
      platform, keyword, limit: 20,
    }));
    // Playback may not supply a usable clock before this request fails or the song changes.
    // Keep the rejection for resolveLyrics while observing it during that wait.
    result.catch(() => {});
    return { registry, keyword, result, cancel: () => { cancelled = true; }, isCancelled: () => cancelled };
  }

  function prepareDirect(registry, input) {
    const sourceSongId = qqSongId(input.sourceSongId);
    const track = { id: `qq:${sourceSongId}`, source: platform, sourceTrackId: String(sourceSongId),
      sourceSongId, title: input.title, artists: input.artists, durationMs: input.durationMs || 0 };
    const result = Promise.resolve().then(() => lyricsService.getMusicTrackLyrics(registry, { track }));
    result.catch(() => {});
    return { registry, sourceSongId, track, result };
  }

  async function resolveLyrics(input = {}, prepared) {
    const title = String(input.title || '').trim().slice(0, 120);
    if (!title) return null;
    const artists = (Array.isArray(input.artists) ? input.artists : [input.artist]).filter(Boolean);
    const artist = artists.join(' / ');
    const durationMs = Math.max(0, Number(input.durationMs) || 0);
    const registry = getRegistry();
    let track;
    let direct;
    const sourceTrackId = String(input.sourceTrackId || '');
    const sourceSongId = platform === 'qq' ? qqSongId(input.sourceSongId) : 0;
    if (sourceSongId) {
      direct = prepared?.registry === registry && prepared.sourceSongId === sourceSongId
        ? prepared : prepareDirect(registry, { sourceSongId, title, artists, durationMs });
      track = direct.track;
    } else if (platform === 'netease' && /^\d+$/.test(sourceTrackId)) {
      track = { id: `netease:${sourceTrackId}`, source: platform, sourceTrackId, title, artists, durationMs };
    } else {
      const keyword = [title, artist].filter(Boolean).join(' ');
      const search = prepared?.registry === registry && prepared.keyword === keyword
        ? prepared : prepareSearch(registry, title, artists);
      const result = await search.result;
      if (search.isCancelled()) return null;
      const requestedArtists = artistKey(artists);
      const candidates = (result.tracks || []).filter((candidate) => candidate.source === platform &&
        normalizeText(candidate.title) === normalizeText(title) &&
        (!requestedArtists || artistKey(candidate.artists || []) === requestedArtists)).map((candidate) => ({
        track: candidate,
        durationDistance: durationMs > 0 && candidate.durationMs > 0
          ? Math.abs(candidate.durationMs - durationMs) : Number.MAX_SAFE_INTEGER,
      })).filter((candidate) => candidate.durationDistance === Number.MAX_SAFE_INTEGER || candidate.durationDistance <= RECORDING_DURATION_TOLERANCE_MS)
        .sort((left, right) => left.durationDistance - right.durationDistance);
      if (!candidates.length) return null;
      track = candidates[0].track;
      if (platform === 'netease' && durationMs) track = { ...track, durationMs };
    }
    const result = await (direct ? direct.result : lyricsService.getMusicTrackLyrics(registry, { track }));
    if (result?.source && result.source !== platform) return null;
    if (!result?.lines?.length && !track.coverUrl) return null;
    return { ...result, source: platform, songMid: track.sourceTrackId, title: track.title,
      artists: track.artists, durationMs: durationMs || track.durationMs, coverUrl: track.coverUrl || '' };
  }

  resolveLyrics.prepare = input => platform === 'qq' && qqSongId(input.sourceSongId)
    ? prepareDirect(getRegistry(), input) : prepareSearch(getRegistry(), input.title, input.artists);
  return resolveLyrics;
}

function normalizeText(value) {
  return String(value || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function artistKey(artists) {
  return artists.flatMap((artist) => String(artist).split('/')).map(normalizeText).filter(Boolean).sort().join('\n');
}

module.exports = { createExternalClientLyricResolver, recordingDurationChanged, qqSongId };
