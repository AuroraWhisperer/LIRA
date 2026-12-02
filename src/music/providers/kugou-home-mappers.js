'use strict';

const { cleanText, normalizePositiveInteger } = require('../../shared/utils');
const { mapKugouTrack } = require('./kugou-recording');

function homeTrack(row) {
  if (!row) return null;
  const filename = cleanText(row.name || row.filename);
  const separator = filename.indexOf(' - ');
  const track = mapKugouTrack({
    FileHash: row.hash,
    SongName: row.songname || row.ori_audio_name || (separator < 0 ? filename : filename.slice(separator + 3)),
    Suffix: row.suffix_audio_name || row.trans_param?.songname_suffix,
    Singers: row.singerinfo,
    SingerName: row.author_name || (separator < 0 ? '' : filename.slice(0, separator)),
    AlbumName: row.albuminfo?.name || row.album_name,
    AlbumID: row.album_id || row.albuminfo?.id,
    MixSongID: row.album_audio_id || row.mixsongid || row.add_mixsongid,
    Audioid: row.audio_id || row.songid,
    // FM and playlist rows can omit is_publish. Allow a playback attempt unless explicitly unpublished.
    Publish: [0, '0', false].includes(row.is_publish) ? 0 : 1,
    Privilege: row.privilege,
    Duration: row.time_length,
    AlbumImage: row.sizable_cover || row.cover || row.trans_param?.union_cover,
  });
  // The recommendation services use seconds; cloud/public playlist timelen is already milliseconds.
  if (track && row.timelen != null) track.durationMs = normalizePositiveInteger(row.timelen);
  return track;
}

function publicPlaylistId(value) {
  return typeof value === 'string' && /^collection_[a-z0-9_]{1,160}$/i.test(value) ? value : '';
}

function playlistCover(value) {
  const url = URL.parse(cleanText(value).replace('{size}', '400'));
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password ||
      !['c1.kgimg.com', 'imge.kugou.com', 'singerimg.kugou.com'].includes(url.hostname)) return '';
  url.protocol = 'https:';
  return url.href;
}

function homePlaylist(row, id) {
  const title = cleanText(row?.specialname || row?.name);
  if (!id || !title) return null;
  return {
    id, source: 'kugou', title, description: cleanText(row.intro), coverUrl: playlistCover(row.imgurl || row.pic),
    trackCount: normalizePositiveInteger(row.count ?? row.m_count),
    playCount: normalizePositiveInteger(row.play_count),
    creatorUserId: cleanText(row.list_create_userid || row.suid),
  };
}

module.exports = { homeTrack, homePlaylist, publicPlaylistId };
