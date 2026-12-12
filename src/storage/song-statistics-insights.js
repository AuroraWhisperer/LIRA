'use strict';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BEIJING_OFFSET = 8 * HOUR;
const MAX_BUCKETS = 60;
const BUCKET_FORMATS = {
  hour: { sql: '%Y-%m-%dT%H', length: 13 },
  day: { sql: '%Y-%m-%d', length: 10 },
  month: { sql: '%Y-%m', length: 7 },
  year: { sql: '%Y', length: 4 },
};

function trendPlan(filters, { firstAt, lastAt, trackingSince }) {
  const start = Date.parse(filters.start || firstAt);
  const rangeEnd = filters.end ? Date.parse(filters.end) - 1 : null;
  const hourly = rangeEnd !== null && rangeEnd - start <= DAY;
  if (!lastAt) return { unit: hourly ? 'hour' : 'day', keys: [], incomplete: start < trackingSince };
  const latest = Date.parse(lastAt);
  const end = rangeEnd === null ? latest : Math.min(rangeEnd, Math.max(filters.asOf, latest));
  // Shift to the Beijing clock so calendar arithmetic is independent of the desktop timezone.
  const first = new Date(start + BEIJING_OFFSET);
  const last = new Date(end + BEIJING_OFFSET);
  const firstYear = first.getUTCFullYear();
  const yearSpan = last.getUTCFullYear() - firstYear;
  const monthSpan = yearSpan * 12 + last.getUTCMonth() - first.getUTCMonth();
  let unit = 'year';
  if (hourly) unit = 'hour';
  else if (Math.floor(last / DAY) - Math.floor(first / DAY) < MAX_BUCKETS) unit = 'day';
  else if (monthSpan < MAX_BUCKETS) unit = 'month';

  const yearStep = unit === 'year' ? Math.ceil((yearSpan + 1) / MAX_BUCKETS) : 1;
  const format = BUCKET_FORMATS[unit];
  const calendarKey = `strftime('${format.sql}', created_at, '+8 hours')`;
  const sqlKey = yearStep === 1 ? calendarKey
    : `printf('%04d', ${firstYear} + (CAST(${calendarKey} AS INTEGER) - ${firstYear}) / ${yearStep} * ${yearStep})`;
  const cursor = first;
  cursor.setUTCHours(unit === 'hour' ? cursor.getUTCHours() : 0, 0, 0, 0);
  if (unit === 'month' || unit === 'year') cursor.setUTCDate(1);
  if (unit === 'year') cursor.setUTCMonth(0);
  const keys = [];
  while (cursor <= last) {
    const key = cursor.toISOString().slice(0, format.length);
    const startAt = cursor.getTime() - BEIJING_OFFSET;
    const partial = (filters.start ? Math.max(start, startAt) : startAt) < trackingSince;
    keys.push(partial ? { key, partial } : { key });
    if (unit === 'year') cursor.setUTCFullYear(cursor.getUTCFullYear() + yearStep);
    else if (unit === 'month') cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    else cursor.setTime(cursor.getTime() + (unit === 'hour' ? HOUR : DAY));
  }
  return { unit, yearStep, keys, sqlKey };
}

function readSongStatisticsInsights(db, source, args, filters, summary, song, viewer) {
  const { unit, yearStep, keys, sqlKey, incomplete } = trendPlan(filters, summary);
  const insights = {
    trend: { unit, buckets: [] },
    channels: { sc: 0, nonSc: 0, unknown: 0 },
    methods: [], categories: [], prices: [],
    rankings: { songs: [], songsByViewers: [], artists: [], viewers: [] },
    hours: Array(24).fill(0),
    weekdayHours: Array.from({ length: 7 }, () => Array(24).fill(0)),
    audience: { once: { viewers: 0, requests: 0 }, repeat: { viewers: 0, requests: 0 } },
  };
  if (!summary.matched) {
    if (incomplete) insights.trend.incomplete = true;
    return insights;
  }
  if (yearStep > 1) insights.trend.step = yearStep;

  const rows = db.prepare(`
    WITH matching AS MATERIALIZED (
      SELECT created_at, stable_id, is_sc, request_method, category_name, in_library, request_price,
        song_name, artist, ${viewer.key} AS viewer_key, requester_name, identity_type, requester_uid ${source}
    ), song_counts AS (
      SELECT ${song.key} AS song_key, ${song.label} AS label, count(*) AS count,
        count(DISTINCT viewer_key) AS viewer_count FROM matching GROUP BY song_key
    ), top_songs AS (
      SELECT * FROM song_counts ORDER BY count DESC, label, song_key LIMIT 5
    ), top_by_viewers AS (
      SELECT * FROM song_counts WHERE viewer_count > 0 ORDER BY viewer_count DESC, count DESC, label, song_key LIMIT 5
    ), signatures AS (
      SELECT artist, count(*) AS requests FROM matching GROUP BY artist
    ), top_artists AS (
      SELECT credits.value AS label, sum(requests) AS count
      FROM signatures JOIN json_each(song_stat_artists(artist)) AS credits
      WHERE credits.value <> ''
      GROUP BY credits.value ORDER BY count DESC, label LIMIT 5
    ), viewer_counts AS (
      SELECT viewer_key, ${viewer.label} AS label, count(*) AS count, max(created_at || stable_id) AS latest
      FROM matching WHERE viewer_key IS NOT NULL
      GROUP BY viewer_key
    ), top_viewers AS (
      SELECT viewer_key, label, count FROM viewer_counts ORDER BY count DESC, label, viewer_key LIMIT 5
    ), category_counts AS (
      SELECT category_name, count(*) AS requests FROM matching GROUP BY category_name
    ), top_categories AS (
      SELECT category.value AS label, sum(requests) AS count
      FROM category_counts JOIN json_each(song_stat_categories(category_name)) AS category
      GROUP BY category.value ORDER BY count DESC, label LIMIT 5
    ), top_prices AS (
      SELECT request_price AS label, count(*) AS count FROM matching
      WHERE in_library = 1 AND song_stat_has_price(request_price)
      GROUP BY request_price ORDER BY count DESC, label LIMIT 5
    )
    SELECT 'trend' AS kind, ${sqlKey} AS key, count(*) AS count, NULL AS extra FROM matching GROUP BY key
    UNION ALL SELECT 'channels', CASE is_sc WHEN 1 THEN 'sc' WHEN 0 THEN 'nonSc' ELSE 'unknown' END,
      count(*), NULL FROM matching GROUP BY is_sc
    UNION ALL SELECT 'methods', request_method, count(*), NULL FROM matching GROUP BY request_method
    UNION ALL SELECT 'weekdayHours', strftime('%w%H', created_at, '+8 hours') AS day_hour,
      count(*), NULL FROM matching GROUP BY day_hour
    UNION ALL SELECT 'songs', label, count, json_array(song_key, viewer_count) FROM top_songs
    UNION ALL SELECT 'songsByViewers', label, count, json_array(song_key, viewer_count) FROM top_by_viewers
    UNION ALL SELECT 'artists', label, count, NULL FROM top_artists
    UNION ALL SELECT 'viewers', label, count, viewer_key FROM top_viewers
    UNION ALL SELECT 'audience', CASE count WHEN 1 THEN 'once' ELSE 'repeat' END AS segment,
      count(*), sum(count) FROM viewer_counts GROUP BY segment
    UNION ALL SELECT 'categories', label, count, NULL FROM top_categories
    UNION ALL SELECT 'prices', label, count, NULL FROM top_prices
    ORDER BY kind, count DESC, key, extra`).all(...args);

  const trendCounts = new Map();
  for (const { kind, key, count, extra } of rows) {
    if (kind === 'trend') trendCounts.set(key, count);
    else if (kind === 'weekdayHours') {
      const day = (Number(key[0]) + 6) % 7; // SQLite Sunday = 0; the display week starts on Monday.
      const hour = Number(key.slice(1));
      insights.weekdayHours[day][hour] = count;
      insights.hours[hour] += count;
    } else if (kind === 'channels') insights.channels[key] = count;
    else if (kind === 'methods') insights.methods.push({ key, count });
    else if (kind === 'audience') insights.audience[key] = { viewers: count, requests: extra };
    else if (kind === 'songs' || kind === 'songsByViewers') {
      const [songKey, viewerCount] = JSON.parse(extra);
      const [songName, artist] = JSON.parse(songKey);
      insights.rankings[kind].push({ key: songKey, label: key, songName, artist, count, viewerCount });
    } else if (kind === 'viewers' || kind === 'artists') {
      insights.rankings[kind].push({ key: extra ?? key, label: key, count });
    } else insights[kind].push({ label: key, count });
  }
  // Stable sort keeps the count and label tie-breakers from the query.
  insights.rankings.songsByViewers.sort((a, b) => b.viewerCount - a.viewerCount);
  insights.trend.buckets = keys.map(bucket => ({ ...bucket, count: trendCounts.get(bucket.key) ?? 0 }));
  return insights;
}

module.exports = { readSongStatisticsInsights };
