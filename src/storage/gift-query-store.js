'use strict';

const { canonicalGiftId, canonicalGiftText } = require('../shared/processed-gift-contract');
const { createGiftHistoryChanges } = require('./gift-history-changes');
const { createGiftAggregateChanges } = require('./gift-aggregate-changes');
const { retentionLedgerFilter, statisticsFilter, mergeSummaryStatistics, activeSnapshot } = require('./gift-retention-queries');
const { readLocalBlindArchives } = require('./gift-local-retention');
const { transaction } = require('./gift-retention-store');
const { localDetailStart, readDetailAvailability } = require('./gift-detail-coverage');

const registeredGiftSqlFunctions = new WeakSet();
const historyCountCaches = new WeakMap();
const MAX_HISTORY_COUNTS = 64;
const MAX_TOP_GIFTS = 50;
const MAX_TIME_SERIES_POINTS = 240;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const GIFT_METRICS_SQL = `
  COALESCE(SUM(g.events), 0) AS eventCount,
  COALESCE(SUM(g.itemCount), 0) AS itemCount,
  COALESCE(SUM(g.totalPriceCents), 0) AS totalPriceCents,
  COALESCE(SUM(CASE WHEN g.is_blind_box = 1 THEN g.events ELSE 0 END), 0)
    AS blindBoxEventCount,
  COALESCE(SUM(CASE
    WHEN g.is_blind_box = 1 AND NOT g.knownBoxCost THEN g.events
    ELSE 0
  END), 0) AS blindBoxUnknownCostEventCount,
  COALESCE(SUM(g.blindBoxPriceCents), 0) AS blindBoxPriceCents,
  COALESCE(SUM(CASE
    WHEN g.is_blind_box = 1 THEN g.totalPriceCents
    ELSE 0
  END), 0) AS blindBoxValueCents,
  COALESCE(SUM(CASE
    WHEN g.knownBoxCost THEN g.totalPriceCents - g.blindBoxPriceCents
    ELSE 0
  END), 0) AS blindProfitCents,
  MIN(g.unitPriceCents) AS validatedUnitPriceCents
`;
const HISTORY_SORT_EXPRESSIONS = Object.freeze({
  created_at: 'g.created_at',
  gift_name: 'canonicalGiftText(g.gift_name)',
  price: 'giftMoneyCents(g.total_price)',
  remarks: `CASE
    WHEN canonicalGiftText(g.gift_name) LIKE '%总督%'
      OR canonicalGiftId(g.gift_id) = 'guard-1' THEN 300000
    WHEN canonicalGiftText(g.gift_name) LIKE '%提督%'
      OR canonicalGiftId(g.gift_id) = 'guard-2' THEN 200000
    WHEN canonicalGiftText(g.gift_name) LIKE '%舰长%'
      OR canonicalGiftId(g.gift_id) = 'guard-3' THEN 100000
    WHEN g.is_blind_box = 1 AND g.blind_box_price IS NOT NULL
      THEN giftMoneyCents(g.total_price) - giftMoneyCents(g.blind_box_price)
    WHEN g.is_blind_box = 1 THEN 0
    ELSE -99999900
  END`,
});

function createGiftQueryStore(giftDb) {
  if (!giftDb || typeof giftDb.prepare !== 'function') {
    throw new Error('giftDb is required to create GiftQueryStore.');
  }
  ensureGiftSqlFunctions(giftDb);
  const historyChanges = createGiftHistoryChanges(giftDb);
  const aggregateChanges = createGiftAggregateChanges(giftDb);

  function ledgerFilter(options, snapshot) {
    return retentionLedgerFilter(giftDb, options, buildLedgerFilter(options), { snapshot });
  }

  function resetSprint({ sourceScope, updatedAt }) {
    const scope = normalizeSourceScope(sourceScope);
    return transaction(giftDb, () => {
      const carry = sourceScope?.kind === 'source' ? giftDb.prepare('SELECT event_count FROM gift_sprint_carry WHERE source_id=?').get(sourceScope.sourceId) : null;
      if (carry) giftDb.prepare('DELETE FROM gift_sprint_carry WHERE source_id=?').run(sourceScope.sourceId);
      return Number(carry?.event_count || 0) + giftDb
      .prepare(
        `
        UPDATE gift_events SET counted_in_sprint = 0, updated_at = ?
        WHERE counted_in_sprint = 1
          AND ${scope.sql}
      `,
      )
      .run(updatedAt, ...scope.params).changes;
    });
  }

  function listRecent({ sourceScope, limit }) {
    const scope = normalizeSourceScope(sourceScope);
    const filter = {
      sql: `g.status = 'active' AND g.total_price > 0
        AND g.detection_status = 'final' AND ${scope.sql}`,
      params: scope.params,
    };
    if (scope.params.length === 1) {
      retentionLedgerFilter(giftDb, { sourceId: scope.params[0] }, filter);
    } else {
      filter.sql += ' AND g.gift_stats_eligible = 1';
    }
    return giftDb
      .prepare(
        `
        SELECT g.* FROM gift_events g
        WHERE ${filter.sql}
        ORDER BY datetime(g.created_at, 'subsec') DESC, g.id DESC
        LIMIT ?
      `,
      )
      .all(...filter.params, limit);
  }

  function listHistoryRows({
    sourceId,
    eventIds,
    query,
    rangeStart,
    rangeEnd,
    userQuery,
    giftQuery,
    amountAbove,
    asOf,
    cursor,
    limit,
    sortField = 'created_at',
    sortDirection = 'desc',
  }, snapshot = activeSnapshot(giftDb, sourceId)) {
    const sort = normalizeHistorySort(sortField, sortDirection);
    const filterOptions = {
      sourceId,
      eventIds,
      query,
      rangeStart,
      rangeEnd,
      userQuery,
      giftQuery,
      amountAbove,
      asOf,
      cursor: sort.field === 'created_at' ? null : cursor,
      sortField: sort.field,
      sortDirection: sort.direction,
    };
    const filter = ledgerFilter(filterOptions, snapshot);
    if (cursor && sort.field === 'created_at') {
      const sameTime = giftDb
        .prepare(
          `
        SELECT g.*, g.created_at AS history_sort_value
        FROM gift_events g
        WHERE ${filter.sql} AND g.created_at = ? AND g.id < ?
        ORDER BY g.id DESC LIMIT ?
      `,
        )
        .all(...filter.params, cursor.sortValue, cursor.id, limit);
      if (sameTime.length === limit) return sameTime;
      const nextFilter = ledgerFilter({ ...filterOptions, timeCursor: cursor }, snapshot);
      const remaining = giftDb
        .prepare(
          `
        SELECT g.*, g.created_at AS history_sort_value
        FROM gift_events g
        WHERE ${nextFilter.sql}
        ORDER BY g.created_at ${sort.sqlDirection}, g.id DESC LIMIT ?
      `,
        )
        .all(...nextFilter.params, limit - sameTime.length);
      return [...sameTime, ...remaining];
    }
    return giftDb
      .prepare(
        `
        SELECT g.*, ${sort.expression} AS history_sort_value
        FROM gift_events g
        WHERE ${filter.sql}
        ORDER BY ${sort.expression} ${sort.sqlDirection}, g.id DESC
        LIMIT ?
      `,
      )
      .all(...filter.params, limit);
  }

  function countHistoryRows({
    sourceId,
    query,
    rangeStart,
    rangeEnd,
    userQuery,
    giftQuery,
    amountAbove,
    asOf,
    sortField = 'created_at',
    sortDirection = 'desc',
  }, snapshot) {
    const sort = normalizeHistorySort(sortField, sortDirection);
    const filter = ledgerFilter({
      sourceId,
      query,
      rangeStart,
      rangeEnd,
      userQuery,
      giftQuery,
      amountAbove,
      asOf,
      sortField: sort.field,
      sortDirection: sort.direction,
    }, snapshot);
    const row = giftDb
      .prepare(
        `
        SELECT COUNT(*) AS count
        FROM gift_events g
        WHERE ${filter.sql}
      `,
      )
      .get(...filter.params);
    return Number(row?.count || 0);
  }

  function readHistoryPage(options) {
    if (options.conditional) historyChanges.initialize();
    let nextCache;
    let historySnapshot;
    const page = withReadTransaction(giftDb, () => {
      // Read the version inside the same snapshot as COUNT and both page segments.
      // total_changes covers this connection (including rolled-back writes), while
      // data_version covers commits from other connections. asOf alone is not a snapshot.
      const schemaVersion = giftDb.prepare('PRAGMA schema_version').get().schema_version;
      const changes = giftDb.prepare('SELECT total_changes() AS value').get().value;
      const dataVersion = giftDb.prepare('PRAGMA data_version').get().data_version;
      const stamp = `${changes}:${dataVersion}:${schemaVersion}`;
      const retention = activeSnapshot(giftDb, options.sourceId);
      let contentRevision;
      if (options.conditional) {
        // Use the same indexed visibility filter: omitting status/final would
        // sort the entire source just to check its latest visible timestamp.
        const boundary = listHistoryRows({ ...options, cursor: null,
          sortField: 'created_at', sortDirection: 'desc', limit: 1 }, retention)[0]?.created_at;
        historySnapshot = historyChanges.read(options, {
          dataVersion, schemaVersion, boundary, retention,
        });
        contentRevision = historySnapshot.contentRevision;
        if (!options.cursor && options.contentRevision === contentRevision) {
          return { contentRevision, unchanged: true };
        }
        if (options.delta && !options.cursor) {
          const previous = historyChanges.base(options.contentRevision, historySnapshot);
          const delta = previous && readHistoryDelta(options, previous, historySnapshot, retention);
          if (delta) return { ...delta, contentRevision };
        }
      }
      const previous = historyCountCaches.get(giftDb);
      const counts = previous?.stamp === stamp ? new Map(previous.counts) : new Map();
      const filter = ledgerFilter({ ...options, cursor: null }, retention);
      const key = JSON.stringify([filter.sql, filter.params]);
      const total = counts.has(key) ? counts.get(key) : countHistoryRows(options, retention);
      counts.delete(key);
      counts.set(key, total);
      if (counts.size > MAX_HISTORY_COUNTS) counts.delete(counts.keys().next().value);
      nextCache = { stamp, counts };
      return {
        total, rows: listHistoryRows(options, retention),
        retention: readDetailAvailability(giftDb, options.sourceId, retention, options),
        ...(contentRevision ? { contentRevision } : {}),
      };
    });
    // A failed read transaction must never publish a cached count.
    if (nextCache) historyCountCaches.set(giftDb, nextCache);
    if (historySnapshot) historyChanges.remember(historySnapshot);
    return page;
  }

  function readHistoryDelta(options, previous, current, retention) {
    const limit = options.limit - 1;
    const ids = new Set(historyChanges.changedIds(previous, limit + 1));
    if (ids.size > limit) return null;
    if (previous.upper < current.upper) {
      const newlyVisible = listHistoryRows({ ...options,
        rangeStart: options.rangeStart > previous.upper ? options.rangeStart : previous.upper }, retention);
      for (const row of newlyVisible) ids.add(row.id);
      if (ids.size > limit) return null;
    }
    const serializedIds = JSON.stringify([...ids]);
    // Drive these lookups by the bounded IDs, not the full source/time index.
    const identities = giftDb.prepare(`SELECT g.platform_id FROM json_each(?) changed
      CROSS JOIN gift_events g ON g.id=changed.value WHERE g.source_id=?`).all(serializedIds, options.sourceId);
    const filter = ledgerFilter(options, retention);
    const rows = giftDb.prepare(`SELECT g.* FROM json_each(?) changed
      CROSS JOIN gift_events g ON g.id=changed.value WHERE ${filter.sql}
      ORDER BY g.created_at ASC, g.id DESC`).all(serializedIds, ...filter.params);
    return { delta: true, rows, removedPlatformIds: identities.map((row) => row.platform_id) };
  }

  function readStatistics({ sourceId, query, rangeStart, asOf, range }) {
    return withReadTransaction(giftDb, () => {
      const options = { sourceId, query, rangeStart, asOf, range };
      const filter = buildLedgerFilter(options);
      const plan = statisticsFilter(giftDb, options, filter);
      const bucketExpression = range === 'all'
        ? "strftime('%Y-%m', g.created_at, '+8 hours')"
        : "strftime('%Y-%m-%d', g.created_at, '+8 hours')";
      // Keep known and unknown box costs separate so all three views can reuse these sums.
      const rows = giftDb.prepare(`
        WITH matching_gifts AS MATERIALIZED (
          SELECT g.gift_id, g.gift_name, ${bucketExpression} AS bucketKey, g.is_blind_box,
            (g.is_blind_box = 1 AND g.blind_box_price IS NOT NULL) AS knownBoxCost,
            COUNT(*) AS events, SUM(giftQuantity(g.num)) AS itemCount,
            SUM(giftMoneyCents(g.total_price)) AS totalPriceCents, MIN(giftMoneyCents(g.unit_price)) AS unitPriceCents,
            SUM(CASE WHEN g.is_blind_box = 1 AND g.blind_box_price IS NOT NULL
              THEN giftMoneyCents(g.blind_box_price) ELSE 0 END) AS blindBoxPriceCents
          FROM gift_events g WHERE ${filter.sql}
          GROUP BY g.gift_id, g.gift_name, bucketKey, g.is_blind_box, knownBoxCost
        )
        SELECT 'summary' AS resultType, NULL AS giftId, NULL AS giftName, NULL AS bucketKey,
          ${GIFT_METRICS_SQL} FROM matching_gifts g
        UNION ALL
        SELECT 'top', canonicalGiftId(g.gift_id), canonicalGiftText(g.gift_name), NULL,
          ${GIFT_METRICS_SQL} FROM matching_gifts g
          GROUP BY canonicalGiftId(g.gift_id), canonicalGiftText(g.gift_name)
        UNION ALL
        SELECT 'bucket', NULL, NULL, g.bucketKey,
          ${GIFT_METRICS_SQL} FROM matching_gifts g GROUP BY bucketKey
      `).all(...filter.params);
      let summaryRow;
      const topRows = [];
      const bucketRows = [];
      for (const row of rows) {
        const { resultType, bucketKey } = row;
        delete row.resultType;
        delete row.bucketKey;
        if (resultType !== 'top') {
          delete row.giftId;
          delete row.giftName;
        }
        if (resultType === 'summary') summaryRow = row;
        else if (resultType === 'top') topRows.push(row);
        else bucketRows.push({ bucketStart: shanghaiBucketStart(bucketKey), ...row });
      }
      bucketRows.sort((left, right) => compareText(left.bucketStart, right.bucketStart));
      const result = mergeSummaryStatistics(giftDb, options, plan, { summaryRow, topRows, bucketRows });
      result.topRows.sort(compareTopGifts);
      result.topRows = result.topRows.slice(0, MAX_TOP_GIFTS);
      result.bucketRows = result.bucketRows.slice(-MAX_TIME_SERIES_POINTS);
      return result;
    });
  }

  function readSprint(sourceScope) {
    const scope = normalizeSourceScope(sourceScope);
    const result = (
      giftDb
        .prepare(
          `
          SELECT
            COALESCE(SUM(total_price), 0) AS receivedRmb,
            COUNT(*) AS countedGiftCount
          FROM gift_events
          WHERE status = 'active' AND counted_in_sprint = 1
            AND detection_status = 'final' AND gift_stats_eligible = 1
            AND ${scope.sql}
        `,
        )
        .get(...scope.params) || {}
    );
    const carry = sourceScope?.kind === 'source' ? giftDb.prepare('SELECT * FROM gift_sprint_carry WHERE source_id=?').get(sourceScope.sourceId) : null;
    result.receivedRmb += (carry?.value_cents || 0) / 100;
    result.countedGiftCount += carry?.event_count || 0;
    return result;
  }

  function search({ sourceScope, from, to, limit }) {
    const scope = normalizeSourceScope(sourceScope);
    let sql = `
      SELECT * FROM gift_events
      WHERE status = 'active' AND total_price > 0
        AND detection_status = 'final' AND gift_stats_eligible = 1
        AND ${scope.sql}
    `;
    const params = [...scope.params];
    if (from) {
      sql += ' AND created_at >= ?';
      params.push(from);
    }
    if (to) {
      sql += ' AND created_at <= ?';
      params.push(to);
    }
    sql += ' ORDER BY datetime(created_at) DESC, id DESC LIMIT ?';
    params.push(limit);
    return giftDb.prepare(sql).all(...params);
  }

  function listBlindBoxRows({ sourceScope, from, to, boxName, includeBoxId = null, includeUnknownProfit = false }) {
    const scope = normalizeSourceScope(sourceScope);
    const filter = {
      sql: `g.status = 'active' AND g.detection_status = 'final'
        AND g.is_blind_box = 1 AND g.created_at >= ? AND g.created_at < ? AND ${scope.sql}`,
      params: [from, to, ...scope.params],
    };
    let detailStart = null;
    if (sourceScope?.kind === 'source') {
      const snapshot = activeSnapshot(giftDb, sourceScope.sourceId);
      detailStart = localDetailStart(snapshot);
      retentionLedgerFilter(giftDb, { sourceId: sourceScope.sourceId }, filter, { statistics: true, snapshot });
    } else {
      filter.sql += ' AND g.gift_stats_eligible = 1';
    }
    if (!includeUnknownProfit) filter.sql += ' AND g.blind_profit IS NOT NULL';
    if (boxName) {
      filter.sql += ' AND (g.blind_box_name = ? OR g.blind_box_id = ?)';
      filter.params.push(boxName, includeBoxId);
    }
    const sql = `SELECT g.id, g.gift_id, g.gift_name, g.user_name, g.uid, g.blind_box_viewer_key,
      g.blind_box_id, g.blind_box_name, g.blind_box_price,
      g.total_price, g.blind_profit, g.num, g.created_at, g.created_at < ? AS detail_expired
      FROM gift_events g WHERE ${filter.sql}
      ORDER BY datetime(g.created_at) DESC, g.id DESC`;
    return [...giftDb.prepare(sql).all(detailStart, ...filter.params), ...readLocalBlindArchives(giftDb, {
      sourceScope, from, to, boxName, includeBoxId, includeUnknownProfit,
    })];
  }

  return {
    getChangeToken: aggregateChanges.read,
    getRetention: (sourceId, options) => {
      const snapshot = activeSnapshot(giftDb, sourceId);
      return readDetailAvailability(giftDb, sourceId, snapshot, options);
    },
    listBlindBoxRows,
    readHistorySnapshot: (options) => withReadTransaction(giftDb, () => listHistoryRows(options)),
    readHistoryPage,
    getProjectionGeneration: (sourceId) =>
      Number(
        giftDb.prepare('SELECT projection_generation FROM gift_sync_state WHERE source_id = ?').get(sourceId)
          ?.projection_generation || 0,
      ),
    resetSprint,
    listRecent,
    listHistory: (options) => withReadTransaction(giftDb, () => listHistoryRows(options)),
    countHistory: (options) => countHistoryRows(options),
    readStatistics,
    readSprint,
    search,
  };
}

function normalizeSourceScope(sourceScope) {
  if (sourceScope?.kind === 'local') {
    return { sql: 'source_id IS NULL', params: [] };
  }
  if (sourceScope?.kind === 'source' && Number.isSafeInteger(sourceScope.sourceId) && sourceScope.sourceId >= 1) {
    return { sql: 'source_id = ?', params: [sourceScope.sourceId] };
  }
  return { sql: '1 = 0', params: [] };
}

function normalizeHistorySort(sortField, sortDirection) {
  const field = String(sortField || 'created_at');
  if (!Object.hasOwn(HISTORY_SORT_EXPRESSIONS, field)) {
    throw new Error('INVALID_GIFT_SORT_FIELD');
  }
  const direction = String(sortDirection || 'desc').toLowerCase();
  if (direction !== 'asc' && direction !== 'desc') {
    throw new Error('INVALID_GIFT_SORT_DIRECTION');
  }
  return {
    field,
    direction,
    expression: HISTORY_SORT_EXPRESSIONS[field],
    sqlDirection: direction.toUpperCase(),
  };
}

function buildLedgerFilter({
  sourceId,
  eventIds,
  query,
  rangeStart,
  rangeEnd,
  userQuery,
  giftQuery,
  amountAbove,
  asOf,
  cursor = null,
  timeCursor = null,
  sortField = 'created_at',
  sortDirection = 'desc',
}) {
  const sort = normalizeHistorySort(sortField, sortDirection);
  // One bound per direction: duplicate upper bounds can make SQLite start at
  // asOf instead of the deeper cursor, even when EXPLAIN reports an index search.
  let upperBound = rangeEnd && rangeEnd < asOf ? rangeEnd : asOf;
  let lowerBound = rangeStart;
  let lowerExclusive = false;
  if (timeCursor) {
    if (sort.direction === 'desc') {
      if (timeCursor.sortValue < upperBound) upperBound = timeCursor.sortValue;
    } else if (!lowerBound || timeCursor.sortValue >= lowerBound) {
      lowerBound = timeCursor.sortValue;
      lowerExclusive = true;
    }
  }
  const sql = [
    'g.source_id = ?',
    "g.detection_status = 'final'",
    "g.status = 'active'",
    'g.total_price > 0',
    'g.num >= 1',
    "(canonicalGiftText(g.gift_id) <> '' OR canonicalGiftText(g.gift_name) <> '')",
    'datetime(g.created_at) IS NOT NULL',
    'g.created_at < ?',
  ];
  const params = [sourceId, upperBound];
  if (amountAbove !== undefined && amountAbove !== null) {
    sql.push('giftMoneyCents(g.total_price) > ?');
    params.push(Math.round(amountAbove * 100));
  }
  if (eventIds) {
    sql.push("g.platform_id IN (SELECT 'lira-server:' || value FROM json_each(?))");
    params.push(JSON.stringify(eventIds));
  }
  for (const [column, value] of [
    ['user_name', userQuery],
    ['gift_name', giftQuery],
  ]) {
    if (!value) continue;
    sql.push(`instr(canonicalGiftText(g.${column}), ?) > 0`);
    params.push(value);
  }
  if (lowerBound) {
    sql.push(`g.created_at ${lowerExclusive ? '>' : '>='} ?`);
    params.push(lowerBound);
  }
  if (query) {
    sql.push('(instr(canonicalGiftText(g.gift_name), ?) > 0 OR instr(canonicalGiftText(g.blind_box_name), ?) > 0)');
    params.push(query, query);
  }
  if (cursor) {
    const operator = sort.direction === 'asc' ? '>' : '<';
    sql.push(`(${sort.expression} ${operator} ? OR (${sort.expression} = ? AND g.id < ?))`);
    params.push(cursor.sortValue, cursor.sortValue, cursor.id);
  }
  return { sql: sql.join('\n          AND '), params };
}

function ensureGiftSqlFunctions(giftDb) {
  if (registeredGiftSqlFunctions.has(giftDb)) return;
  giftDb.function('canonicalGiftId', { deterministic: true }, canonicalGiftId);
  giftDb.function('canonicalGiftText', { deterministic: true }, canonicalGiftText);
  giftDb.function('giftMoneyCents', { deterministic: true }, giftMoneyCents);
  giftDb.function('giftQuantity', { deterministic: true }, giftQuantity);
  registeredGiftSqlFunctions.add(giftDb);
}

function giftMoneyCents(value) {
  const amount = value;
  const scaled = amount * 100;
  const cents = Math.round(scaled);
  if (
    typeof amount !== 'number' ||
    !Number.isFinite(amount) ||
    amount < 0 ||
    !Number.isSafeInteger(cents) ||
    Math.abs(scaled - cents) > 1e-7
  ) {
    throw new Error('INVALID_GIFT_MONEY');
  }
  return Object.is(cents, -0) ? 0 : cents;
}

function giftQuantity(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('INVALID_GIFT_QUANTITY');
  }
  return value;
}

function compareTopGifts(left, right) {
  return (
    right.totalPriceCents - left.totalPriceCents ||
    compareText(left.giftName, right.giftName) ||
    compareText(left.giftId, right.giftId)
  );
}

function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function shanghaiBucketStart(bucketKey) {
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/u.exec(String(bucketKey || ''));
  if (!match) throw new Error('INVALID_GIFT_TIMESTAMP');
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3] || 1);
  return new Date(Date.UTC(year, month, day, 0, 0, 0, 0) - SHANGHAI_OFFSET_MS).toISOString();
}

function withReadTransaction(db, operation) {
  db.exec('BEGIN');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

module.exports = { createGiftQueryStore };
