'use strict';

const { cleanText, normalizePositiveInteger, normalizeMoney, normalizeSignedMoney } = require('../../shared/utils');
const { resolveGiftSourceScope } = require('./source-scope');
const { normalizeHistoryFilters } = require('./history-filters');

const BLIND_BOX_ANALYSIS_VIEWS = new Set(['users', 'boxes', 'records']);
const HEART_BOX_NAME = '心动盲盒';
const HEART_BOX_ID = '32251';
const RECORD_SORT_VALUES = {
  createdAt: (row) => row.created_at,
  profit: (row) => normalizeSignedMoney(row.blind_profit),
  cost: (row) => normalizeMoney(row.blind_box_price),
  value: (row) => normalizeMoney(row.total_price),
  num: (row) => normalizePositiveInteger(row.num) || 1,
};
const BLIND_BOX_ANALYSIS_SORTS = {
  users: new Set(['profit', 'boxCount', 'totalCost', 'totalValue', 'lastOpenedAt']),
  boxes: new Set(['profit', 'boxCount', 'viewerCount', 'totalCost', 'totalValue']),
  records: new Set(Object.keys(RECORD_SORT_VALUES)),
};
const statsCache = new WeakMap();
const analysisCache = new WeakMap();
const STATS_CACHE_FILTER_LIMIT = 2; // Management totals and heart-box overlays share the same ledger.

function getBlindBoxChangeToken(context, nowDate = new Date()) {
  const source = resolveGiftSourceScope(context);
  const revision = context.queryStore.getChangeToken?.('blindBox');
  const dayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const dayEnd = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1).getTime();
  return revision == null || source.kind === 'unavailable' ? null
    : JSON.stringify([source, revision, dayStart, dayEnd]);
}

function getBlindBoxStats(context, { boxName = '', top = -1, hideLoss = false, includeRecords = true } = {}) {
  if (!/^(?:-1|[0-9]|10)$/.test(String(top)) || ![true, false, '0', '1'].includes(hideLoss)
      || ![true, false, '0', '1'].includes(includeRecords)) {
    throw Object.assign(new Error('盲盒榜单参数无效。'), { code: 'INVALID_GIFT_STATS_OPTIONS' });
  }
  top = Number(top);
  hideLoss = hideLoss === true || hideLoss === '1';
  const project = (value) => {
    let perUser = top === 0 ? [] : value.perUser;
    if (hideLoss) perUser = perUser.filter((user) => user.totalProfit > 0);
    if (top > 0) perUser = perUser.slice(0, top);
    const projection = { ...value, perUser };
    if (includeRecords === false || includeRecords === '0') delete projection.records;
    return structuredClone(projection);
  };
  boxName = cleanText(boxName);
  const nowDate = new Date();
  const key = getBlindBoxChangeToken(context, nowDate);
  const cached = statsCache.get(context);
  const values = key !== null && cached?.key === key ? cached.values : new Map();
  if (values.has(boxName)) {
    const value = values.get(boxName);
    values.delete(boxName);
    values.set(boxName, value);
    return project(value);
  }
  const value = calculateBlindBoxStats(context, boxName, nowDate);
  if (key !== null) {
    values.set(boxName, value);
    if (values.size > STATS_CACHE_FILTER_LIMIT) values.delete(values.keys().next().value);
    statsCache.set(context, { key, values });
  }
  else statsCache.delete(context);
  return project(value);
}

function calculateBlindBoxStats(context, boxName, nowDate) {
  const heartBoxOnly = boxName === HEART_BOX_NAME;
  const { todayStart, query } = prepareBlindBoxQuery(context, { boxName, includeUnknownProfit: heartBoxOnly }, nowDate);
  const openings = context.queryStore.listBlindBoxRows({ ...query, includeBoxId: heartBoxOnly ? HEART_BOX_ID : null });
  const heartBoxProgress = heartBoxOnly ? summarizeHeartBoxProgress(openings) : null;
  const rows = heartBoxOnly ? openings.filter(row => row.blind_box_name === boxName && row.blind_profit !== null) : openings;
  if (rows.length === 0) {
    return {
      today: todayStart,
      summary: { boxCount: 0, totalCost: 0, totalValue: 0, totalProfit: 0 },
      perUser: [],
      heartBoxProgress,
    };
  }

  const userMap = new Map();
  const viewers = collectBlindBoxViewers(rows);
  let totalCost = 0;
  let totalValue = 0;
  let totalProfit = 0;
  for (const row of rows) {
    const key = blindBoxViewerKey(row);
    const cost = normalizeMoney(row.blind_box_price);
    const value = normalizeMoney(row.total_price);
    const profit = normalizeSignedMoney(row.blind_profit);
    const boxCount = normalizePositiveInteger(row.num) || 1;
    totalCost += cost;
    totalValue += value;
    totalProfit += profit;

    const entry = userMap.get(key) || {
      viewer: key,
      userName: viewers.get(key).label,
      uid: cleanText(row.uid),
      boxCount: 0,
      boxTypes: new Set(),
      totalCost: 0,
      totalValue: 0,
      totalProfit: 0,
      lastOpenedAt: row.created_at,
    };
    entry.boxCount += boxCount;
    if (row.blind_box_name) entry.boxTypes.add(cleanText(row.blind_box_name));
    entry.totalCost = normalizeMoney(entry.totalCost + cost);
    entry.totalValue = normalizeMoney(entry.totalValue + value);
    entry.totalProfit = normalizeSignedMoney(entry.totalProfit + profit);
    if (String(row.created_at) > String(entry.lastOpenedAt)) entry.lastOpenedAt = row.created_at;
    userMap.set(key, entry);
  }

  const perUser = Array.from(userMap.values())
    .map((entry) => ({
      userName: entry.userName,
      uid: entry.uid,
      viewer: entry.viewer,
      boxCount: entry.boxCount,
      boxTypeCount: entry.boxTypes.size,
      totalCost: entry.totalCost,
      totalValue: entry.totalValue,
      totalProfit: entry.totalProfit,
      lastOpenedAt: entry.lastOpenedAt,
    }))
    .sort((a, b) => b.totalProfit - a.totalProfit);

  const records = rows.filter(isBlindBoxDetail).slice(0, 500).map((row) => ({
    id: row.id,
    user_name: (row.user_name || '观众').trim(),
    uid: (row.uid || '').trim(),
    blind_box_name: row.blind_box_name || '',
    cost: normalizeMoney(row.blind_box_price),
    value: normalizeMoney(row.total_price),
    profit: normalizeSignedMoney(row.blind_profit),
    num: row.num || 1,
    created_at: row.created_at,
  }));

  return {
    today: todayStart,
    summary: {
      boxCount: rows.reduce((sum, row) => sum + (normalizePositiveInteger(row.num) || 1), 0),
      totalCost: normalizeMoney(totalCost),
      totalValue: normalizeMoney(totalValue),
      totalProfit: normalizeSignedMoney(totalProfit),
    },
    perUser,
    records,
    heartBoxProgress,
  };
}

function isBlindBoxDetail(row) {
  return !row.archived && !row.detail_expired;
}

function summarizeHeartBoxProgress(rows) {
  let totalDraws = 0;
  let openedSinceCastle = 0;
  let lastCastleDraws = null;
  let previousCastleDraws = null;
  const heartBoxes = rows
    .filter(row => row.blind_box_id ? String(row.blind_box_id) === HEART_BOX_ID : row.blind_box_name === HEART_BOX_NAME)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);
  for (const row of heartBoxes) {
    const count = normalizePositiveInteger(row.num) || 1;
    totalDraws += count;
    if (String(row.gift_id) === '32132') {
      const firstRoundDraws = openedSinceCastle + 1;
      if (count === 1) {
        previousCastleDraws = lastCastleDraws;
        lastCastleDraws = firstRoundDraws;
      } else {
        // Each castle after the first in this batch completes a one-draw round.
        previousCastleDraws = count === 2 ? firstRoundDraws : 1;
        lastCastleDraws = 1;
      }
      openedSinceCastle = 0;
    } else {
      openedSinceCastle += count;
    }
  }
  return { totalDraws, openedSinceCastle, lastCastleDraws, previousCastleDraws };
}

function getBlindBoxAnalysis(context, options = {}) {
  const view = BLIND_BOX_ANALYSIS_VIEWS.has(options.view) ? options.view : 'users';
  const defaultSort = view === 'records' ? 'createdAt' : 'profit';
  const sort = BLIND_BOX_ANALYSIS_SORTS[view].has(options.sort) ? options.sort : defaultSort;
  const direction = options.direction === 'asc' ? 'asc' : 'desc';
  const limit = Math.min(100, Math.max(1, Number.parseInt(options.limit, 10) || 25));
  const requestedPage = Math.max(1, Number.parseInt(options.page, 10) || 1);
  let viewer = cleanText(options.viewer);
  const box = cleanText(options.box);
  const nowDate = new Date();
  const { todayStart, dateRange, query } = prepareBlindBoxQuery(context, options, nowDate);
  const token = getBlindBoxChangeToken(context, nowDate);
  const key = token === null ? null
    : JSON.stringify([token, query, view, sort, direction, limit, requestedPage, viewer, box]);
  const cached = analysisCache.get(context);
  if (key !== null && cached?.key === key) return structuredClone(cached.value);
  const rows = context.queryStore.listBlindBoxRows(query);

  const viewerMap = collectBlindBoxViewers(rows);
  // A name filter can be open while reconciliation resolves its last historical row.
  if (viewer.startsWith('name:') && !viewerMap.has(viewer)) {
    const name = viewer.slice(5);
    const matches = new Set(rows.filter(row => cleanText(row.user_name) === name).map(blindBoxViewerKey));
    if (matches.size === 1) [viewer] = matches;
  }
  const boxes = new Set();
  for (const row of rows) {
    if (row.blind_box_name) boxes.add(cleanText(row.blind_box_name));
  }

  const filteredRows = rows.filter((row) => {
    if (viewer && blindBoxViewerKey(row) !== viewer) return false;
    if (box && cleanText(row.blind_box_name) !== box) return false;
    return true;
  });
  const summary = summarizeBlindBoxRows(filteredRows);
  const allItems = buildBlindBoxAnalysisItems(filteredRows, view, sort, viewerMap);
  sortBlindBoxAnalysisItems(allItems, sort, direction);
  const total = allItems.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(requestedPage, totalPages);
  const start = (page - 1) * limit;
  const pageItems = allItems.slice(start, start + limit);

  const value = {
    today: todayStart,
    dateRange,
    summary,
    filters: {
      viewers: Array.from(viewerMap, ([value, { label }]) => ({ value, label }))
        .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN')),
      boxes: Array.from(boxes).sort((a, b) => a.localeCompare(b, 'zh-CN')),
      selectedViewer: viewer,
      selectedBox: box,
    },
    view,
    sort,
    direction,
    items: view === 'records' ? pageItems.map(projectBlindBoxRecord) : pageItems,
    ...(filteredRows.some((row) => row.archived) ? {
      hasArchivedDetails: true,
      archiveTimeZones: [...new Set(filteredRows.filter(row => row.archived).map(row => row.archiveTimeZone))],
      hasArchivedTimezoneMismatch: filteredRows.some(row => row.archivedTimezoneMismatch),
      archivePrecision: 'day',
    } : {}),
    pagination: { page, limit, total, totalPages },
  };
  // Keep only the latest page response; raw ledger rows are never retained.
  if (key !== null) {
    analysisCache.set(context, { key, value });
    return structuredClone(value);
  }
  analysisCache.delete(context);
  return value;
}

function prepareBlindBoxQuery(context, { boxName = '', startDate = '', endDate = '', includeUnknownProfit = false } = {}, nowDate = new Date()) {
  normalizeHistoryFilters({ startDate, endDate });
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).toISOString();
  const today = [
    nowDate.getFullYear(),
    String(nowDate.getMonth() + 1).padStart(2, '0'),
    String(nowDate.getDate()).padStart(2, '0'),
  ].join('-');
  const dateRange = { startDate: startDate || endDate || today, endDate: endDate || startDate || today };
  const from = new Date(`${dateRange.startDate}T00:00:00`).toISOString();
  const end = new Date(`${dateRange.endDate}T00:00:00`);
  end.setDate(end.getDate() + 1);
  return {
    todayStart,
    dateRange,
    query: {
      sourceScope: resolveGiftSourceScope(context),
      from,
      to: end.toISOString(),
      boxName: cleanText(boxName),
      includeUnknownProfit,
    },
  };
}

function blindBoxViewerKey(row) {
  if (row.blind_box_viewer_key) return `viewer:${row.blind_box_viewer_key}`;
  const uid = cleanText(row.uid);
  return /^[1-9]\d{0,24}$/.test(uid) ? `uid:${uid}` : `name:${cleanText(row.user_name) || '观众'}`;
}

function collectBlindBoxViewers(rows) {
  const viewers = new Map();
  for (const row of rows) {
    const key = blindBoxViewerKey(row);
    const previous = viewers.get(key);
    const time = Date.parse(row.created_at);
    const id = row.id ?? 0;
    if (!previous || time > previous.time || (time === previous.time && id > previous.id)) {
      viewers.set(key, { label: cleanText(row.user_name) || '观众', time, id });
    }
  }
  return viewers;
}

function summarizeBlindBoxRows(rows) {
  const result = { boxCount: 0, totalCost: 0, totalValue: 0, totalProfit: 0 };
  for (const row of rows) {
    result.boxCount += normalizePositiveInteger(row.num) || 1;
    result.totalCost += normalizeMoney(row.blind_box_price);
    result.totalValue += normalizeMoney(row.total_price);
    result.totalProfit += normalizeSignedMoney(row.blind_profit);
  }
  result.totalCost = normalizeMoney(result.totalCost);
  result.totalValue = normalizeMoney(result.totalValue);
  result.totalProfit = normalizeSignedMoney(result.totalProfit);
  return result;
}

function projectBlindBoxRecord({ row, userName }) {
  return {
    id: Number(row.id),
    giftName: cleanText(row.gift_name) || '未知礼物',
    userName,
    uid: cleanText(row.uid),
    boxName: cleanText(row.blind_box_name) || '未知盲盒',
    num: RECORD_SORT_VALUES.num(row),
    cost: RECORD_SORT_VALUES.cost(row),
    value: RECORD_SORT_VALUES.value(row),
    profit: RECORD_SORT_VALUES.profit(row),
    createdAt: row.created_at,
  };
}

function buildBlindBoxAnalysisItems(rows, view, sort, viewerMap) {
  if (view === 'records') {
    const sortValue = RECORD_SORT_VALUES[sort];
    return rows.filter(isBlindBoxDetail).map((row) => ({
      row,
      [sort]: sortValue(row),
      userName: cleanText(row.user_name) || '观众',
    }));
  }

  const groups = new Map();
  for (const row of rows) {
    const viewer = blindBoxViewerKey(row);
    const boxName = cleanText(row.blind_box_name) || '未知盲盒';
    const key = view === 'users' ? viewer : boxName;
    const entry =
      groups.get(key) ||
      (view === 'users'
        ? {
            viewer,
            userName: viewerMap.get(viewer).label,
            boxCount: 0,
            boxTypeCount: 0,
            totalCost: 0,
            totalValue: 0,
            profit: 0,
            lastOpenedAt: row.created_at,
            boxTypes: new Set(),
          }
        : {
            boxName,
            boxCount: 0,
            viewerCount: 0,
            totalCost: 0,
            totalValue: 0,
            profit: 0,
            viewers: new Set(),
          });
    entry.boxCount += normalizePositiveInteger(row.num) || 1;
    entry.totalCost += normalizeMoney(row.blind_box_price);
    entry.totalValue += normalizeMoney(row.total_price);
    entry.profit += normalizeSignedMoney(row.blind_profit);
    if (view === 'users') {
      entry.boxTypes.add(boxName);
      if (String(row.created_at) > String(entry.lastOpenedAt)) entry.lastOpenedAt = row.created_at;
    } else {
      entry.viewers.add(viewer);
    }
    groups.set(key, entry);
  }

  return Array.from(groups.values()).map((entry) => {
    entry.totalCost = normalizeMoney(entry.totalCost);
    entry.totalValue = normalizeMoney(entry.totalValue);
    entry.profit = normalizeSignedMoney(entry.profit);
    if (view === 'users') {
      entry.boxTypeCount = entry.boxTypes.size;
      delete entry.boxTypes;
    } else {
      entry.viewerCount = entry.viewers.size;
      delete entry.viewers;
    }
    return entry;
  });
}

function sortBlindBoxAnalysisItems(items, sortField, direction) {
  const multiplier = direction === 'asc' ? 1 : -1;
  items.sort((a, b) => {
    const left = a[sortField];
    const right = b[sortField];
    const difference =
      typeof left === 'number' ? left - right : String(left || '').localeCompare(String(right || ''), 'zh-CN');
    if (difference !== 0) return difference * multiplier;
    return String(a.userName || a.boxName || a.id).localeCompare(String(b.userName || b.boxName || b.id), 'zh-CN');
  });
}

module.exports = {
  getBlindBoxChangeToken,
  getBlindBoxStats,
  getBlindBoxAnalysis,
};
