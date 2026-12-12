'use strict';

const { createPublicError } = require('../shared/public-error');

const SONG_STATISTICS_PAGE_SIZE = 50;
const DAY = 86_400_000;
const BEIJING_OFFSET = 8 * 3_600_000;

function validDayStart(value) {
  const midnight = Date.parse(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(midnight) ||
      new Date(midnight).toISOString().slice(0, 10) !== value) {
    throw createPublicError('请选择有效的起止日期。');
  }
  return midnight - BEIJING_OFFSET;
}

function dateBounds(options, now) {
  const range = options.range || 'all';
  if (range === 'all') return {};
  const today = Math.floor((now + BEIJING_OFFSET) / DAY) * DAY - BEIJING_OFFSET;
  let start;
  let end;
  let comparisonDays;
  if (range === 'custom') {
    start = validDayStart(options.from);
    end = validDayStart(options.to) + DAY;
    if (end <= start) throw createPublicError('结束日期须在开始日期当天或之后。');
  } else if (range === '24h') {
    start = now - DAY;
    end = now + 1;
  } else if (range === 'month' || range === 'lastMonth') {
    const date = new Date(today + BEIJING_OFFSET);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() - Number(range === 'lastMonth');
    start = Date.UTC(year, month, 1) - BEIJING_OFFSET;
    end = Date.UTC(year, month + 1, 1) - BEIJING_OFFSET;
  } else if (range === 'yesterday') {
    start = today - DAY;
    end = today;
  } else {
    const days = { today: 1, '7d': 7, '14d': 14, '30d': 30 };
    if (!Object.hasOwn(days, range)) throw createPublicError('日期范围无效。');
    end = today + DAY;
    start = end - days[range] * DAY;
    if (days[range] > 1) {
      comparisonDays = days[range];
      end = now + 1;
    }
  }
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString(), comparisonDays };
}

function normalizeChoices(input, allowed) {
  const values = Array.isArray(input) ? input : [input ?? ''];
  const choices = [...new Set(values.filter(value => value !== ''))];
  if (choices.some(value => !allowed.includes(value))) throw createPublicError('点歌统计筛选条件无效。');
  return choices;
}

function normalizeSongStatisticsFilters(options = {}, now = Date.now()) {
  const group = options.group || '';
  const methods = normalizeChoices(options.method, ['named', 'number', 'random', 'manual', 'unknown']);
  const libraries = normalizeChoices(options.library, ['in', 'out', 'unknown']);
  const channel = options.channel || '';
  const rank = options.rank || '';
  const insights = options.insights ?? '0';
  if (!['', 'day', 'user', 'artist', 'song', 'initial'].includes(group) ||
      !['', 'sc', 'nonSc', 'unknown'].includes(channel) ||
      !['', 'song', 'artist', 'user'].includes(rank) || Boolean(rank) !== Boolean(options.rankKey) ||
      !['0', '1'].includes(options.facets ?? '0') ||
      !['0', '1', 'only'].includes(insights) ||
      (options.groupKey != null && !group)) {
    throw createPublicError('点歌统计筛选条件无效。');
  }
  const page = Number(options.page || 1);
  if (!Number.isSafeInteger(page) || page < 1) throw createPublicError('页码无效。');
  return {
    ...dateBounds(options, now), group, groupKey: options.groupKey ?? null, methods, libraries, page,
    channel, rank, rankKey: options.rankKey, facets: options.facets === '1',
    insights: insights !== '0', insightsOnly: insights === 'only', asOf: now,
    query: (options.q || '').trim(), category: (options.category || '').trim(), tag: (options.tag || '').trim(),
  };
}

function normalizeSongStatisticsSelection(stableIds) {
  if (!Array.isArray(stableIds) || !stableIds.length || stableIds.length > SONG_STATISTICS_PAGE_SIZE) {
    throw createPublicError(`每次请选择 1 至 ${SONG_STATISTICS_PAGE_SIZE} 条点歌记录。`);
  }
  if (stableIds.some(id => typeof id !== 'string' || !id.trim())) {
    throw createPublicError('点歌记录标识无效，请刷新后重新选择。');
  }
  return [...new Set(stableIds)];
}

module.exports = { SONG_STATISTICS_PAGE_SIZE, normalizeSongStatisticsFilters, normalizeSongStatisticsSelection };
