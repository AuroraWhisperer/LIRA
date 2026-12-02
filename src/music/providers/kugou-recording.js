'use strict';

const { cleanText, normalizePositiveInteger } = require('../../shared/utils');

function recordingHash(value) {
  const hash = cleanText(value).replace(/^kugou:/i, '');
  return /^[a-f\d]{32}$/i.test(hash) ? hash.toUpperCase() : '';
}

function textKey(text) {
  return cleanText(text).normalize('NFKC').replace(/\u200b/g, '').replace(/\s*([()])\s*/g, '$1').toLowerCase();
}

function artistNames(value) {
  // KuGou joins credits with 、; capture may provide a display credit joined with " / ".
  const names = Array.isArray(value) ? value : [value];
  return names.flatMap(name => cleanText(name).split(/\s+[/／]\s+|\s*、\s*/)).filter(Boolean);
}

function artistKey(names) {
  return names.map(textKey).sort().join('\n');
}

function recordingHints(track) {
  return {
    title: textKey(track.title),
    artists: artistKey(artistNames(track.artists ?? track.artist)),
    durationMs: normalizePositiveInteger(track.durationMs),
  };
}

function matchesRecording(hints, track) {
  return (!hints.title || hints.title === textKey(track.title)) &&
    (!hints.artists || hints.artists === artistKey(track.artists)) &&
    (!hints.durationMs || (track.durationMs > 0 && Math.abs(hints.durationMs - track.durationMs) <= 2000));
}

function coverUrl(value) {
  const url = URL.parse(cleanText(value).replace('{size}', '400'));
  if (!url || !['imge.kugou.com', 'singerimg.kugou.com'].includes(url.hostname) ||
      !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return '';
  url.protocol = 'https:';
  return url.href;
}

function mapKugouTrack(song) {
  const sourceTrackId = recordingHash(song?.FileHash);
  let title = cleanText(song?.SongName);
  if (!sourceTrackId || !title) return null;
  const suffix = cleanText(song.Suffix);
  if (suffix && !textKey(title).endsWith(textKey(suffix))) title += ` ${suffix}`;
  const credits = Array.isArray(song.Singers) ? song.Singers.map(singer => cleanText(singer?.name)).filter(Boolean) : [];
  const mixSongId = Number(song.MixSongID || song.ID);
  return {
    id: `kugou:${sourceTrackId}`, source: 'kugou', sourceTrackId, title,
    artists: credits.length ? credits : artistNames(song.SingerName),
    album: cleanText(song.AlbumName), sourceAlbumId: cleanText(song.AlbumID),
    sourceSongId: Number.isSafeInteger(mixSongId) && mixSongId > 0 ? mixSongId : 0,
    sourceMediaId: cleanText(song.Audioid),
    durationMs: normalizePositiveInteger(Number(song.Duration) * 1000),
    coverUrl: coverUrl(song.AlbumImage || song.Image),
    playable: Number(song.Publish) === 1 && Number(song.Privilege) !== 5,
  };
}

function catalogueRecordings(rows, hints) {
  const tracks = new Map();
  // Grp contains other releases of the catalogue row. The display limit applies after recording selection.
  const groups = [rows];
  for (const group of groups) {
    for (const song of group) {
      if (Array.isArray(song?.Grp) && song.Grp.length) groups.push(song.Grp);
      const track = mapKugouTrack(song);
      if (!track || (hints && !matchesRecording(hints, track))) continue;
      const previous = tracks.get(track.sourceTrackId);
      if (previous) {
        if (previous.playable || !track.playable) continue;
        const identity = recordingHints(previous);
        if (!identity.artists || !identity.durationMs || !matchesRecording(identity, track)) continue;
      }
      tracks.set(track.sourceTrackId, track);
    }
  }
  return [...tracks.values()];
}

module.exports = { recordingHash, artistNames, recordingHints, matchesRecording, mapKugouTrack, catalogueRecordings };
