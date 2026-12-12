'use strict';

const { splitSongArtists, splitSongCategories, splitSongTags } = require('../music/song-field-utils');
const { SONG_STATISTICS_PAGE_SIZE: PAGE_SIZE } = require('../music/song-statistics-filters');
const { readSongStatisticsInsights } = require('./song-statistics-insights');
const { toSimplifiedChinese } = require('../shared/chinese-text');
const { getInitial } = require('../shared/utils');

const SONG = {
  key: 'json_array(song_name, artist)',
  label: "song_name || CASE WHEN artist <> '' THEN ' · ' || artist ELSE '' END",
};
const VIEWER = {
  key: `CASE WHEN is_host = 0 AND identity_type IN ('uid','open_id') AND requester_uid <> ''
    THEN identity_type || ':' || requester_uid END`,
  label: "requester_name || CASE WHEN identity_type = 'uid' THEN ' · UID ' ELSE ' · 开放平台账号 ID ' END || requester_uid",
};
const GROUPS = {
  day: { key: "date(created_at, '+8 hours')", order: 'key DESC' },
  user: {
    key: `CASE WHEN is_host = 1 THEN 'host' ELSE coalesce(${VIEWER.key}, 'unknown') END`,
    label: `CASE WHEN is_host = 1 THEN '主播' WHEN (${VIEWER.key}) IS NULL THEN '身份未核实' ELSE ${VIEWER.label} END`,
  },
  artist: { key: 'credits.value', label: "coalesce(nullif(credits.value, ''), '未记录歌手')" },
  song: SONG,
  initial: { key: "coalesce(nullif(name_initial, ''), song_stat_initial(song_name))", order: "key = '#', key" },
};

function comparable(value) {
  return toSimplifiedChinese(value).toLowerCase();
}

function createSongStatisticsQueryStore(db) {
  const text = new Map();
  db.function('song_stat_text', { deterministic: true }, value => {
    if (!text.has(value)) text.set(value, comparable(value));
    return text.get(value);
  });
  db.function('song_stat_initial', { deterministic: true }, getInitial);
  db.function('song_stat_artists', { deterministic: true }, (value) => {
    const artists = [...new Set(splitSongArtists(value))];
    return JSON.stringify(artists.length ? artists : ['']);
  });
  db.function('song_stat_categories', { deterministic: true }, value => JSON.stringify([...new Set(splitSongCategories(value))]));
  db.function('song_stat_tags', { deterministic: true }, value => JSON.stringify(splitSongTags(value)));
  db.function('song_stat_has_price', { deterministic: true }, value => Number(Boolean(value?.trim())));

  function readOptions(scope, column, split) {
    const values = db.prepare(`SELECT DISTINCT ${column} AS raw FROM song_request_statistics WHERE owner_scope = ?`).all(scope);
    return [...new Set(values.flatMap(({ raw }) => split(raw)))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }

  function readStatistics(scope, filters) {
    const from = 'FROM song_request_statistics';
    const args = [scope];
    const conditions = ['owner_scope = ?'];
    function filter(sql, ...values) {
      conditions.push(sql);
      args.push(...values);
    }
    function filterFlag(column, choices, positive) {
      if (!choices.length) return;
      const known = choices.filter(value => value !== 'unknown').map(value => Number(value === positive));
      const alternatives = known.map(() => `${column} = ?`);
      if (choices.includes('unknown')) alternatives.push(`${column} IS NULL`);
      filter(`(${alternatives.join(' OR ')})`, ...known);
    }
    const period = filters.start ? { $start: filters.start, $end: filters.end } : {};
    if (filters.start) filter('created_at >= $start AND created_at < $end');
    const { methods, libraries, channels } = filters;
    if (methods.length) filter(`request_method IN (${methods.map(() => '?').join(', ')})`, ...methods);
    filterFlag('in_library', libraries, 'in');
    filterFlag('is_sc', channels, 'sc');
    const facetSource = `${from} WHERE ${conditions.join(' AND ')}`;
    const facetArgs = args.slice();
    function filterTokens(column, split, comparison, term) {
      const contains = input => `EXISTS (SELECT 1 FROM json_each(${split}(${input})) WHERE ${comparison} = ?)`;
      if (filters.insights || !filters.start) {
        // Many requests repeat the same credits, categories or tags. Split each distinct snapshot value once per statement.
        filter(`${column} IN (WITH options AS MATERIALIZED (SELECT DISTINCT ${column} AS raw ${facetSource})
          SELECT raw FROM options WHERE ${contains('raw')})`, ...facetArgs, term);
      } else {
        filter(contains(column), term);
      }
    }
    if (filters.query) {
      const term = comparable(filters.query);
      filter(`(instr(song_stat_text(song_name), ?) OR instr(song_stat_text(artist), ?) OR
        instr(song_stat_text(requester_name), ?) OR requester_uid = ?)`, term, term, term, filters.query);
    }
    if (filters.category) filterTokens('category_name', 'song_stat_categories', 'song_stat_text(value)', comparable(filters.category));
    if (filters.tag) filterTokens('tags', 'song_stat_tags', 'song_stat_text(value)', comparable(filters.tag));

    function restrictGroup(name, key) {
      if (name === 'artist') filterTokens('artist', 'song_stat_artists', 'value', key);
      else filter(`${GROUPS[name].key} = ?`, key);
    }
    if (filters.groupKey != null) restrictGroup(filters.group, filters.groupKey);
    if (filters.rank) restrictGroup(filters.rank, filters.rankKey);
    const filtered = `${from} WHERE ${conditions.join(' AND ')}`;
    const account = `${from} WHERE owner_scope = $scope`;
    const wholeAccount = conditions.length === 1;
    const retained = wholeAccount ? 'count(*)' : `(SELECT count(*) ${account})`;
    // Backfilled rows are usually the oldest. With filters, seek oldest first across the whole account.
    const legacy = wholeAccount ? 'max(legacy)'
      : `(SELECT legacy ${account} AND legacy = 1 ORDER BY created_at ASC LIMIT 1)`;
    const timeBounds = filters.insights ? ', min(created_at) AS firstAt, max(created_at) AS lastAt' : '';
    // Reuse the matching row IDs within this synchronous read, not across changes or accounts.
    const collectIds = filters.query || filters.category || filters.tag || filters.rank === 'artist' ||
      (filters.group === 'artist' && filters.groupKey != null);
    const summary = db.prepare(`SELECT ${retained} + coalesce(
      (SELECT deleted_count FROM song_request_statistics_deletions WHERE owner_scope = $scope), 0) AS total,
      ${legacy} AS hasLegacy, count(*) AS matched, count(DISTINCT ${SONG.key}) AS songs,
      count(DISTINCT ${VIEWER.key}) AS viewers${timeBounds}
      ${collectIds ? ', json_group_array(rowid) AS ids' : ''} ${filtered}`).get({ $scope: scope, ...period }, ...args);
    const { total, hasLegacy, matched, songs, viewers } = summary;
    const trackingSince = Date.parse(db.prepare('SELECT complete_since FROM song_request_statistics_meta WHERE id = 1').get().complete_since);
    const result = { total, matched, songs, viewers, trackingSince, hasLegacy: Boolean(hasLegacy) };
    if (filters.facets) result.facets = {
      categories: readOptions(scope, 'category_name', splitSongCategories),
      tags: readOptions(scope, 'tags', splitSongTags),
      hasUnknownChannel: Boolean(db.prepare(`SELECT 1 ${account} AND is_sc IS NULL LIMIT 1`).get({ $scope: scope })),
    };
    const source = collectIds ? `${from} WHERE owner_scope = ? AND rowid IN (SELECT value FROM json_each(?))` : filtered;
    const bindings = collectIds ? [scope, summary.ids] : [period, ...args];
    if (filters.insights) {
      result.insights = readSongStatisticsInsights(db, source, bindings, filters, { ...summary, trackingSince }, SONG, VIEWER);
      if (filters.comparisonDays) {
        const shift = filters.comparisonDays * 86_400_000;
        const start = Date.parse(filters.start) - shift;
        const previousCount = trackingSince <= start
          ? db.prepare(`SELECT count(*) AS n ${filtered}`).get({
            $start: new Date(start).toISOString(), $end: new Date(Date.parse(filters.end) - shift).toISOString(),
          }, ...args).n
          : null;
        result.insights.trend.comparison = { days: filters.comparisonDays, previousCount };
      }
      if (filters.insightsOnly) return result;
    }

    const group = GROUPS[filters.group];
    let groups = [];
    let rows = [];
    let totalPages = Math.max(1, Math.ceil(matched / PAGE_SIZE));
    const offset = (Math.min(filters.page, totalPages) - 1) * PAGE_SIZE;
    if (matched && group && filters.groupKey == null && !filters.rank) {
      let groupSql;
      if (filters.group === 'artist') {
        groupSql = `SELECT ${group.key} AS key, ${group.label} AS label, sum(requests) AS count
          FROM (SELECT artist, count(*) AS requests ${source} GROUP BY artist)
          JOIN json_each(song_stat_artists(artist)) AS credits GROUP BY ${group.key}`;
      } else {
        // SQLite pairs the bare display label with the row contributing the single MAX (latest nickname).
        groupSql = `SELECT ${group.key} AS key, ${group.label || group.key} AS label, count(*) AS count,
          max(created_at || stable_id) AS latest ${source} GROUP BY ${group.key}`;
      }
      // Materialize once, including for requests beyond the last page. A duet can add two artist groups.
      const grouped = db.prepare(`WITH grouped AS MATERIALIZED (${groupSql}),
        pages AS (SELECT (count(*) - 1) / ${PAGE_SIZE} + 1 AS n FROM grouped)
        SELECT key, label, count, (SELECT n FROM pages) AS pages FROM grouped
        ORDER BY ${group.order || 'count DESC, label, key'} LIMIT ${PAGE_SIZE}
        OFFSET (min(?, (SELECT n FROM pages)) - 1) * ${PAGE_SIZE}`).all(...bindings, filters.page);
      totalPages = grouped[0].pages;
      groups = grouped.map(({ key, label, count }) => ({ key, label, count }));
    } else if (matched) {
      rows = db.prepare(`SELECT stable_id AS stableId, created_at AS createdAt, song_name AS songName,
        artist, category_name AS categoryName, tags, request_price AS requestPrice, in_library AS inLibrary,
        requester_name AS requesterName, request_method AS requestMethod, is_sc AS isSc
        ${source} ORDER BY created_at DESC, stable_id DESC LIMIT ? OFFSET ?`).all(...bindings, PAGE_SIZE, offset)
        .map(row => ({ ...row, inLibrary: row.inLibrary === null ? null : Boolean(row.inLibrary),
          isSc: row.isSc === null ? null : Boolean(row.isSc) }));
    }
    return { ...result, rows, groups, page: Math.min(filters.page, totalPages), pageSize: PAGE_SIZE, totalPages };
  }

  return (scope, filters) => {
    try {
      return readStatistics(scope, filters);
    } finally {
      text.clear();
    }
  };
}

module.exports = { createSongStatisticsQueryStore };
