'use strict';

const { inflateSync } = require('node:zlib');
const { createPublicError } = require('../../shared/public-error');
const { readResponseText } = require('../../shared/response-body');
const { cleanText, normalizePositiveInteger } = require('../../shared/utils');
const { parseLyricResult } = require('../lyric-parser');
const { recordingHash, artistNames, recordingHints, matchesRecording, catalogueRecordings } = require('./kugou-recording');

const CATALOGUE = 'https://songsearch.kugou.com/song_search_v2';
const LYRIC_SEARCH = 'https://lyrics.kugou.com/search';
const LYRIC_DOWNLOAD = 'https://lyrics.kugou.com/download';
const DEFAULT_PAGE_SIZE = 20;
const EXTERNAL_PAGE_SIZE = 400;
const EXTERNAL_CATALOGUE_LIMIT = 500;
const EXTERNAL_CATALOGUE_BYTES = 1536 * 1024;
const TIMEOUT_MS = 8000;
const RESPONSE_BYTES = 1024 * 1024;
const RECENT_LYRIC_MS = 5 * 60 * 1000;
// The krc1 file format masks its zlib payload with these repeating bytes.
const KRC_MASK = Buffer.from('404761775e3274475136312dced26e69', 'hex');

function responseError() {
  return createPublicError('酷狗音乐返回的数据无效，请稍后重试。', 502);
}

function responseTooLarge() {
  return Object.assign(createPublicError('酷狗音乐响应过大，无法处理。', 502), { code: 'MUSIC_RESPONSE_TOO_LARGE' });
}

function requestDeadline(signal) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function lyricTitle(value) {
  return cleanText(value).replace(/^(.+)\.(?:mp3|flac|wav|m4a|ogg|ape|wma|kgm)$/i, '$1').trim();
}

function parseDownload(data, id, format) {
  if (data?.status !== 200 || data.error_code !== 0 || data.fmt !== format ||
      typeof data.content !== 'string' || (data.id != null && String(data.id) !== String(id))) throw responseError();
  let text;
  try {
    let bytes = Buffer.from(atob(data.content), 'latin1');
    if (format === 'krc') {
      if (bytes.toString('latin1', 0, 4) !== 'krc1') throw responseError();
      bytes = bytes.subarray(4);
      for (let i = 0; i < bytes.length; i++) bytes[i] ^= KRC_MASK[i % KRC_MASK.length];
      bytes = inflateSync(bytes, { maxOutputLength: RESPONSE_BYTES });
    }
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') throw responseTooLarge();
    throw responseError();
  }
  return format === 'krc' ? parseLyricResult('', '', text, '', 'krc') : parseLyricResult(text);
}

function createKugouLyricsAdapter({ fetchImpl = fetch } = {}) {
  let recent;
  let currentRecording;

  async function requestJson(endpoint, params, signal, budget = { remaining: RESPONSE_BYTES }) {
    signal.throwIfAborted();
    const url = new URL(endpoint);
    url.search = new URLSearchParams(params).toString();
    const response = await fetchImpl(url, { credentials: 'omit', redirect: 'error', signal });
    signal.throwIfAborted();
    const text = await readResponseText(response, budget.remaining, responseTooLarge);
    budget.remaining -= Buffer.byteLength(text);
    signal.throwIfAborted();
    if (!response.ok) throw createPublicError(`酷狗音乐请求失败（HTTP ${response.status}）。`, 502);
    try { return JSON.parse(text); } catch { throw responseError(); }
  }

  async function readCatalogue(keyword, pageSize, signal, hints) {
    const query = cleanText(keyword).slice(0, 120);
    if (!query) throw createPublicError('缺少搜索关键词。');
    const deadline = requestDeadline(signal);
    const budget = { remaining: hints ? EXTERNAL_CATALOGUE_BYTES : RESPONSE_BYTES };
    async function page(number, size) {
      const data = await requestJson(CATALOGUE, {
        keyword: query, platform: 'WebFilter', format: 'json', page: number, pagesize: size,
      }, deadline, budget);
      if (data?.status !== 1 || data.error_code !== 0 || !Array.isArray(data.data?.lists)) throw responseError();
      const { lists, total } = data.data;
      return { lists, total: typeof total === 'string' && /^\d+$/.test(total) ? Number(total) : total };
    }
    const { lists, total } = await page(1, pageSize);
    // Only the raw catalogue rows count towards pagination. Grp entries expand recordings within a row.
    if (hints && Number.isSafeInteger(total) && total > pageSize && total <= EXTERNAL_CATALOGUE_LIMIT && lists.length === pageSize) {
      // Large pages beyond the first are rejected upstream. Continue at the same
      // row offset with ordinary pages, sharing the original byte/time budget.
      while (lists.length < total) {
        const next = await page(lists.length / DEFAULT_PAGE_SIZE + 1, DEFAULT_PAGE_SIZE);
        if (next.total !== total || next.lists.length !== Math.min(DEFAULT_PAGE_SIZE, total - lists.length)) {
          return { tracks: [], complete: false };
        }
        lists.push(...next.lists);
      }
    }
    // Without a total, a full default page might have been truncated upstream.
    const complete = total == null ? lists.length < Math.min(pageSize, DEFAULT_PAGE_SIZE) :
      Number.isSafeInteger(total) && total === lists.length && total <= (hints ? EXTERNAL_CATALOGUE_LIMIT : pageSize);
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
    // Built-in tracks can retain an audio extension that lyric credits omit.
    const lyricHints = { ...hints, title: lyricTitle(hints.title) };
    // Lyric credits may omit trailing version labels. Keep the other hints for
    // catalogue/built-in reads; a confirmed client identity can retry without them.
    const unversionedHints = { ...lyricHints, title: lyricHints.title.replace(/(?:\([^()]+\))+$/, '').trim() };
    const candidates = data.candidates.filter(row => row?.id && typeof row.accesskey === 'string' && row.accesskey &&
      (!row.hash || recordingHash(row.hash) === sourceTrackId));
    const candidate = candidates.find(row => {
      const credits = {
        title: lyricTitle(row.song), artists: artistNames(row.singer), durationMs: normalizePositiveInteger(row.duration),
      };
      return matchesRecording(lyricHints, credits) || (unversionedHints.title && matchesRecording(unversionedHints, credits));
    });
    if (!candidate) return { source: 'kugou', sourceTrackId, lines: [], creditsMismatch: candidates.length > 0 };

    async function download(format) {
      const data = await requestJson(LYRIC_DOWNLOAD, {
        ver: 1, id: candidate.id, accesskey: candidate.accesskey, fmt: format, charset: 'utf8',
      }, signal);
      signal.throwIfAborted();
      return parseDownload(data, candidate.id, format);
    }

    let lines;
    try {
      lines = await download('krc');
    } catch (error) {
      signal.throwIfAborted();
      if (error.code === 'MUSIC_RESPONSE_TOO_LARGE' || error.code === 'LYRIC_EXPANSION_LIMIT') throw error;
      // The same candidate may still have ordinary line-synced lyrics.
    }
    if (!lines?.length) lines = await download('lrc');
    return { source: 'kugou', sourceTrackId, lines, ...(!lines.some(line => line.words.length) && { retryable: true }) };
  }

  async function readTrackLyrics(track = {}, signal) {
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
      if (recording === currentRecording && result.lines.length && !result.retryable) {
        recent = { key, until: Date.now() + RECENT_LYRIC_MS, result };
      }
      return structuredClone(result);
    } finally {
      if (recording.pendingByOwner.get(signal) === entry) recording.pendingByOwner.delete(signal);
    }
  }

  async function getLyrics(track, signal) {
    const result = await readTrackLyrics(track, signal);
    delete result.creditsMismatch;
    return result;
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
      const { tracks: matches, complete } = await readCatalogue(`${title} - ${artists.join('、')}`, EXTERNAL_PAGE_SIZE, signal, hints);
      signal?.throwIfAborted();
      if (!complete || matches.length !== 1) return null;
      track = { ...matches[0], durationMs: durationMs || matches[0].durationMs };
    }
    // A client-provided hash identifies the playing audio directly. Its display
    // credits may use aliases and its clock may describe a shorter preview.
    // Do not reinterpret either as a second catalogue identity check.
    let lyrics = await readTrackLyrics(track, signal);
    if (input.sourceTrackId && lyrics.creditsMismatch) {
      lyrics = await getLyrics({ source: 'kugou', sourceTrackId: track.sourceTrackId }, signal);
    }
    delete lyrics.creditsMismatch;
    signal?.throwIfAborted();
    return { ...track, ...lyrics, songMid: track.sourceTrackId };
  }

  return { searchTracks, getLyrics, resolveExternalLyrics };
}

module.exports = { createKugouLyricsAdapter };
