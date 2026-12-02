'use strict';

const { createRemoteGiftSourceKey, lotteryAccountScope } = require('../shared/account-scope');

function importGiftDatabase({ db, tables, copy, sourceVersion }, account, names) {
  if (!Number.isSafeInteger(Number(account.streamerId)) || String(Number(account.streamerId)) !== account.streamerId) return;
  if (!names.size) {
    if (tables.has('gift_sources') && db.prepare('SELECT 1 FROM legacy.gift_sources LIMIT 1').get()) {
      throw new Error('The verified account name is required to resolve legacy gift sources.');
    }
    return;
  }
  // Released gift-source-v2 keys include the historical cloud account name.
  const keys = [...names].map(accountName => createRemoteGiftSourceKey(account.origin, {
    accountName, streamerId: Number(account.streamerId),
  }));
  copy('gift_sources', `s.source_key IN (${keys.map(() => '?').join(',')})`, keys);
  const owned = 's.source_id IN (SELECT id FROM main.gift_sources)';
  for (const table of ['gift_wishes', 'gift_wish_sessions', 'heart_box_collection_adjustments']) copy(table, owned);
  // The supported v22 upgrade rebuilds the old projection. Keep the same reconciliation boundary.
  if (sourceVersion < 22) return;
  // Enable epochs belong to the machine that settled these gifts, not the new workspace.
  copy('gift_events', owned, [], { overtime_epoch: '0' });
  for (const table of ['gift_sync_state', 'gift_retention_snapshots', 'gift_retention_receipts',
    'gift_local_archives', 'gift_sprint_carry', 'gift_local_detail_coverage', 'gift_retention_work']) {
    copy(table, owned);
  }
  copy('gift_retention_days', owned);
  // Rowids of filtered day summaries change. Restart only the local cleanup scan.
  copy('gift_retention_state', owned, [], { cleanup_day_rowid: '0', cleanup_day_upper_rowid: 'NULL' });
  for (const table of ['gift_retention_members', 'gift_retention_pending_finals']) {
    copy(table, `s.snapshot_id IN (SELECT id FROM main.gift_retention_snapshots)
      AND s.event_id IN (SELECT id FROM main.gift_events)`);
  }
  for (const table of ['gift_wish_contributions', 'gift_wish_boundary_totals']) {
    copy(table, `${owned} AND s.wish_id IN (SELECT id FROM main.gift_wishes)`);
  }
}

function importLotteryDatabase({ copy, db }, account) {
  // The legacy streamer_id column stores this origin-bound v2 identifier.
  const key = lotteryAccountScope(account.origin, account.streamerId);
  const task = 's.task_id IN (SELECT id FROM main.lottery_tasks)';
  const scan = 's.scan_id IN (SELECT id FROM main.lottery_scans)';
  const round = 's.round_id IN (SELECT id FROM main.lottery_rounds)';
  db.exec('PRAGMA defer_foreign_keys=ON');
  copy('lottery_tasks', 's.streamer_id=?', [key]);
  copy('lottery_scans', task);
  copy('lottery_evidence', scan);
  copy('lottery_rounds', `${task} AND ${scan}`);
  copy('lottery_round_members', round);
  copy('lottery_orders', round);
  copy('lottery_awards', `${round} AND s.order_id IN (SELECT id FROM main.lottery_orders)`);
  copy('lottery_events', `s.streamer_id=? AND (s.task_id IS NULL OR ${task}) AND (s.round_id IS NULL OR ${round})`, [key]);
  copy('lottery_request_budget', 's.scope_key=?', [`account:${key}`]);
}

module.exports = { importGiftDatabase, importLotteryDatabase };
