'use strict';

const { transaction } = require('./dynamic-lottery-transaction');

const HOUR_MS = 60 * 60 * 1000;
const MIN_REQUEST_INTERVAL_MS = 4_000;
const BATCH_REST_MS = 60_000;
const BATCH_REQUEST_LIMIT = 50;
const HOURLY_REQUEST_LIMIT = 600;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;

function requiredText(value, field, maximum = 128) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized || normalized.length > maximum || /[\r\n\0]/u.test(normalized)) {
    throw new TypeError(`${field} is invalid.`);
  }
  return normalized;
}

function normalizeMs(value, field) {
  const normalized = Number(value);
  if (!Number.isSafeInteger(normalized) || normalized < 0) {
    throw new TypeError(`${field} must be a non-negative millisecond value.`);
  }
  return normalized;
}

function parseTimes(value) {
  try {
    const result = JSON.parse(value);
    if (Array.isArray(result)) return result;
  } catch (_) {
    const error = new Error('Request budget contains invalid JSON.');
    error.code = 'LOTTERY_DATA_CORRUPT';
    throw error;
  }
  const error = new Error('Request budget contains invalid JSON.');
  error.code = 'LOTTERY_DATA_CORRUPT';
  throw error;
}

function createRequestBudgetStore(db) {
  const ensureRowStatement = db.prepare(
    `
      INSERT OR IGNORE INTO lottery_request_budget (scope_key, updated_at_ms)
      VALUES (?, ?)
    `,
  );
  const readRowStatement = db.prepare('SELECT * FROM lottery_request_budget WHERE scope_key = ?');
  const separateHolds = readRowStatement.columns().some(column => column.name === 'manual_hold_reason');
  const saveRowStatement = db.prepare(
    `
      UPDATE lottery_request_budget
      SET request_times_json = ?, consecutive_count = ?,
          last_finished_at_ms = ?, earliest_resume_at_ms = ?,
          hold_reason = ?, rate_limit_strikes = ?, updated_at_ms = ?${separateHolds ? ', manual_hold_reason = ?' : ''}
      WHERE scope_key = ?
    `,
  );

  function scopeKeys(scope) {
    return ['local', `account:${requiredText(scope, 'budget scope')}`];
  }

  function ensureRow(scopeKey, nowMs) {
    ensureRowStatement.run(scopeKey, nowMs);
    return readRowStatement.get(scopeKey);
  }

  function normalizeRow(row, nowMs) {
    const deadline = Number(row.earliest_resume_at_ms);
    return {
      scopeKey: row.scope_key,
      times: parseTimes(row.request_times_json).filter(
        (value) => Number.isSafeInteger(value) && value > nowMs - HOUR_MS,
      ),
      consecutiveCount: Number(row.consecutive_count),
      lastFinishedAtMs: Number(row.last_finished_at_ms),
      earliestResumeAtMs: deadline > nowMs ? deadline : 0,
      holdReason: deadline > nowMs ? row.hold_reason : '',
      manualHoldReason: row.manual_hold_reason ?? (deadline === 0 ? row.hold_reason : ''),
      rateLimitStrikes: Number(row.rate_limit_strikes),
    };
  }

  function saveRow(row, nowMs) {
    // The standalone lottery_db still uses its original single-hold representation.
    const legacyManual = !separateHolds && row.manualHoldReason;
    saveRowStatement.run(
      JSON.stringify(row.times),
      row.consecutiveCount,
      row.lastFinishedAtMs,
      legacyManual ? 0 : row.earliestResumeAtMs,
      legacyManual || row.holdReason,
      row.rateLimitStrikes,
      nowMs,
      ...(separateHolds ? [row.manualHoldReason] : []),
      row.scopeKey,
    );
  }

  function evaluate(row, nowMs) {
    if (row.manualHoldReason) {
      return { reason: row.manualHoldReason, waitUntilMs: row.earliestResumeAtMs || null };
    }
    let waitUntilMs = row.earliestResumeAtMs;
    if (row.times.length >= HOURLY_REQUEST_LIMIT) {
      waitUntilMs = Math.max(waitUntilMs, row.times[0] + HOUR_MS);
    }
    if (row.consecutiveCount >= BATCH_REQUEST_LIMIT) {
      const restUntil = row.lastFinishedAtMs + BATCH_REST_MS;
      if (restUntil > nowMs) waitUntilMs = Math.max(waitUntilMs, restUntil);
      else row.consecutiveCount = 0;
    }
    if (row.lastFinishedAtMs > 0) {
      waitUntilMs = Math.max(waitUntilMs, row.lastFinishedAtMs + MIN_REQUEST_INTERVAL_MS);
    }
    return { reason: '', waitUntilMs: waitUntilMs > nowMs ? waitUntilMs : 0 };
  }

  function reserve({ scope, kind, nowMs: rawNowMs }) {
    requiredText(kind, 'request kind');
    const nowMs = normalizeMs(rawNowMs, 'request reservation time');
    return transaction(db, () => {
      const rows = scopeKeys(scope).map((key) => normalizeRow(ensureRow(key, nowMs), nowMs));
      const decisions = rows.map((row) => evaluate(row, nowMs));
      const manual = decisions.find((decision) => decision.reason);
      if (manual) {
        for (const row of rows) saveRow(row, nowMs);
        return {
          allowed: false,
          waitUntilMs: null,
          holdReason: manual.reason,
          requestCount: rows[1].times.length,
        };
      }
      const waitUntilMs = Math.max(0, ...decisions.map((decision) => decision.waitUntilMs || 0));
      if (waitUntilMs > nowMs) {
        for (const row of rows) saveRow(row, nowMs);
        return {
          allowed: false,
          waitUntilMs,
          holdReason: '',
          requestCount: rows[1].times.length,
        };
      }
      for (const row of rows) {
        row.times.push(nowMs);
        row.consecutiveCount += 1;
        saveRow(row, nowMs);
      }
      return {
        allowed: true,
        waitUntilMs: 0,
        holdReason: '',
        requestCount: rows[1].times.length,
      };
    });
  }

  function setCooldown(row, untilMs, reason) {
    if (!separateHolds) row.manualHoldReason = '';
    if (!separateHolds || untilMs >= row.earliestResumeAtMs) {
      row.earliestResumeAtMs = untilMs;
      row.holdReason = reason;
    }
  }

  function finish({ scope, finishedAtMs: rawFinishedAtMs, status, retryAfterMs }) {
    const finishedAtMs = normalizeMs(rawFinishedAtMs, 'request finish time');
    const statusCode = Number(status) || 0;
    transaction(db, () => {
      const rows = scopeKeys(scope).map((key) => normalizeRow(ensureRow(key, finishedAtMs), finishedAtMs));
      for (const row of rows) {
        row.lastFinishedAtMs = finishedAtMs;
        if (statusCode === 429) {
          const repeated = row.rateLimitStrikes >= 1;
          if (!repeated || (separateHolds && Number(retryAfterMs) > 0)) {
            const cooldown = Math.max(DEFAULT_RATE_LIMIT_COOLDOWN_MS, Number(retryAfterMs) || 0);
            setCooldown(row, finishedAtMs + cooldown, 'RATE_LIMIT_COOLDOWN');
          }
          if (repeated) row.manualHoldReason = 'RATE_LIMIT_REPEATED';
          row.rateLimitStrikes += 1;
        } else if ([403, 412].includes(statusCode) && row.scopeKey !== 'local') {
          row.manualHoldReason = 'VERIFICATION_REQUIRED';
        } else if (statusCode >= 200 && statusCode < 400) {
          if (!separateHolds) {
            row.earliestResumeAtMs = 0;
            row.holdReason = '';
            if (row.manualHoldReason.startsWith('RATE_LIMIT_')) row.manualHoldReason = '';
          }
          row.rateLimitStrikes = 0;
        }
        saveRow(row, finishedAtMs);
      }
    });
  }

  function setHold({ scope, reason, nowMs: rawNowMs, untilMs = 0 }) {
    const nowMs = normalizeMs(rawNowMs, 'budget hold time');
    const resumeAtMs = normalizeMs(untilMs, 'budget resume time');
    const holdReason = requiredText(reason, 'budget hold reason');
    transaction(db, () => {
      const scopeKey = scope === '*' ? 'local' : `account:${requiredText(scope, 'budget scope')}`;
      const row = normalizeRow(ensureRow(scopeKey, nowMs), nowMs);
      if (resumeAtMs) setCooldown(row, resumeAtMs, holdReason);
      else row.manualHoldReason = holdReason;
      saveRow(row, nowMs);
    });
  }

  function clearHold({ scope, nowMs: rawNowMs, respectCooldown = false }) {
    const nowMs = normalizeMs(rawNowMs, 'budget hold time');
    transaction(db, () => {
      const scopeKey = scope === '*' ? 'local' : `account:${requiredText(scope, 'budget scope')}`;
      const row = normalizeRow(ensureRow(scopeKey, nowMs), nowMs);
      if (respectCooldown && row.earliestResumeAtMs > nowMs) {
        throw Object.assign(new Error('LOTTERY_COOLING_DOWN'), {
          code: 'LOTTERY_COOLING_DOWN',
        });
      }
      if (!separateHolds) {
        row.earliestResumeAtMs = 0;
        row.holdReason = '';
        row.rateLimitStrikes = 0;
      } else if (row.manualHoldReason && !row.earliestResumeAtMs) {
        row.rateLimitStrikes = 0;
      }
      row.manualHoldReason = '';
      saveRow(row, nowMs);
    });
  }

  function get({ scope, nowMs: rawNowMs }) {
    const nowMs = normalizeMs(rawNowMs, 'budget read time');
    const rows = scopeKeys(scope).map((key) => normalizeRow(ensureRow(key, nowMs), nowMs));
    const decisions = rows.map((row) => evaluate(row, nowMs));
    const manual = decisions.find((decision) => decision.reason);
    return {
      requestCount: rows[1].times.length,
      consecutiveCount: rows[1].consecutiveCount,
      holdReason: manual?.reason || rows.find((row) => row.holdReason)?.holdReason || '',
      waitUntilMs: Math.max(0, ...decisions.map((decision) => decision.waitUntilMs || 0)),
    };
  }

  return { reserve, finish, setHold, clearHold, get };
}

module.exports = { createRequestBudgetStore, parseTimes };
