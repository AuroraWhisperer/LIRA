'use strict';

const { createPublicError } = require('../../shared/public-error');
const { readResponseText } = require('../../shared/response-body');
const { cleanText, normalizePositiveInteger } = require('../../shared/utils');
const { parseLyricResult } = require('../lyric-parser');
const { recordingHash, artistNames, recordingHints, matchesRecording, catalogueRecordings } = require('./kugou-recording');

const CATALOGUE = 'https://songsearch.kugou.com/song_search_v2';
const LYRIC_SEARCH = 'https://lyrics.kugou.com/search';
const LYRIC_DOWNLOAD = 'https://lyrics.kugou.com/download';
const DEFAULT_PAGE_SIZE = 20;
const EXTERNAL_CATALOGUE_LIMIT = 400;
const EXTERNAL_CATALOGUE_BYTES = 1536 * 1024;
const TIMEOUT_MS = 8000;
const RESPONSE_BYTES = 1024 * 1024;
const RECENT_LYRIC_MS = 5 * 60 * 1000;

function responseError() {
  return createPublicError('酷狗音乐返回的数据无效，请稍后重试。', 502);
}

function requestDeadline(signal) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function parseDownload(data, id) {
  if (data?.status !== 200 || data.error_code !== 0 || data.fmt !== 'lrc' ||
      typeof data.content !== 'string' || (data.id != null && String(data.id) !== String(id))) throw responseError();
  let lrc;
  try {
    const bytes = Buffer.from(atob(data.content), 'latin1');
    lrc = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw responseError();
  }
  return parseLyricResult(lrc);
}

function createKugouLyricsAdapter({ fetchImpl = fetch } = {}) {
  let recent;
  let currentRecording;

  async function requestJson(endpoint, params, signal, maxBytes = RESPONSE_BYTES) {
    signal.throwIfAborted();
    const url = new URL(endpoint);
    url.search = new URLSearchParams(params).toString();
    const response = await fetchImpl(url, { credentials: 'omit', redirect: 'error', signal });
    signal.throwIfAborted();
    const text = await readResponseText(response, maxBytes, () =>
      Object.assign(createPublicError('酷狗音乐响应过大，无法处理。', 502), { code: 'MUSIC_RESPONSE_TOO_LARGE' }));
    signal.throwIfAborted();
    if (!response.ok) throw createPublicError(`酷狗音乐请求失败（HTTP ${response.status}）。`, 502);
    try { return JSON.parse(text); } catch { throw responseError(); }
  }

  async function readCatalogue(keyword, pageSize, signal, hints) {
    const query = cleanText(keyword).slice(0, 120);
    if (!query) throw createPublicError('缺少搜索关键词。');
    const data = await requestJson(CATALOGUE, {
      keyword: query, platform: 'WebFilter', format: 'json', page: 1, pagesize: pageSize,
    }, requestDeadline(signal), hints ? EXTERNAL_CATALOGUE_BYTES : RESPONSE_BYTES);
    signal?.throwIfAborted();
    if (data?.status !== 1 || data.error_code !== 0 || !Array.isArray(data.data?.lists)) throw responseError();
    const { lists, total } = data.data;
    // Only the raw catalogue rows count towards pagination. Grp entries expand recordings within a row.
    const count = typeof total === 'string' && /^\d+$/.test(total) ? Number(total) : total;
    // Without a total, a full default page might have been truncated upstream.
    const complete = total == null ? lists.length < Math.min(pageSize, DEFAULT_PAGE_SIZE) :
      Number.isSafeInteger(count) && count === lists.length && count <= pageSize;
    return { tracks: catalogueRecordings(lists, hints), complete };
  }

  async function searchTracks(keyword, { limit = DEFAULT_PAGE_SIZE, signal } = {}) {
    const pageSize = Math.max(1, Math.min(30, Math.trunc(limit) || DEFAULT_PAGE_SIZE));
    const { tracks } = await readCatalogue(keyword, pageSize, signal);
    signal?.throwIfAborted();
    return tracks.slice(0, pageSize);
  }

  async function readLyrics(sourceTrackId, hints, signal) {
    const data = await requestJson(LYRIC_SEARCH, { ver: 1, man: 'yes', hash: sourceTrackId }, signal);
    signal.throwIfAborted();
    if (data?.status !== 200 || data.errcode !== 200 || !Array.isArray(data.candidates)) throw responseError();
    const candidate = data.candidates.find(row => row?.id && typeof row.accesskey === 'string' && row.accesskey &&
      (!row.hash || recordingHash(row.hash) === sourceTrackId) && matchesRecording(hints, {
        title: row.song, artists: artistNames(row.singer), durationMs: normalizePositiveInteger(row.duration),
      }));
    let lines = [];
    if (candidate) {
      const download = await requestJson(LYRIC_DOWNLOAD, {
        ver: 1, id: candidate.id, accesskey: candidate.accesskey, fmt: 'lrc', charset: 'utf8',
      }, signal);
      signal.throwIfAborted();
      lines = parseDownload(download, candidate.id);
    }
    return { source: 'kugou', sourceTrackId, lines };
  }

  async function getLyrics(track = {}, signal) {
    signal?.throwIfAborted();
    const hash = recordingHash(track.sourceTrackId || track.id);
    if (!hash || (track.source && track.source !== 'kugou')) throw createPublicError('缺少有效的酷狗录音哈希。');
    const hints = recordingHints(track);
    const key = JSON.stringify([hash, hints]);
    // A cache hit also selects this recording over any older read still in flight.
    if (currentRecording?.key !== key) currentRecording = { key, pendingByOwner: new Map() };
    const recording = currentRecording;
    if (recent?.key === key && recent.until > Date.now()) return structuredClone(recent.result);
    let entry = recording.pendingByOwner.get(signal);
    if (!entry || entry.deadline.aborted) {
      const deadline = requestDeadline(signal);
      entry = { deadline, read: readLyrics(hash, hints, deadline) };
      recording.pendingByOwner.set(signal, entry);
    }
    try {
      const result = await entry.read;
      entry.deadline.throwIfAborted();
      if (recording === currentRecording && result.lines.length) recent = { key, until: Date.now() + RECENT_LYRIC_MS, result };
      return structuredClone(result);
    } finally {
      if (recording.pendingByOwner.get(signal) === entry) recording.pendingByOwner.delete(signal);
    }
  }

  async function resolveExternalLyrics(input = {}, signal) {
    signal?.throwIfAborted();
    if (input.source && input.source !== 'kugou') return null;
    const title = cleanText(input.title);
    const artists = artistNames(input.artists ?? input.artist);
    const durationMs = normalizePositiveInteger(input.durationMs);
    let track;
    if (input.sourceTrackId) {
      const hash = recordingHash(input.sourceTrackId);
      if (!hash) return null;
      track = { id: `kugou:${hash}`, source: 'kugou', sourceTrackId: hash, title, artists, durationMs };
    } else {
      if (!title || !artists.length) return null;
      const hints = recordingHints({ title, artists, durationMs });
      const { tracks: matches, complete } = await readCatalogue(`${title} - ${artists.join('、')}`, EXTERNAL_CATALOGUE_LIMIT, signal, hints);
      signal?.throwIfAborted();
      if (!complete || matches.length !== 1) return null;
      track = { ...matches[0], durationMs: durationMs || matches[0].durationMs };
    }
    const lyrics = await getLyrics(track, signal);
    signal?.throwIfAborted();
    return { ...track, ...lyrics, songMid: track.sourceTrackId };
  }

  return { searchTracks, getLyrics, resolveExternalLyrics };
}

module.exports = { createKugouLyricsAdapter };
