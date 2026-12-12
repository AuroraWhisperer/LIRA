'use strict';

const MAX_PAGE_SIZE = 200;
const MAX_PAGE_TOKEN_LENGTH = 4096;
const MAX_EPOCH_LENGTH = 128;
const HISTORY_BOOTSTRAP_VERSION = 1;
const EVENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;
const EVENT_KEYS = Object.freeze(['eventId', 'cursor', 'phase', 'gift']);
const HISTORY_RECORD_KEYS = Object.freeze(['eventId', 'gift']);
const GIFT_KEYS = Object.freeze([
  'giftId',
  'giftName',
  'userName',
  'num',
  'unitPrice',
  'totalPrice',
  'coinType',
  'isBlindBox',
  'blindBoxId',
  'blindBoxName',
  'blindBoxPrice',
  'blindProfit',
  'createdAt',
]);
const HISTORY_PAGE_KEYS = Object.freeze([
  'ok',
  'events',
  'nextPageToken',
  'hasMore',
  'recoveryCursor',
  'syncEpoch',
  'historyBootstrapVersion',
]);
const LEGACY_PAGE_KEYS = Object.freeze(['ok', 'events', 'nextCursor', 'hasMore']);
const EVENT_PAGE_KEYS = Object.freeze([
  ...LEGACY_PAGE_KEYS,
  'historyBootstrapVersion',
  'syncEpoch',
  'earliestCursor',
  'latestCursor',
]);

function normalizeProcessedGiftEvent(input) {
  validateProcessedGiftEventWire(input, invalidEvent);
  return canonicalizeProcessedGiftEvent(input);
}

function canonicalizeProcessedGiftEvent(input) {
  if (!isPlainObject(input)) throw invalidEvent();
  const eventId = normalizeEventId(input.eventId, invalidEvent);
  const phase = String(input.phase || '').trim();
  if (phase !== 'progress' && phase !== 'final') throw invalidEvent();
  const cursor = input.cursor;
  if (
    (phase === 'progress' && cursor !== null && cursor !== undefined) ||
    (phase === 'final' && !isPositiveSafeInteger(cursor))
  ) {
    throw invalidEvent();
  }
  return Object.freeze({
    eventId,
    phase,
    cursor: phase === 'final' ? Number(cursor) : null,
    gift: canonicalizeGiftDisplay(input.gift, invalidEvent),
  });
}

function normalizeProcessedGiftPage(input, requestedViewerEvents = []) {
  if (isPlainObject(input) && Object.hasOwn(input, 'blindBoxViewers')) {
    const { blindBoxViewers, ...page } = input;
    if (!Array.isArray(blindBoxViewers) || blindBoxViewers.length > 64 ||
        blindBoxViewers.length !== requestedViewerEvents.length) throw invalidPage();
    const viewers = blindBoxViewers.map((item, index) => {
      if (!isPlainObject(item) || !hasExactKeys(item, ['eventId', 'viewerKey']) ||
          item.eventId !== requestedViewerEvents[index] || !EVENT_ID_PATTERN.test(item.eventId) ||
          !validBlindBoxViewerKey(item.viewerKey)) throw invalidPage();
      return Object.freeze({ eventId: item.eventId, viewerKey: item.viewerKey });
    });
    return Object.freeze({ ...normalizeProcessedGiftPage(page), blindBoxViewers: Object.freeze(viewers) });
  }
  if (isPlainObject(input) && Object.hasOwn(input, 'giftRetentionVersion')) {
    const { giftRetentionVersion, prunedThroughCursor, ...legacy } = input;
    if (!hasExactKeys(input, [...EVENT_PAGE_KEYS, 'giftRetentionVersion', 'prunedThroughCursor']) ||
      giftRetentionVersion !== 1 || !Number.isSafeInteger(prunedThroughCursor) || prunedThroughCursor < 0 ||
      prunedThroughCursor > input.latestCursor ||
      (input.earliestCursor === input.latestCursor + 1 && prunedThroughCursor !== input.latestCursor)) throw invalidPage();
    // An entirely pruned outbox keeps its allocated high watermark.
    const emptyPruned = legacy.earliestCursor === legacy.latestCursor + 1;
    if (emptyPruned && (input.events?.length !== 0 || input.hasMore || input.nextCursor !== input.latestCursor)) throw invalidPage();
    if (emptyPruned) legacy.earliestCursor = legacy.latestCursor;
    const page = normalizeProcessedGiftPage(legacy);
    return Object.freeze({ ...page, earliestCursor: input.earliestCursor, giftRetentionVersion, prunedThroughCursor });
  }
  const isLegacyPage = isPlainObject(input) && hasExactKeys(input, LEGACY_PAGE_KEYS);
  const isVersionedPage = isPlainObject(input) && hasExactKeys(input, EVENT_PAGE_KEYS);
  if ((!isLegacyPage && !isVersionedPage) || input.ok !== true) {
    throw invalidPage();
  }
  const events = Array.isArray(input.events) ? input.events : null;
  const nextCursor = input.nextCursor;
  if (
    !events ||
    events.length > MAX_PAGE_SIZE ||
    !Number.isSafeInteger(nextCursor) ||
    nextCursor < 0 ||
    typeof input.hasMore !== 'boolean'
  ) {
    throw invalidPage();
  }
  let normalized;
  try {
    normalized = events.map(normalizeProcessedGiftEvent);
  } catch {
    throw invalidPage();
  }
  if (normalized.some((event) => event.phase !== 'final')) {
    throw invalidPage();
  }
  for (let index = 1; index < normalized.length; index += 1) {
    if (normalized[index].cursor <= normalized[index - 1].cursor) {
      throw invalidPage();
    }
  }
  if (normalized.length > 0 && normalized[normalized.length - 1].cursor !== nextCursor) {
    throw invalidPage();
  }
  const syncMetadata = isVersionedPage ? normalizeRequiredSyncMetadata(input, invalidPage) : {};
  return Object.freeze({
    ok: true,
    events: Object.freeze(normalized),
    nextCursor,
    hasMore: input.hasMore,
    ...syncMetadata,
  });
}

function normalizeProcessedGiftHistoryRecord(input) {
  validateProcessedGiftHistoryRecordWire(input, invalidHistoryRecord);
  return canonicalizeProcessedGiftHistoryRecord(input);
}

function canonicalizeProcessedGiftHistoryRecord(input) {
  if (!isPlainObject(input)) {
    throw invalidHistoryRecord();
  }
  try {
    return Object.freeze({
      eventId: normalizeEventId(input.eventId, invalidHistoryRecord),
      gift: canonicalizeGiftDisplay(input.gift, invalidHistoryRecord),
    });
  } catch {
    throw invalidHistoryRecord();
  }
}

function normalizeProcessedGiftHistoryPage(input) {
  return mapProcessedGiftHistoryPage(input, normalizeProcessedGiftHistoryRecord);
}

function canonicalizeProcessedGiftHistoryPage(input) {
  return mapProcessedGiftHistoryPage(input, canonicalizeProcessedGiftHistoryRecord);
}

function mapProcessedGiftHistoryPage(input, mapRecord) {
  if (isPlainObject(input) && Object.hasOwn(input, 'giftRetentionVersion')) {
    const { giftRetentionVersion, summaryRevision, detailStart, ...legacy } = input;
    if (giftRetentionVersion !== 1 || !Number.isSafeInteger(summaryRevision) || summaryRevision < 0 ||
      (detailStart !== null && (typeof detailStart !== 'string' || !Number.isFinite(Date.parse(detailStart)))) ||
      !Array.isArray(input.events) || input.events.some((record) => !isPlainObject(record))) throw invalidHistoryPage();
    const cursors = input.events.map((record) => record.finalCursor);
    if (cursors.some((cursor) => !Number.isSafeInteger(cursor) || cursor < 0 || cursor > input.recoveryCursor)) throw invalidHistoryPage();
    legacy.events = input.events.map(({ finalCursor, ...record }) => record);
    const page = mapProcessedGiftHistoryPage(legacy, mapRecord);
    return Object.freeze({ ...page, giftRetentionVersion, summaryRevision, detailStart,
      events: Object.freeze(page.events.map((event, index) => Object.freeze({ ...event, finalCursor: cursors[index] }))) });
  }
  if (
    !isPlainObject(input) ||
    !hasExactKeys(input, HISTORY_PAGE_KEYS) ||
    input.ok !== true ||
    input.historyBootstrapVersion !== HISTORY_BOOTSTRAP_VERSION ||
    !Array.isArray(input.events) ||
    input.events.length > MAX_PAGE_SIZE ||
    typeof input.hasMore !== 'boolean'
  ) {
    throw invalidHistoryPage();
  }
  const nextPageToken = normalizePageToken(input.nextPageToken);
  if (nextPageToken === undefined || (input.hasMore && !nextPageToken) || (!input.hasMore && nextPageToken !== null)) {
    throw invalidHistoryPage();
  }
  const recoveryCursor = input.recoveryCursor;
  if (!Number.isSafeInteger(recoveryCursor) || recoveryCursor < 0) {
    throw invalidHistoryPage();
  }
  let events;
  let syncEpoch;
  try {
    events = input.events.map(mapRecord);
    syncEpoch = normalizeEpoch(input.syncEpoch, invalidHistoryPage);
  } catch {
    throw invalidHistoryPage();
  }
  return Object.freeze({
    ok: true,
    events: Object.freeze(events),
    nextPageToken,
    hasMore: input.hasMore,
    recoveryCursor,
    syncEpoch,
    historyBootstrapVersion: HISTORY_BOOTSTRAP_VERSION,
  });
}

function validateProcessedGiftEventWire(input, errorFactory) {
  if (!isPlainObject(input) || !hasExactKeys(input, EVENT_KEYS)) {
    throw errorFactory();
  }
  if (
    typeof input.eventId !== 'string' ||
    typeof input.phase !== 'string' ||
    (input.phase !== 'progress' && input.phase !== 'final') ||
    (input.phase === 'progress' && input.cursor !== null) ||
    (input.phase === 'final' && !isPositiveSafeInteger(input.cursor))
  ) {
    throw errorFactory();
  }
  validateGiftDisplayWire(input.gift, errorFactory);
}

function validateProcessedGiftHistoryRecordWire(input, errorFactory) {
  if (!isPlainObject(input) || !hasExactKeys(input, HISTORY_RECORD_KEYS) || typeof input.eventId !== 'string') {
    throw errorFactory();
  }
  validateGiftDisplayWire(input.gift, errorFactory);
}

function validateGiftDisplayWire(source, errorFactory) {
  if (!isPlainObject(source)) throw errorFactory();
  const keys = [...GIFT_KEYS];
  if (Object.hasOwn(source, 'giftVariantId')) keys.push('giftVariantId', 'blindBoxVariantId');
  if (Object.hasOwn(source, 'display')) keys.push('display');
  if (Object.hasOwn(source, 'blindBoxViewerKey')) keys.push('blindBoxViewerKey');
  if (!hasExactKeys(source, keys)) throw errorFactory();
  normalizeGiftIdentityFields(source, errorFactory);
  if (Object.hasOwn(source, 'display')) normalizeGiftDisplayProfile(source.display, errorFactory);
  for (const key of ['giftId', 'giftName', 'userName', 'coinType', 'blindBoxName', 'createdAt']) {
    if (typeof source[key] !== 'string') throw errorFactory();
  }
  if (
    !Number.isSafeInteger(source.num) ||
    source.num < 1 ||
    typeof source.unitPrice !== 'number' ||
    typeof source.totalPrice !== 'number' ||
    typeof source.isBlindBox !== 'boolean' ||
    (source.blindBoxPrice !== null && typeof source.blindBoxPrice !== 'number') ||
    (source.blindProfit !== null && typeof source.blindProfit !== 'number')
  ) {
    throw errorFactory();
  }
  if (
    source.blindBoxId !== null &&
    (typeof source.blindBoxId !== 'string' || !/^[1-9]\d{0,19}$/u.test(source.blindBoxId))
  ) {
    throw errorFactory();
  }
}

function canonicalizeGiftDisplay(source, errorFactory) {
  if (!isPlainObject(source)) throw errorFactory();
  const giftId = boundedCanonicalText(canonicalGiftId(source.giftId), 128, errorFactory);
  const giftName = boundedCanonicalText(canonicalGiftText(source.giftName), 100, errorFactory);
  const userName = boundedCanonicalText(canonicalGiftText(source.userName), 100, errorFactory) || '观众';
  const coinType = boundedCanonicalText(canonicalCoinType(source.coinType), 32, errorFactory);
  const num = source.num;
  const unitPriceCents = moneyToCents(source.unitPrice, false, errorFactory);
  const totalPriceCents = moneyToCents(source.totalPrice, false, errorFactory);
  const createdAtMs = Date.parse(String(source.createdAt || ''));
  if (
    (!giftId && !giftName) ||
    !Number.isSafeInteger(num) ||
    num < 1 ||
    totalPriceCents <= 0 ||
    !Number.isFinite(createdAtMs)
  ) {
    throw errorFactory();
  }

  const isBlindBox = source.isBlindBox === true;
  const hasViewer = Object.hasOwn(source, 'blindBoxViewerKey');
  if (hasViewer && (!isBlindBox || !validBlindBoxViewerKey(source.blindBoxViewerKey))) throw errorFactory();
  let blindBoxId = null;
  let blindBoxName = '';
  let blindBoxPriceCents = null;
  let blindProfitCents = null;
  if (isBlindBox) {
    blindBoxId = normalizeOptionalBlindBoxId(source.blindBoxId, errorFactory);
    blindBoxName = boundedCanonicalText(canonicalGiftText(source.blindBoxName), 100, errorFactory);
    blindBoxPriceCents = nullableMoneyToCents(source.blindBoxPrice, false, errorFactory);
    const suppliedProfitCents = nullableMoneyToCents(source.blindProfit, true, errorFactory);
    blindProfitCents = blindBoxPriceCents === null ? null : totalPriceCents - blindBoxPriceCents;
    if (suppliedProfitCents !== blindProfitCents) throw errorFactory();
  } else if (
    source.blindBoxId !== null ||
    canonicalGiftText(source.blindBoxName) ||
    (source.blindBoxPrice !== null && source.blindBoxPrice !== undefined) ||
    (source.blindProfit !== null && source.blindProfit !== undefined)
  ) {
    throw errorFactory();
  }

  return Object.freeze({
    giftId,
    giftName,
    userName,
    num,
    unitPrice: unitPriceCents / 100,
    unitPriceCents,
    totalPrice: totalPriceCents / 100,
    totalPriceCents,
    coinType,
    isBlindBox,
    blindBoxId,
    blindBoxName,
    blindBoxPrice: blindBoxPriceCents === null ? null : blindBoxPriceCents / 100,
    blindBoxPriceCents,
    blindProfit: blindProfitCents === null ? null : blindProfitCents / 100,
    blindProfitCents,
    createdAt: new Date(createdAtMs).toISOString(),
    ...normalizeGiftIdentityFields(source, errorFactory),
    ...(hasViewer ? { blindBoxViewerKey: source.blindBoxViewerKey } : {}),
    ...(source.display ? { display: normalizeGiftDisplayProfile(source.display, errorFactory) } : {}),
  });
}

function validBlindBoxViewerKey(value) {
  return value === null || (typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value));
}

function normalizeGiftDisplayProfile(value, errorFactory) {
  if (
    !isPlainObject(value) ||
    !hasExactKeys(value, ['version', 'avatarUrl', 'guardLevel']) ||
    value.version !== 1 ||
    (value.guardLevel !== null && ![0, 1, 2, 3].includes(value.guardLevel))
  )
    throw errorFactory();
  if (value.avatarUrl !== null) {
    if (typeof value.avatarUrl !== 'string' || value.avatarUrl.length > 2048) throw errorFactory();
    let url;
    try {
      url = new URL(value.avatarUrl);
    } catch {
      throw errorFactory();
    }
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash ||
      !(url.hostname === 'hdslb.com' || url.hostname.endsWith('.hdslb.com'))
    )
      throw errorFactory();
  }
  return Object.freeze({ version: 1, avatarUrl: value.avatarUrl, guardLevel: value.guardLevel });
}

function normalizeGiftIdentityFields(source, errorFactory) {
  const result = {};
  for (const key of ['giftVariantId', 'blindBoxVariantId']) {
    const value = source[key];
    if (value !== undefined && value !== null && (typeof value !== 'string' || !/^gv_[a-f0-9]{64}$/u.test(value)))
      throw errorFactory();
    result[key] = value ?? null;
  }
  if (source.isBlindBox !== true && result.blindBoxVariantId !== null) throw errorFactory();
  return result;
}

function normalizeOptionalBlindBoxId(value, errorFactory) {
  if (value === null) return null;
  if (typeof value !== 'string') throw errorFactory();
  const id = value.trim();
  if (!/^[1-9]\d{0,19}$/u.test(id)) throw errorFactory();
  return id;
}

function normalizeRequiredSyncMetadata(input, errorFactory) {
  const historyBootstrapVersion = input.historyBootstrapVersion;
  const syncEpoch = input.syncEpoch;
  const earliestCursor = input.earliestCursor;
  const latestCursor = input.latestCursor;
  if (
    historyBootstrapVersion !== HISTORY_BOOTSTRAP_VERSION ||
    !Number.isSafeInteger(earliestCursor) ||
    earliestCursor < 0 ||
    !Number.isSafeInteger(latestCursor) ||
    latestCursor < earliestCursor
  ) {
    throw errorFactory();
  }
  return {
    historyBootstrapVersion,
    syncEpoch: normalizeEpoch(syncEpoch, errorFactory),
    earliestCursor,
    latestCursor,
  };
}

function canonicalGiftId(value) {
  return String(value ?? '')
    .trim()
    .normalize('NFC');
}

function canonicalGiftText(value) {
  return String(value ?? '')
    .replace(/\p{White_Space}+/gu, ' ')
    .trim()
    .normalize('NFC');
}

function canonicalCoinType(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFC');
}

function moneyToCents(value, signed, errorFactory) {
  const amount = value;
  const scaled = amount * 100;
  const cents = Math.round(scaled);
  if (
    typeof amount !== 'number' ||
    !Number.isFinite(amount) ||
    !Number.isSafeInteger(cents) ||
    Math.abs(scaled - cents) > 1e-7 ||
    (!signed && amount < 0)
  ) {
    throw errorFactory();
  }
  return Object.is(cents, -0) ? 0 : cents;
}

function nullableMoneyToCents(value, signed, errorFactory) {
  if (value === null || value === undefined) return null;
  return moneyToCents(value, signed, errorFactory);
}

function normalizeEventId(value, errorFactory) {
  const eventId = String(value || '').trim();
  if (!EVENT_ID_PATTERN.test(eventId)) throw errorFactory();
  return eventId;
}

function normalizeEpoch(value, errorFactory) {
  if (typeof value !== 'string') throw errorFactory();
  const epoch = value;
  if (!epoch || epoch.length > MAX_EPOCH_LENGTH) throw errorFactory();
  return epoch;
}

function normalizePageToken(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !value || value.length > MAX_PAGE_TOKEN_LENGTH) {
    return undefined;
  }
  return value;
}

function boundedCanonicalText(value, maxLength, errorFactory) {
  if (Array.from(value).length > maxLength) throw errorFactory();
  return value;
}

function hasExactKeys(value, expectedKeys) {
  const actualKeys = Object.keys(value);
  if (actualKeys.length !== expectedKeys.length) return false;
  return expectedKeys.every((key) => Object.hasOwn(value, key));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function invalidEvent() {
  return new Error('INVALID_PROCESSED_GIFT_EVENT');
}

function invalidPage() {
  return new Error('INVALID_PROCESSED_GIFT_PAGE');
}

function invalidHistoryRecord() {
  return new Error('INVALID_PROCESSED_GIFT_HISTORY_RECORD');
}

function invalidHistoryPage() {
  return new Error('INVALID_PROCESSED_GIFT_HISTORY_PAGE');
}

module.exports = {
  canonicalizeProcessedGiftEvent,
  canonicalizeProcessedGiftHistoryPage,
  canonicalizeProcessedGiftHistoryRecord,
  canonicalCoinType,
  canonicalGiftId,
  canonicalGiftText,
  normalizeProcessedGiftEvent,
  normalizeProcessedGiftHistoryPage,
  normalizeProcessedGiftHistoryRecord,
  normalizeProcessedGiftPage,
  normalizeGiftDisplayProfile,
};
