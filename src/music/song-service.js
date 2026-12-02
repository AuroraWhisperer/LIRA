// 编写人：Aurora
// 歌曲 CRUD、分类管理、导入导出、随机选歌。
// 纯 music 域，不包含 Bilibili 逻辑。
'use strict';

const { now, cleanText, cleanTextPreserveLines, getInitial } = require('../shared/utils');
const { toSimplifiedChinese } = require('../shared/chinese-text');
const { MAX_LIBRARY_SONGS } = require('../shared/cloud-song-snapshot');
const { SONG_EXPORT_HEADERS, SONG_IMPORT_ALIASES, normalizeImportedSongRow } = require('./song-import-schema');
const songInitialCollator = new Intl.Collator('zh-Hans-CN');
const songNameCollator = new Intl.Collator('zh-Hans-CN-u-co-pinyin');
const requestLibraries = new WeakMap();
const { filterRandomSongCandidates, randomLanguageAliases } = require('./random-song-filter');
const {
  splitSongLanguages,
  splitSongArtists,
  splitSongTags,
  normalizeRandomScopeText,
  randomSourceValue,
} = require('./song-field-utils');

function saveSong(store, input) {
  const name = cleanText(input.name || input.songName);
  if (!name) throw new Error('歌曲名不能为空。');
  if (input.editedFields !== undefined && (!input.id || !Array.isArray(input.editedFields))) {
    throw new Error('按字段编辑需要歌曲 ID 和修改字段列表。');
  }

  const hasRequestPrice =
    Object.prototype.hasOwnProperty.call(input, 'requestPrice') ||
    Object.prototype.hasOwnProperty.call(input, 'request_price');
  const hasSongClip =
    Object.prototype.hasOwnProperty.call(input, 'songClip') || Object.prototype.hasOwnProperty.call(input, 'song_clip');
  const initial = getInitial(name);

  return store.saveSong({
    id: input.id ? Number(input.id) : null,
    editedFields: input.editedFields,
    name,
    namePinyin: initial,
    nameInitial: initial,
    artist: cleanText(input.artist),
    categoryName: cleanText(input.categoryName || input.category || '默认') || '默认',
    isEnabled: input.isEnabled === undefined ? 1 : input.isEnabled ? 1 : 0,
    note: cleanText(input.note),
    tags: cleanText(input.tags),
    language: cleanText(input.language),
    sourcePlatform: cleanText(input.sourcePlatform || input.source_platform),
    hasRequestPrice,
    requestPrice: cleanTextPreserveLines(String(input.requestPrice ?? input.request_price ?? '')),
    hasSongClip,
    songClip: cleanTextPreserveLines(input.songClip ?? input.song_clip),
    updatedAt: now(),
  });
}

function listSongs(
  store,
  { query = '', category = '', categories = [], language = '', artist = '', tags = '', enabledOnly = false } = {},
) {
  const cleanQuery = cleanText(query);
  const categoryValues = Array.isArray(categories) ? categories : [categories];
  const categoryFilters = (categoryValues.length ? categoryValues : [category]).map(cleanText).filter(Boolean);
  const languageFilter = toSimplifiedChinese(cleanText(language));
  const artistFilter = toSimplifiedChinese(cleanText(artist));
  const tagValues = Array.isArray(tags) ? tags : [tags];
  const tagFilters = tagValues.map((tag) => toSimplifiedChinese(cleanText(tag)).toLocaleLowerCase()).filter(Boolean);

  const rows = store.listRows({
    query: cleanQuery,
    categories: categoryFilters,
    simplifiedLanguage: languageFilter,
    simplifiedArtist: artistFilter,
    enabledOnly,
  });
  return rows
    .filter((row) => {
      if (languageFilter && !splitSongLanguages(row.language).some((value) => toSimplifiedChinese(value) === languageFilter)) {
        return false;
      }
      if (artistFilter && !splitSongArtists(row.artist).some((value) => toSimplifiedChinese(value) === artistFilter)) {
        return false;
      }
      if (tagFilters.length === 0) return true;
      const songTags = new Set(splitSongTags(row.tags).map((tag) => toSimplifiedChinese(tag).toLocaleLowerCase()));
      return tagFilters.some((tag) => songTags.has(tag));
    })
    .sort((a, b) => {
      const initialCompare = songInitialCollator.compare(String(a.name_initial), String(b.name_initial));
      if (initialCompare !== 0) return initialCompare;
      return songNameCollator.compare(String(a.name), String(b.name));
    })
    .map((row) => ({ ...row, is_enabled: Boolean(row.is_enabled) }));
}

function findSong(store, songName, artist) {
  const cleanName = cleanText(songName);
  const cleanArtist = cleanText(artist);
  if (!cleanName) return null;
  if (cleanArtist || artist === '') return store.findByNameArtist(cleanName, cleanArtist);
  return store.findByName(cleanName);
}

function findUniqueSongNameMatch(store, songName, matchMode = 'unique') {
  const cleanName = cleanText(songName);
  if (!cleanName) return null;
  const exact = findSong(store, cleanName);
  if (exact) return exact;
  if (matchMode === 'prefix') {
    const prefixes = store.findEnabledByNameContains(cleanName, true);
    if (prefixes.length) return prefixes.length === 1 ? prefixes[0] : null;
  }
  const matches = store.findEnabledByNameContains(cleanName);
  return matches.length === 1 ? matches[0] : null;
}

function deleteSong(store, id) {
  store.deleteSong(id);
}

function toggleSong(store, id) {
  return store.toggleSong(id, now());
}

function countSongs(store) {
  return store.countSongs();
}

function listCategories(store) {
  return store.listCategories();
}

function listTags(store) {
  const tags = new Set();
  for (const row of store.listTagRows()) {
    for (const tag of splitSongTags(row.tags)) tags.add(tag);
  }
  return Array.from(tags).sort(songInitialCollator.compare);
}

function ensureCategory(store, name) {
  return store.ensureCategory(cleanText(name) || '默认');
}

function importSongs(store, rows) {
  const failures = [];
  const validRows = [];
  for (let index = 0; index < rows.length; index += 1) {
    let row;
    try {
      row = normalizeImportedSongRow(rows[index]);
    } catch (error) {
      failures.push({ row: index + 1, reason: error.message });
      continue;
    }
    if (!row.name) {
      failures.push({ row: index + 1, reason: '歌曲名字为空' });
      continue;
    }
    validRows.push(row);
  }

  const result = store.importRows(validRows, {
    totalCount: rows.length,
    failedCount: failures.length,
  });
  return {
    total: rows.length,
    inserted: result.inserted,
    duplicate: result.duplicate,
    failed: failures.length,
    createdCategories: result.createdCategories,
    failures,
  };
}

function replaceCloudSongs(store, rows, accountKey) {
  if (!Array.isArray(rows)) throw new Error('云端歌库格式无效。');
  if (rows.length > MAX_LIBRARY_SONGS) throw new Error(`云端歌库超过 ${MAX_LIBRARY_SONGS} 首限制。`);

  const songsByIdentity = new Map();
  for (const rawRow of rows) {
    const row = normalizeImportedSongRow({
      name: rawRow?.title,
      artist: rawRow?.artist,
      categoryName: rawRow?.categoryName,
      tags: rawRow?.tags,
      language: rawRow?.language,
      sourcePlatform: rawRow?.sourcePlatform,
      note: rawRow?.note,
      requestPrice: rawRow?.requestPrice,
      songClip: rawRow?.songClip,
      sortOrder: rawRow?.sortOrder,
    });
    if (!row.name) throw new Error('云端歌库包含空歌名。');
    const enabled = rawRow?.enabled;
    if (enabled !== undefined) {
      row.isEnabled = !(enabled === false || enabled === 0 || String(enabled).toLowerCase() === 'false');
    }
    songsByIdentity.set(`${row.name}\u0000${row.artist}`, row);
  }

  const songs = [...songsByIdentity.values()];
  const { count } = store.replaceAll(songs, { accountKey, rawSnapshot: rows });
  return {
    total: rows.length,
    count,
    duplicate: rows.length - count,
  };
}

function pickRandomSong(store, scopeText, filter) {
  const matches = readRandomSongCandidates(store, scopeText);
  if (matches.length === 0) return null;
  // Resolve the queue's current policy only for a nonempty pool. Legacy callbacks may edit their rows.
  const filterCandidates = typeof filter === 'function' ? filter : filter?.getCandidateFilter();
  const rows = filterCandidates ? filterCandidates(matches.map((song) => ({ ...song }))) : matches;
  if (rows.length === 0) {
    throw Object.assign(new Error('符合条件的歌曲都在冷却，请稍后再试。'), { code: 'SONG_COOLDOWN' });
  }

  const recentNames = new Set(store.listRecentRandomSongNames());
  const candidates = rows.filter((row) => !recentNames.has(row.name));
  const pool = candidates.length > 0 ? candidates : rows;
  const selected = pool[Math.floor(Math.random() * pool.length)];
  return filterCandidates ? selected : { ...selected };
}

function listRandomSongCandidates(store, scopeText) {
  return readRandomSongCandidates(store, scopeText).map((song) => ({ ...song }));
}

function readRandomSongCandidates(store, scopeText) {
  const library = readRequestLibrary(store);
  return filterRandomSongCandidates(library.songs, normalizeRandomScopeText(scopeText), library.prepared);
}

function readRequestLibrary(store) {
  const token = store.getChangeToken?.();
  let library = requestLibraries.get(store);
  if (!library || token === undefined || library.token !== token) {
    library = { token, songs: store.listRandomRows(), prepared: new WeakMap() };
    requestLibraries.set(store, library);
  }
  return library;
}

function lookupSongNumber(store, number) {
  const { songs } = readRequestLibrary(store);
  const song = songs[number - 1];
  return { song: song ? { ...song } : null, count: songs.length };
}

module.exports = {
  SONG_EXPORT_HEADERS,
  SONG_IMPORT_ALIASES,
  saveSong,
  listSongs,
  findSong,
  findUniqueSongNameMatch,
  deleteSong,
  toggleSong,
  countSongs,
  listCategories,
  listTags,
  ensureCategory,
  importSongs,
  replaceCloudSongs,
  normalizeImportedSongRow,
  pickRandomSong,
  lookupSongNumber,
  listRandomSongCandidates,
  randomLanguageAliases,
  normalizeRandomScopeText,
  randomSourceValue,
};
