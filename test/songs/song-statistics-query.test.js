'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { migrateTestSongDb } = require('../helpers/song-database');
const { invokeQueryRoute } = require('../helpers/route-invoke');
const { routes } = require('../../src/server/routes/queue-routes');
const { deleteSongStatisticsRows } = require('../../src/storage/song-request-statistics');
const { createSongStatisticsQueryStore } = require('../../src/storage/song-statistics-query-store');
const { normalizeSongStatisticsFilters } = require('../../src/music/song-statistics-filters');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migrateTestSongDb(db);
  const tracking = db.prepare('UPDATE song_request_statistics_meta SET complete_since = ? WHERE id = 1');
  tracking.run('2026-12-10T15:30:00.000Z'); // 北京时间 12 月 10 日 23:30
  const read = createSongStatisticsQueryStore(db);
  const now = Date.parse('2026-12-11T18:00:00+08:00');
  function add(values) {
    const row = { owner_scope: 'account-a', created_at: '2026-12-11T08:00:00.000Z',
      song_name: '南風', artist: '青 / 蓝', category_name: '流行 / 民谣', tags: '合唱、Live',
      name_initial: 'N', request_price: '舰长；30元SC', in_library: 1,
      requester_uid: '11', identity_type: 'uid', requester_name: '小鱼', request_method: 'random',
      is_sc: 1, is_host: 0, legacy: 0, ...values };
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO song_request_statistics (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
      .run(...Object.values(row));
  }
  return { db, add, tracking, query: (options = {}) => read('account-a', normalizeSongStatisticsFilters(options, now)) };
}

function rankedSong(groups, songName, artist, count, viewerCount) {
  const label = artist ? `${songName} · ${artist}` : songName;
  const { key } = groups.find(group => group.label === label);
  return { key, label, songName, artist, count, viewerCount };
}

test('组合筛选、分组与排行明细保留本账号累计，合唱与同名观众不重算', t => {
  const { add, query } = fixture(t);
  add({ stable_id: 'a', category_name: '流行 / 民谣、流行', requester_name: '旧昵称' });
  add({ stable_id: 'b', identity_type: 'open_id', is_sc: 0 });
  add({ stable_id: 'c', song_name: '库外独唱', artist: '', in_library: 0, is_host: 1, is_sc: 0, request_method: 'manual' });
  add({ stable_id: 'd', owner_scope: 'account-b', legacy: 1, is_sc: null });
  add({ stable_id: 'e', artist: '青&青' });
  add({ stable_id: 'unverified', artist: '客座', identity_type: null, request_method: 'unknown' });
  const filtered = query({ tag: 'live', category: '民谣', q: '南风', method: 'random', insights: '1', facets: '1' });
  assert.equal(filtered.total, 5);
  assert.equal(filtered.matched, 3);
  assert.equal(filtered.songs, 2);
  assert.equal(filtered.viewers, 2);
  assert.equal(filtered.hasLegacy, false);
  assert.equal(filtered.facets.hasUnknownChannel, false);
  assert.equal(filtered.rows.find(row => row.isSc).requestPrice, '舰长；30元SC');
  assert.deepEqual(filtered.insights.channels, { sc: 2, nonSc: 1, unknown: 0 });
  assert.deepEqual(filtered.insights.categories, [{ label: '民谣', count: 3 }, { label: '流行', count: 3 }]);
  const songGroups = query({ group: 'song' }).groups;
  const { songs, artists } = filtered.insights.rankings;
  assert.deepEqual(songs, [
    rankedSong(songGroups, '南風', '青 / 蓝', 2, 2), rankedSong(songGroups, '南風', '青&青', 1, 1),
  ]);
  assert.deepEqual(artists, [{ key: '青', label: '青', count: 3 }, { key: '蓝', label: '蓝', count: 2 }]);
  const duet = query({ rank: 'song', rankKey: songs[0].key, group: 'user' });
  assert.deepEqual(duet.groups, []);
  assert.deepEqual(duet.rows.map(row => row.stableId), ['b', 'a']);
  const { groups: users, insights } = query({ group: 'user', insights: '1' });
  assert.equal(new Set(users.map(row => row.key)).size, 4);
  assert.equal(new Set(users.map(row => row.label)).size, 4);
  const { viewers } = insights.rankings;
  assert.deepEqual(viewers.map(({ label, count }) => ({ label, count })), [
    { label: '小鱼 · UID 11', count: 2 }, { label: '小鱼 · 开放平台账号 ID 11', count: 1 },
  ]);
  assert.deepEqual(insights.audience, { once: { viewers: 1, requests: 1 }, repeat: { viewers: 1, requests: 2 } });
  const artistGroups = query({ group: 'artist' });
  const blue = artistGroups.groups.find(group => group.label === '蓝');
  assert.equal(blue.count, 2);
  assert.equal(artistGroups.matched, 5);
  const blueRequests = query({ group: 'artist', groupKey: blue.key, insights: '1' });
  assert.deepEqual(blueRequests.rows.map(row => row.stableId), ['b', 'a']);
  assert.deepEqual(blueRequests.insights.audience, { once: { viewers: 2, requests: 2 }, repeat: { viewers: 0, requests: 0 } });
  const byViewer = { rank: 'user', rankKey: viewers[0].key, group: 'artist' };
  const intersection = query({ ...byViewer, groupKey: blue.key, insights: '1' });
  assert.deepEqual(intersection.rows.map(row => row.stableId), ['a']);
  assert.partialDeepStrictEqual(intersection, { total: 5, matched: 1, insights: { channels: { sc: 1, nonSc: 0 } } });
  const absent = query({ library: 'out', group: 'artist' }).groups[0];
  const drilldown = query({ group: 'artist', groupKey: absent.key, insights: '1' });
  assert.equal(drilldown.rows[0].requestMethod, 'manual');
  assert.deepEqual(drilldown.insights.methods, [{ key: 'manual', count: 1 }]);
  assert.deepEqual(drilldown.insights.rankings, {
    songs: [rankedSong(songGroups, '库外独唱', '', 1, 0)], songsByViewers: [], artists: [], viewers: [],
  });
  const empty = query({ ...byViewer, groupKey: absent.key, page: 2 });
  assert.partialDeepStrictEqual(empty, { total: 5, matched: 0, page: 1, totalPages: 1 });
  assert.deepEqual(empty.rows, []);
  assert.deepEqual(empty.groups, []);
});

test('方式、歌库和渠道组内取并集、组间取交集，候选取本账号全部留存记录', async t => {
  const { add, query } = fixture(t);
  add({ stable_id: 'known', category_name: '流行 / 民谣、流行', tags: '合唱、Live、合唱' });
  add({ stable_id: 'unknown', request_method: 'manual', in_library: null, is_sc: null });
  add({ stable_id: 'outside', request_method: 'manual', in_library: 0, is_sc: 0, category_name: '摇滚', tags: 'Live、独唱' });
  add({ stable_id: 'other-method', request_method: 'number', in_library: null });
  add({ stable_id: 'foreign', owner_scope: 'account-b', in_library: null, legacy: 1, category_name: '古典', tags: 'Live、外语' });
  const context = { queue: { getSongStatistics: query } };
  const get = params => invokeQueryRoute(routes['GET /api/queue/song-statistics'], context, params);
  const { body: { data } } = await get(
    'method=random&method=manual&method=manual&library=unknown&library=in&library=unknown&tag=Live&insights=1&facets=1',
  );
  assert.deepEqual(data.rows.map(row => row.stableId), ['unknown', 'known']);
  assert.partialDeepStrictEqual(data, {
    total: 4, matched: 2, hasLegacy: false, insights: { channels: { sc: 1, nonSc: 0, unknown: 1 } },
  });
  assert.equal(data.insights.weekdayHours[4][16], data.matched);
  assert.deepEqual(data.facets.categories.toSorted(), ['摇滚', '民谣', '流行']);
  assert.deepEqual(data.facets.tags.toSorted(), ['Live', '合唱', '独唱']);
  assert.equal(query({ channel: 'sc', facets: '1' }).facets.hasUnknownChannel, true);
  assert.equal(query({ method: '', library: [] }).matched, 4);
  assert.deepEqual(query({ library: 'unknown' }).rows.map(row => row.stableId), ['unknown', 'other-method']);
  const channels = { sc: ['other-method', 'known'], nonSc: ['outside'], unknown: ['unknown'] };
  for (const [channel, ids] of Object.entries(channels)) {
    assert.deepEqual(query({ channel }).rows.map(row => row.stableId), ids, channel);
  }
  const selected = 'channel=sc&channel=unknown&method=manual&method=number&group=day';
  const { body: { data: grouped } } = await get(`${selected}&insights=1`);
  assert.deepEqual(grouped.groups.map(group => group.count), [2]);
  assert.deepEqual(grouped.insights.channels, { sc: 1, nonSc: 0, unknown: 1 });
  const { body: { data: details } } = await get(`${selected}&groupKey=${grouped.groups[0].key}`);
  assert.deepEqual(details.rows.map(row => row.stableId), ['unknown', 'other-method']);
  assert.deepEqual(query({ channel: ['sc', 'nonSc'] }).rows.map(row => row.stableId), ['outside', 'other-method', 'known']);
  for (const params of ['method=invalid&method=random', 'library=invalid&library=in', 'channel=sc,nonSc',
    'channel=invalid&channel=sc', 'facets=invalid', 'rank=user', 'rankKey=11', 'rank=day&rankKey=2026-12-11']) {
    await assert.rejects(get(params), { statusCode: 400 });
  }
});

test('北京时间跨午夜时自然日与滚动 24 小时选出各自的上板记录', t => {
  const { add, query } = fixture(t);
  add({ stable_id: 'yesterday', created_at: '2026-12-10T15:59:59.999Z' });
  add({ stable_id: 'today', created_at: '2026-12-10T16:00:00.000Z' });
  add({ stable_id: 'monday', created_at: '2026-12-06T16:00:00.000Z' });
  add({ stable_id: 'last-month', created_at: '2026-10-31T16:00:00.000Z' });
  const readPeriod = range => {
    const result = query({ range, insights: '1' });
    assert.equal(Object.hasOwn(result.insights.trend, 'comparison'), false, range);
    return result;
  };
  const today = readPeriod('today');
  assert.deepEqual(today.rows.map(row => row.stableId), ['today']);
  assert.equal(today.insights.trend.unit, 'hour');
  assert.equal(today.insights.trend.buckets.length, 19);
  assert.deepEqual(today.insights.trend.buckets[0], { key: '2026-12-11T00', count: 1 });
  assert.deepEqual(today.insights.trend.buckets.at(-1), { key: '2026-12-11T18', count: 0 });
  const rolling = readPeriod('24h');
  assert.equal(rolling.matched, 2);
  assert.deepEqual(rolling.insights.hours, [1, ...Array(22).fill(0), 1]);
  const all = readPeriod('all').insights;
  const weekdayHours = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const weekday of [0, 4, 6]) weekdayHours[weekday][0] = 1;
  weekdayHours[3][23] = 1;
  assert.deepEqual(all.hours, [3, ...Array(22).fill(0), 1]);
  assert.deepEqual(all.weekdayHours, weekdayHours);
  assert.deepEqual(rolling.insights.trend.buckets.filter(bucket => bucket.count), [
    { key: '2026-12-10T23', count: 1, partial: true }, { key: '2026-12-11T00', count: 1 },
  ]);
  assert.deepEqual(rolling.insights.trend.buckets[0], { key: '2026-12-10T18', count: 0, partial: true });
  assert.equal(rolling.insights.trend.buckets.at(-1).key, '2026-12-11T18');
  const lastMonth = readPeriod('lastMonth');
  assert.equal(lastMonth.rows[0].stableId, 'last-month');
  assert.equal(lastMonth.insights.trend.buckets.length, 30);
  assert.deepEqual(lastMonth.insights.trend.buckets[0], { key: '2026-11-01', count: 1, partial: true });
  assert.deepEqual(lastMonth.insights.trend.buckets.at(-1), { key: '2026-11-30', count: 0, partial: true });
  const noMatches = range => query({ range, channel: 'nonSc', insights: 'only' }).insights.trend;
  const beforeTracking = noMatches('lastMonth');
  assert.deepEqual(beforeTracking.buckets, []);
  assert.equal(beforeTracking.incomplete, true);
  const emptyToday = noMatches('today');
  assert.notEqual(emptyToday.incomplete, true);
  assert.deepEqual(emptyToday.buckets, []);
  assert.equal(readPeriod('month').insights.trend.buckets.at(-1).key, '2026-12-11');
  add({ stable_id: 'ahead-of-clock', created_at: '2026-12-19T16:00:00.000Z' });
  assert.deepEqual(readPeriod('month').insights.trend.buckets.at(-1), { key: '2026-12-20', count: 1 });
  assert.equal(query({ range: 'custom', from: '2026-12-10', to: '2026-12-10' }).rows[0].stableId, 'yesterday');
  assert.throws(() => query({ range: 'custom', from: '2026-02-30', to: '2026-03-10' }), { statusCode: 400 });
});

test('近 7、14、30 天按同一筛选比较上期，截止北京时间对应毫秒并区分覆盖不足', t => {
  const { db, add, query, tracking } = fixture(t);
  const monthStart = '2026-10-12T16:00:00.000Z'; // 近 30 天的上期从北京时间 10 月 13 日零点开始
  tracking.run(monthStart);
  add({ stable_id: 'month-start', created_at: monthStart });
  add({ stable_id: 'fortnight-start', created_at: '2026-11-13T16:00:00.000Z' });
  add({ stable_id: 'before-week', created_at: '2026-11-27T15:59:59.999Z' });
  add({ stable_id: 'week-start', created_at: '2026-11-27T16:00:00.000Z', request_method: 'named', in_library: null,
    artist: '客座 / 青', category_name: '民谣', tags: 'Live' });
  const cutoff = '2026-12-04T10:00:00.000Z'; // 对应本周五的北京时间 18:00
  add({ stable_id: 'week-cutoff', created_at: cutoff });
  add({ stable_id: 'after-cutoff', created_at: '2026-12-04T10:00:00.001Z' });
  for (const [id, mismatch] of Object.entries({
    owner: { owner_scope: 'account-b' }, method: { request_method: 'manual' }, library: { in_library: 0 },
    category: { category_name: '摇滚' }, tag: { tags: '独唱' }, search: { song_name: '北岸' }, group: { artist: '蓝' },
    channel: { is_sc: 0 },
  })) {
    add({ stable_id: id, created_at: cutoff, ...mismatch });
  }
  add({ stable_id: 'current-other-artist', artist: '蓝' });
  const filters = { q: '南风', method: ['random', 'named'], library: ['in', 'unknown'], category: '民谣',
    tag: 'live', channel: 'sc', group: 'artist', groupKey: '青', insights: 'only' };
  const trend = range => query({ ...filters, range }).insights.trend;
  const week = trend('7d');
  assert.deepEqual(week.buckets, []);
  assert.deepEqual(week.comparison, { days: 7, previousCount: 2 });
  assert.deepEqual(trend('14d').comparison, { days: 14, previousCount: 1 });
  assert.deepEqual(trend('30d').comparison, { days: 30, previousCount: 1 });

  tracking.run('2026-11-27T16:00:00.001Z');
  assert.deepEqual(trend('7d').comparison, { days: 7, previousCount: null });
  tracking.run('2026-11-27T16:00:00.000Z');
  deleteSongStatisticsRows(db, 'account-a', ['week-start', 'week-cutoff']);
  assert.deepEqual(trend('7d').comparison, { days: 7, previousCount: 0 });

  for (const options of [{ range: 'yesterday' }, { range: 'custom', from: '2026-12-05', to: '2026-12-11' }]) {
    assert.equal(Object.hasOwn(query({ ...options, insights: 'only' }).insights.trend, 'comparison'), false, options.range);
  }
});

test('全部筛选先统计再按稳定顺序翻页，末页仍可查到明细或分组', t => {
  const { db, add, query } = fixture(t);
  add({ stable_id: 'old-a', created_at: '2026-12-10T15:00:00.000Z', song_name: '旧随机', requester_uid: '1',
    is_sc: null, is_host: null, request_price: null, artist: '旧歌手 / 蓝', legacy: 1 });
  add({ stable_id: 'old-b', created_at: '2026-12-10T15:00:00.000Z', song_name: '库外歌', requester_uid: '3', artist: '旧歌手',
    is_sc: 0, in_library: 0 });
  for (let number = 3; number <= 102; number++) {
    add({ stable_id: `r${number}`, song_name: `曲目 ${number}`, requester_uid: String(number), request_price: '免费' });
  }
  const first = query();
  assert.equal(Object.hasOwn(first, 'insights'), false);
  assert.equal(Object.hasOwn(first, 'facets'), false);
  assert.equal(first.hasLegacy, true);
  assert.equal(first.pageSize, 100);
  assert.equal(first.rows.length, 100);
  assert.partialDeepStrictEqual(query({ method: 'manual' }), { matched: 0, total: 102, hasLegacy: true });
  const reads = t.mock.method(db, 'prepare');
  const second = query({ page: 2, insights: '1' });
  const pagedReads = reads.mock.callCount();
  reads.mock.resetCalls();
  const { total, matched, songs, viewers, trackingSince, hasLegacy, insights } = second;
  assert.deepEqual(query({ group: 'song', page: 2, insights: 'only' }),
    { total, matched, songs, viewers, trackingSince, hasLegacy, insights });
  assert.ok(reads.mock.callCount() < pagedReads, '仅分析应跳过明细与分组分页查询');
  reads.mock.restore();
  assert.equal(second.totalPages, 2);
  assert.equal(second.matched, 102);
  assert.equal(new Set([...first.rows, ...second.rows].map(row => row.stableId)).size, 102);
  assert.deepEqual(second.insights.channels, { sc: 100, nonSc: 1, unknown: 1 });
  assert.deepEqual(second.insights.prices, [{ label: '免费', count: 100 }]);
  assert.equal(second.insights.hours.reduce((sum, count) => sum + count, 0), second.matched);
  assert.equal(second.insights.hours[23], 2);
  assert.deepEqual(second.insights.audience, { once: { viewers: 99, requests: 99 }, repeat: { viewers: 1, requests: 2 } });
  const { artists } = second.insights.rankings;
  assert.deepEqual(artists.at(-1), { key: '旧歌手', label: '旧歌手', count: 2 });
  const artistPage = query({ group: 'artist', page: 99 });
  assert.partialDeepStrictEqual(artistPage, { page: 1, totalPages: 1 });
  assert.deepEqual(artistPage.groups, artists);
  const lastRankPage = query({ rank: 'artist', rankKey: artists[0].key, page: 99 });
  assert.partialDeepStrictEqual(lastRankPage, { matched: 101, page: 2, totalPages: 2 });
  assert.deepEqual(lastRankPage.rows.map(row => row.stableId), ['old-a']);
  assert.equal(query({ group: 'song' }).groups.length, 100);
  const lastGroups = query({ group: 'song', page: 2 }).groups;
  assert.equal(lastGroups.length, 2);
  const lastGroup = lastGroups.at(-1);
  assert.equal(query({ group: 'song', groupKey: lastGroup.key }).matched, 1);

  add({ stable_id: 'foreign', owner_scope: 'account-b' });
  deleteSongStatisticsRows(db, 'account-b', ['foreign']);
  deleteSongStatisticsRows(db, 'account-a', second.rows.map(row => row.stableId));
  const remaining = query({ page: 2, insights: '1' });
  assert.partialDeepStrictEqual(remaining, { total: 102, matched: 100, hasLegacy: false, songs: 100, viewers: 100, page: 1, totalPages: 1 });
  assert.deepEqual(remaining.insights.channels, { sc: 100, nonSc: 0, unknown: 0 });
  assert.equal(remaining.insights.hours[23], 0);
  assert.deepEqual(remaining.insights.audience, { once: { viewers: 100, requests: 100 }, repeat: { viewers: 0, requests: 0 } });
  assert.deepEqual(remaining.insights.rankings.artists, [{ key: '蓝', label: '蓝', count: 100 }, { key: '青', label: '青', count: 100 }]);
  assert.equal(deleteSongStatisticsRows(db, 'account-a', remaining.rows.map(row => row.stableId)), 100);
  const empty = query({ group: 'song', tag: 'Live', insights: '1', facets: '1' });
  assert.partialDeepStrictEqual(empty, { total: 102, matched: 0, songs: 0, viewers: 0 });
  assert.deepEqual(empty.facets, { categories: [], tags: [], hasUnknownChannel: false });
  assert.deepEqual(empty.groups, []);
  assert.deepEqual(empty.insights.trend.buckets, []);
  assert.deepEqual(empty.insights.hours, Array(24).fill(0));
  assert.deepEqual(empty.insights.weekdayHours, Array(7).fill(empty.insights.hours));
  assert.deepEqual(empty.insights.audience, { once: { viewers: 0, requests: 0 }, repeat: { viewers: 0, requests: 0 } });
  assert.deepEqual(empty.insights.rankings.songsByViewers, []);
});

test('长跨度趋势补齐月份，超长自选区间仍覆盖两端并保留每条记录', t => {
  const { add, query } = fixture(t);
  add({ stable_id: 'new-year', created_at: '2024-12-31T16:00:00.000Z' });
  add({ stable_id: 'recent' });
  add({ stable_id: 'unrelated', owner_scope: 'account-b', created_at: '2000-01-01T00:00:00.000Z' });
  const months = query({ insights: '1' }).insights.trend;
  assert.equal(months.unit, 'month');
  assert.equal(months.buckets.length, 24);
  assert.deepEqual(months.buckets[0], { key: '2025-01', count: 1, partial: true });
  assert.deepEqual(months.buckets[1], { key: '2025-02', count: 0, partial: true });
  assert.deepEqual(months.buckets.at(-1), { key: '2026-12', count: 1, partial: true });

  add({ stable_id: 'last-year', created_at: '9999-12-31T15:59:59.999Z' });
  const years = query({ range: 'custom', from: '0000-01-01', to: '9999-12-31', insights: '1' }).insights.trend;
  assert.equal(years.unit, 'year');
  assert.equal(years.step, 167);
  assert.equal(years.buckets.length, 60);
  assert.deepEqual(years.buckets[0], { key: '0000', count: 0, partial: true });
  assert.deepEqual(years.buckets.at(-1), { key: '9853', count: 1 });
  assert.equal(years.buckets.reduce((sum, bucket) => sum + bucket.count, 0), 3);
});

test('歌曲按次数和人数独立取前五，曲风、歌库标价和点歌方式采用上板值', t => {
  const { add, query } = fixture(t);
  const methods = ['named', 'number', 'manual', 'unknown', 'random', 'named'];
  for (const [i, label] of [...'FEDCBA'].entries()) {
    const request = { song_name: `曲 ${label}`, artist: label,
      requester_uid: label === 'A' ? '' : String(6 - i), requester_name: label };
    add({ stable_id: label, ...request,
      category_name: `共同 / ${label}`, request_price: `${label}；舰长`, request_method: methods[i] });
    add({ stable_id: `${label}-again`, ...request, identity_type: label === 'F' ? 'open_id' : 'uid',
      category_name: '', request_price: '' });
  }
  add({ stable_id: 'repeat', song_name: '曲 E', artist: 'E', requester_uid: '5', category_name: 'F', request_price: 'F；舰长' });
  add({ stable_id: 'unknown-library', category_name: '', in_library: null, request_price: '!未知归属' });
  add({ stable_id: 'blank-price', category_name: '', request_price: '\t\n　' });
  const { groups, insights } = query({ group: 'song', insights: '1' });
  const byCount = insights.rankings.songs.map(({ key, label, count, viewerCount }) => ({ key, label, count, viewerCount }));
  assert.deepEqual(byCount, groups.slice(0, 5).map(({ key, label, count }) => ({
    key, label, count, viewerCount: label === '曲 A · A' ? 0 : 1,
  })));
  assert.deepEqual(insights.rankings.songsByViewers, [
    rankedSong(groups, '曲 F', 'F', 2, 2), rankedSong(groups, '曲 E', 'E', 3, 1),
    rankedSong(groups, '南風', '青 / 蓝', 2, 1),
    ...['B', 'C'].map(label => rankedSong(groups, `曲 ${label}`, label, 2, 1)),
  ]);
  assert.deepEqual(insights.audience, { once: { viewers: 2, requests: 2 }, repeat: { viewers: 5, requests: 11 } });
  for (const [rank, group] of [['artists', 'artist'], ['viewers', 'user']]) {
    const topFive = query({ group }).groups.slice(0, 5).map(({ key, label, count }) => ({ key, label, count }));
    assert.deepEqual(insights.rankings[rank], topFive);
  }
  assert.deepEqual(insights.categories, [
    { label: '共同', count: 6 }, { label: 'F', count: 2 }, ...['A', 'B', 'C'].map(label => ({ label, count: 1 })),
  ]);
  assert.deepEqual(insights.prices, [
    { label: 'F；舰长', count: 2 }, ...['A', 'B', 'C', 'D'].map(label => ({ label: `${label}；舰长`, count: 1 })),
  ]);
  assert.deepEqual(Object.fromEntries(insights.methods.map(({ key, count }) => [key, count])), {
    named: 2, number: 1, manual: 1, unknown: 1, random: 10,
  });
});
