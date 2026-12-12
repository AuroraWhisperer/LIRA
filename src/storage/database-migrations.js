'use strict';

const { now, cleanText, normalizePositiveInteger } = require('../shared/utils');
const { correctSongInitials, correctHInitials } = require('./song-initial-migration');
const {
  migrateLegacySuperChatsToDedicatedDatabase,
  dropLegacySuperChatTable,
} = require('./legacy-superchat-migration');
const schema = require('./schema');
const { seedThemePresets } = require('./theme-store');
const { migrateGiftIdentities } = require('./gift-identity-migration');
const { migrateOvertimeSettlementOrder } = require('./overtime-settlement-migration');
const { migrateGiftDisplay } = require('./gift-display-migration');
const { migrateGiftRetention, migrateExactLocalGiftArchives } = require('./gift-retention-migration');
const { migrateGiftRetentionTiers } = require('./gift-retention-tiers-migration');
const { migrateGiftWishes, migrateGiftWishDisplay, migrateGiftWishTextImages, migrateGiftWishTextColors, migrateGiftWishTextRuns, migrateGiftWishContributions } = require('./gift-wish-migration');
const { migrateHeartBoxCollectionAdjustments } = require('./heart-box-collection-migration');
const { migrateFanProfiles } = require('./fan-profile-migration');
const { migrateFanSongRetention } = require('./fan-song-migration');
const { migrateFanRosterObservations } = require('./fan-roster-observation-migration');
const { migrateSuperChatReceipts } = require('./superchat-receipt-migration');
const { migrateScenes, migrateComponentOutputSizes, migrateCanvasPresets, migrateSceneDeletion, migrateSceneBodyTokens } = require('./scene-migration');
const { migrateDanmakuAppearance } = require('./danmaku-appearance-store');
const { migrateAccountAvatarUploads } = require('./account-avatar-uploads');
const { migrateSongRequestStatistics } = require('./song-request-statistics');

// ── 迁移注册表 ──
// 数组下标 + 1 即版本号。只能往末尾追加，不能改动已发布的步骤。

function getMigrationPlan(options = {}) {
  const defaultSettings = options.defaultSettings || {};
  return [
    { name: 'songDb', key: 'song_db', steps: [
      // v1：老版本遗留的列补全
      (db) => {
        ensureSongColumns(db);
        ensureQueueColumns(db);
        ensureRequesterMetaColumns(db, 'queue');
        ensureRequesterMetaColumns(db, 'requests');
      },
      // v2：主题预设内置项 + 现有外观留档
      (db) => {
        seedThemePresets(db, defaultSettings);
      },
      // v3：清理重复 (name, artist) 后重建唯一索引
      (db) => {
        db.exec('DROP INDEX IF EXISTS idx_songs_name_artist');
        // 解除外键引用
        db.prepare(
          `
        UPDATE queue SET song_id = NULL
        WHERE song_id IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY name, artist ORDER BY updated_at DESC, id DESC) AS rn
            FROM songs
          ) WHERE rn > 1
        )
      `,
        ).run();
        db.prepare(
          `
        UPDATE requests SET song_id = NULL
        WHERE song_id IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY name, artist ORDER BY updated_at DESC, id DESC) AS rn
            FROM songs
          ) WHERE rn > 1
        )
      `,
        ).run();
        // 删除重复行，保留最新的
        db.prepare(
          `
        DELETE FROM songs WHERE id IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY name, artist ORDER BY updated_at DESC, id DESC) AS rn
            FROM songs
          ) WHERE rn > 1
        )
      `,
        ).run();
        db.exec('CREATE UNIQUE INDEX idx_songs_name_artist ON songs(name, artist)');
      },
      // v4：保存 Excel 点歌价格说明，旧歌曲默认留空
      (db) => {
        ensureSongRequestPriceColumn(db);
      },
      // v5：保存 Excel 歌切说明，旧歌曲默认留空
      (db) => {
        ensureSongClipColumn(db);
      },
      // v6：私密粉丝档案与不可复用的点歌来源标识。
      migrateFanProfiles,
      // v7：队列状态变更按 queue_id 定位关联点歌流水。
      (db) => {
        db.exec('CREATE INDEX IF NOT EXISTS idx_requests_queue_id ON requests(queue_id)');
      },
      migrateScenes,
      migrateComponentOutputSizes,
      migrateCanvasPresets,
      migrateSceneDeletion,
      // v12：歌曲冷却独立于队列状态，按账号保存最近成功入队时间。
      (db) => {
        db.exec(`CREATE TABLE IF NOT EXISTS song_cooldowns (
          owner_scope TEXT NOT NULL,
          song_key TEXT NOT NULL,
          accepted_at_ms INTEGER NOT NULL,
          PRIMARY KEY (owner_scope, song_key)
        )`);
      },
      // v13：档案点歌汇总、两份恢复点与无历史队列。
      migrateFanSongRetention,
      // v14：共享未编辑的自动大航海名单依据，保留每次观察的身份和日期。
      migrateFanRosterObservations,
      // v15：粉丝档案级联删除按 profile_id 直接定位子表记录。
      (db) => {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_fan_records_profile_id ON fan_records(profile_id);
          CREATE INDEX IF NOT EXISTS idx_fan_reminder_states_profile_id ON fan_reminder_states(profile_id);
        `);
      },
      // v16：手动 LIVE 仅保护一首点歌，不改变队列状态机。
      (db) => {
        db.exec(`
          ALTER TABLE queue ADD COLUMN is_live INTEGER NOT NULL DEFAULT 0 CHECK (is_live IN (0, 1));
          CREATE UNIQUE INDEX idx_queue_single_live ON queue(is_live) WHERE is_live = 1;
        `);
      },
      // v17：弹幕外观按授权账号在本机持久化。
      migrateDanmakuAppearance,
      // v18：修正旧拼音界标生成的首字母，不改歌曲内容、时间戳或同步任务。
      correctSongInitials,
      // v19：观众每日成功点歌次数独立于队列和可编辑粉丝汇总。
      (db) => {
        db.exec(`CREATE TABLE IF NOT EXISTS song_request_daily_counts (
          owner_scope TEXT NOT NULL,
          request_day TEXT NOT NULL,
          identity_type TEXT NOT NULL,
          requester_uid TEXT NOT NULL,
          accepted_count INTEGER NOT NULL,
          PRIMARY KEY (owner_scope, request_day, identity_type, requester_uid)
        )`);
      },
      (db) => db.exec(`
        CREATE INDEX IF NOT EXISTS idx_fan_records_songs ON fan_records(scope, profile_id) WHERE kind = 'song';
        CREATE INDEX IF NOT EXISTS idx_ai_context_expiry ON ai_viewer_context(expires_at);
        CREATE INDEX IF NOT EXISTS idx_ai_cache_expiry ON ai_query_cache(expires_at);
      `),
      // v21：场景发布正文与账号弹幕外观按行检测变更。
      migrateSceneBodyTokens,
      // v22：修复旧 H 界标将「哈」归到 G 的歌曲，保留业务字段及修改时间。
      correctHInitials,
      // v23：保存发布时使用共享固定地址的图层。
      (db) => {
        if (!db.prepare('PRAGMA table_info(component_scenes)').all().some(column => column.name === 'published_shared_ids')) {
          db.exec("ALTER TABLE component_scenes ADD COLUMN published_shared_ids TEXT NOT NULL DEFAULT '[]'");
        }
      },
      // v24：将当前自定义头像纳入本工作区的已上传头像。
      migrateAccountAvatarUploads,
      // v25：保存成功上板时的歌曲统计快照与完整记录起点。
      migrateSongRequestStatistics,
      // v26：每个账号只保留从歌曲统计明细中实际删除的条数。
      (db) => db.exec(`CREATE TABLE IF NOT EXISTS song_request_statistics_deletions (
        owner_scope TEXT NOT NULL PRIMARY KEY,
        deleted_count INTEGER NOT NULL CHECK (deleted_count >= 0)
      )`),
    ] },

    // 醒目留言库此前完全没有迁移入口，v1 建立基线以便后续加列
    { name: 'superChatDb', key: 'super_chat_db', steps: [
      () => {
        /* 基线：建表已在 SUPER_CHAT_SCHEMA 完成 */
      },
      // v2：移除 SC 历史正文，只保留阻止旧消息重现的平台标识。
      migrateSuperChatReceipts,
      (db) => db.exec('CREATE INDEX IF NOT EXISTS idx_super_chats_platform ON super_chats(platform_id)'),
    ] },

    { name: 'giftDb', key: 'gift_db', steps: [
      (db) => {
        ensureGiftColumns(db);
      },
      (db) => {
        // v2: 补齐 platform_id 索引，避免全表扫描导致礼物漏记
        db.exec('CREATE INDEX IF NOT EXISTS idx_gift_events_platform_id ON gift_events(platform_id)');
      },
      (db) => {
        // v3: 同一平台事件允许属于不同 UID，但同一 UID 只能保留一条。
        collapseDuplicateGiftIdentities(db);
        db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_gift_events_platform_uid
        ON gift_events(platform_id, uid)
        WHERE platform_id != '' AND uid != ''
      `);
      },
      (db) => {
        // v4: gift_events 升级为共享检测账本；历史记录只属于礼物统计，禁止回放给加班机。
        ensureGiftDetectionColumns(db);
        db.prepare(
          `
        UPDATE gift_events
        SET detection_status = 'final',
            first_detected_at_ms = CASE
              WHEN strftime('%s', created_at) IS NULL THEN 0
              ELSE CAST(strftime('%s', created_at) AS INTEGER) * 1000
            END,
            last_platform_at_ms = CASE
              WHEN strftime('%s', updated_at) IS NULL THEN 0
              ELSE CAST(strftime('%s', updated_at) AS INTEGER) * 1000
            END,
            finalized_at_ms = CASE
              WHEN strftime('%s', updated_at) IS NULL THEN 0
              ELSE CAST(strftime('%s', updated_at) AS INTEGER) * 1000
            END,
            gift_stats_eligible = 1,
            gift_stats_delivered = 1,
            overtime_epoch = 0
      `,
        ).run();
        db.exec(`
        CREATE INDEX IF NOT EXISTS idx_gift_events_detection_pending
          ON gift_events(detection_status, last_platform_at_ms);
        CREATE INDEX IF NOT EXISTS idx_gift_events_gift_stats_delivery
          ON gift_events(detection_status, gift_stats_eligible, gift_stats_delivered, id);
      `);
      },
      (db) => {
        // v5: 加班机状态、规则与结算流水均位于 gift-data.db，以支持单事务结算。
        db.prepare(
          `
        INSERT OR IGNORE INTO overtime_machine_state (
          id, enabled, enable_epoch, initial_seconds, remaining_ms,
          anchor_at_ms, status, background_path, background_fit, revision, updated_at
        ) VALUES (1, 0, 0, 0, 0, 0, 'paused', '', 'cover', 0, ?)
      `,
        ).run(now());
      },
      (db) => {
        // v6: 乘法可产生超长倒计时，将安全上限扩展为 9,999 个 365 天年。
        db.exec(`
        ALTER TABLE overtime_machine_state RENAME TO overtime_machine_state_v5;
        CREATE TABLE overtime_machine_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
          enable_epoch INTEGER NOT NULL DEFAULT 0 CHECK (enable_epoch >= 0),
          initial_seconds INTEGER NOT NULL DEFAULT 0 CHECK (initial_seconds BETWEEN 0 AND 315328464000),
          remaining_ms INTEGER NOT NULL DEFAULT 0 CHECK (remaining_ms BETWEEN 0 AND 315328464000000),
          anchor_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (anchor_at_ms >= 0),
          status TEXT NOT NULL DEFAULT 'paused' CHECK (status IN ('paused', 'running', 'finished')),
          background_path TEXT NOT NULL DEFAULT '',
          background_fit TEXT NOT NULL DEFAULT 'cover' CHECK (background_fit IN ('cover', 'contain', 'fill')),
          revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
          updated_at TEXT NOT NULL
        );
        INSERT INTO overtime_machine_state (
          id, enabled, enable_epoch, initial_seconds, remaining_ms,
          anchor_at_ms, status, background_path, background_fit, revision, updated_at
        )
        SELECT id, enabled, enable_epoch, initial_seconds, remaining_ms,
               anchor_at_ms, status, background_path, background_fit, revision, updated_at
        FROM overtime_machine_state_v5;
        DROP TABLE overtime_machine_state_v5;
      `);
      },
      (db) => {
        // v7: 允许礼物规则只展示文字而不改动加班时间。
        db.exec(`
        ALTER TABLE overtime_gift_rules RENAME TO overtime_gift_rules_v6;
        CREATE TABLE overtime_gift_rules (
          gift_id TEXT PRIMARY KEY,
          gift_name TEXT NOT NULL DEFAULT '',
          image_path TEXT NOT NULL DEFAULT '',
          mode TEXT NOT NULL CHECK (mode IN ('fixed', 'random', 'display')),
          fixed_seconds INTEGER,
          outcomes_json TEXT NOT NULL DEFAULT '',
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          sort_order INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        INSERT INTO overtime_gift_rules (
          gift_id, gift_name, image_path, mode, fixed_seconds,
          outcomes_json, enabled, sort_order, updated_at
        )
        SELECT gift_id, gift_name, image_path, mode, fixed_seconds,
               outcomes_json, enabled, sort_order, updated_at
        FROM overtime_gift_rules_v6;
        DROP TABLE overtime_gift_rules_v6;
        CREATE INDEX IF NOT EXISTS idx_overtime_gift_rules_order
          ON overtime_gift_rules(enabled DESC, sort_order, gift_id);
      `);
      },
      (db) => {
        // v8: 服务器权威礼物按来源分区，并把同步状态放入同一个礼物库。
        db.exec(`
          CREATE TABLE IF NOT EXISTS gift_sources (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source_key TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `);
        const columns = new Set(
          db
            .prepare('PRAGMA table_info(gift_events)')
            .all()
            .map((column) => column.name),
        );
        if (!columns.has('source_id')) {
          db.exec('ALTER TABLE gift_events ADD COLUMN source_id INTEGER REFERENCES gift_sources(id)');
        }
        db.exec(`
          CREATE TABLE IF NOT EXISTS gift_sync_state (
            source_id INTEGER PRIMARY KEY
              REFERENCES gift_sources(id) ON DELETE CASCADE,
            sync_epoch TEXT,
            final_cursor INTEGER
              CHECK (final_cursor IS NULL OR final_cursor >= 0),
            bootstrap_complete INTEGER NOT NULL DEFAULT 0
              CHECK (bootstrap_complete IN (0, 1)),
            bootstrap_page_token TEXT,
            bootstrap_recovery_cursor INTEGER
              CHECK (
                bootstrap_recovery_cursor IS NULL
                OR bootstrap_recovery_cursor >= 0
              ),
            bootstrap_sync_epoch TEXT,
            projection_generation INTEGER NOT NULL DEFAULT 1
              CHECK (projection_generation >= 1),
            last_validated_at TEXT,
            updated_at TEXT NOT NULL,
            CHECK (
              bootstrap_complete = 0 OR (
                sync_epoch IS NOT NULL
                AND final_cursor IS NOT NULL
                AND bootstrap_page_token IS NULL
              )
            )
          );
          CREATE INDEX IF NOT EXISTS idx_gift_events_source_time
            ON gift_events(
              source_id, detection_status, status, created_at DESC, id DESC
            );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_gift_events_remote_source_event
            ON gift_events(source_id, platform_id, cmd)
            WHERE source_id IS NOT NULL AND cmd = 'LIRA_SERVER_GIFT';
          CREATE TRIGGER IF NOT EXISTS trg_remote_gift_source_insert
          BEFORE INSERT ON gift_events
          WHEN NEW.cmd = 'LIRA_SERVER_GIFT' AND (
            NEW.source_id IS NULL OR
            NOT EXISTS (SELECT 1 FROM gift_sources WHERE id = NEW.source_id)
          )
          BEGIN
            SELECT RAISE(ABORT, 'REMOTE_GIFT_SOURCE_REQUIRED');
          END;
          CREATE TRIGGER IF NOT EXISTS trg_remote_gift_source_update
          BEFORE UPDATE ON gift_events
          WHEN NEW.cmd = 'LIRA_SERVER_GIFT' AND (
            NEW.source_id IS NULL OR
            NOT EXISTS (SELECT 1 FROM gift_sources WHERE id = NEW.source_id)
          )
          BEGIN
            SELECT RAISE(ABORT, 'REMOTE_GIFT_SOURCE_REQUIRED');
          END;
        `);
      },
      (db) => {
        // v9: 远端盲盒事件保留稳定的盒子礼物 ID；旧行保持 NULL。
        ensureGiftBlindBoxIdColumn(db);
      },
      // v10: identity-bound rules and frozen remote event identities.
      migrateGiftIdentities,
      // v11: sender display profile at gift time. Historical unknown values stay NULL.
      migrateGiftDisplay,
      // v12：保留最近列表时间解释及历史升序的同时间 ID 降序。
      (db) => {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_gift_events_source_recent
            ON gift_events(source_id, datetime(created_at) DESC, id DESC)
            WHERE status = 'active' AND total_price > 0
              AND detection_status = 'final' AND gift_stats_eligible = 1;
          CREATE INDEX IF NOT EXISTS idx_gift_events_source_time_asc
            ON gift_events(source_id, detection_status, status, created_at ASC, id DESC);
        `);
      },
      // v13: source-scoped wishes and confirmed livestream windows.
      migrateGiftWishes,
      // v14: per-wish display style and custom text, preserving existing cards.
      migrateGiftWishDisplay,
      // v15: optional text wish images, preserving existing text-only displays.
      migrateGiftWishTextImages,
      // v16: per-wish text colors; empty values use the shared renderer defaults.
      migrateGiftWishTextColors,
      // v17: source-scoped summary snapshots and local retention contributions.
      migrateGiftRetention,
      // v18: retained history orders active and staged rows as one time range.
      (db) => {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_gift_events_retained_time
            ON gift_events(source_id, created_at DESC, id DESC)
            WHERE detection_status = 'final' AND status IN ('active','retention-staged')
              AND total_price > 0 AND num >= 1;
          CREATE INDEX IF NOT EXISTS idx_gift_events_retained_time_asc
            ON gift_events(source_id, created_at ASC, id DESC)
            WHERE detection_status = 'final' AND status IN ('active','retention-staged')
              AND total_price > 0 AND num >= 1;
        `);
      },
      // v19: optional structured text formatting; legacy templates remain unchanged.
      migrateGiftWishTextRuns,
      // v20: exact wish contributions for partial days outside retained details.
      migrateGiftWishContributions,
      // v21: retain exact local blind-box times without inventing dates for legacy buckets.
      migrateExactLocalGiftArchives,
      migrateGiftRetentionTiers,
      // v23: per-source, per-period manual heart-box collection adjustment.
      migrateHeartBoxCollectionAdjustments,
      // v24: remote recent rows share timestamp ordering across active and retained visibility.
      (db) => {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_gift_events_remote_recent
            ON gift_events(source_id, datetime(created_at) DESC, id DESC)
            WHERE source_id IS NOT NULL AND total_price > 0 AND detection_status = 'final';
        `);
      },
      (db) => db.exec(`
        CREATE INDEX IF NOT EXISTS idx_gift_events_overtime_final ON gift_events(overtime_epoch, id)
          WHERE overtime_epoch > 0 AND detection_status = 'final';
        CREATE INDEX IF NOT EXISTS idx_gift_events_raw_age ON gift_events(created_at) WHERE raw_json != '';
      `),
      // v26: index recent gifts by UTC instant, preserving milliseconds across timestamp formats.
      (db) => db.exec(`
        DROP INDEX idx_gift_events_source_recent;
        CREATE INDEX idx_gift_events_source_recent
          ON gift_events(source_id, datetime(created_at, 'subsec') DESC, id DESC)
          WHERE status = 'active' AND total_price > 0
            AND detection_status = 'final' AND gift_stats_eligible = 1;
        DROP INDEX idx_gift_events_remote_recent;
        CREATE INDEX idx_gift_events_remote_recent
          ON gift_events(source_id, datetime(created_at, 'subsec') DESC, id DESC)
          WHERE source_id IS NOT NULL AND total_price > 0 AND detection_status = 'final';
      `),
      // v27: terminal settlement order is independent of registration and wall clocks.
      migrateOvertimeSettlementOrder,
      // v28: NULL awaits sender evidence, the empty string records a confirmed absence.
      (db) => {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('gift_events') WHERE name='blind_box_viewer_key'").get()) {
          db.exec('ALTER TABLE gift_events ADD COLUMN blind_box_viewer_key TEXT');
        }
        db.exec(`CREATE INDEX IF NOT EXISTS idx_blind_box_missing_viewer
          ON gift_events(source_id, created_at DESC, id DESC)
          WHERE blind_box_viewer_key IS NULL AND is_blind_box=1 AND status='active'
            AND detection_status='final' AND cmd='LIRA_SERVER_GIFT'`);
      },
    ] },

    { name: 'musicDb', key: 'music_db', steps: [
      () => {
        /* 基线：建表已在 MUSIC_SCHEMA 完成 */
      },
    ] },

    { name: 'checkinDb', key: 'checkin_db', steps: [
      () => {
        /* 基线：建表已在 CHECKIN_SCHEMA 完成 */
      },
    ] },
  ];
}

function runAllMigrations(databases, options = {}) {
  const results = getMigrationPlan(options).map(({ name, key, steps }) =>
    schema.runMigrations(databases[name], key, steps),
  );
  for (const result of results) {
    if (result.applied > 0) {
      console.log(`[Schema] ${result.key}: v${result.from} → v${result.to} (${result.applied} step(s))`);
    }
  }
  return results;
}

function getSchemaVersions(databases) {
  return {
    songDb: schema.getSchemaVersion(databases.songDb, 'song_db'),
    superChatDb: schema.getSchemaVersion(databases.superChatDb, 'super_chat_db'),
    giftDb: schema.getSchemaVersion(databases.giftDb, 'gift_db'),
    musicDb: schema.getSchemaVersion(databases.musicDb, 'music_db'),
    checkinDb: schema.getSchemaVersion(databases.checkinDb, 'checkin_db'),
  };
}

// ── 列补全 ──

function ensureSongColumns(db) {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(songs)')
      .all()
      .map((column) => column.name),
  );
  const wanted = [
    ['tags', "TEXT NOT NULL DEFAULT ''"],
    ['language', "TEXT NOT NULL DEFAULT ''"],
    ['source_platform', "TEXT NOT NULL DEFAULT ''"],
    ['original_group', "TEXT NOT NULL DEFAULT ''"],
  ];

  for (const [name, definition] of wanted) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE songs ADD COLUMN ${name} ${definition}`);
    }
  }
}

function ensureSongRequestPriceColumn(db) {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(songs)')
      .all()
      .map((column) => column.name),
  );
  if (!columns.has('request_price')) {
    db.exec("ALTER TABLE songs ADD COLUMN request_price TEXT NOT NULL DEFAULT ''");
  }
}

function ensureSongClipColumn(db) {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(songs)')
      .all()
      .map((column) => column.name),
  );
  if (!columns.has('song_clip')) {
    db.exec("ALTER TABLE songs ADD COLUMN song_clip TEXT NOT NULL DEFAULT ''");
  }
}

function ensureQueueColumns(db) {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(queue)')
      .all()
      .map((column) => column.name),
  );
  if (!columns.has('pinned_at')) {
    db.exec("ALTER TABLE queue ADD COLUMN pinned_at TEXT NOT NULL DEFAULT ''");
    db.prepare(
      `
      UPDATE queue SET pinned_at = updated_at
      WHERE is_pinned = 1 AND pinned_at = ''
    `,
    ).run();
  }
}

function ensureRequesterMetaColumns(db, tableName) {
  const columns = new Set(
    db
      .prepare(`PRAGMA table_info(${tableName})`)
      .all()
      .map((column) => column.name),
  );
  const wanted = [
    ['requester_guard_level', 'INTEGER NOT NULL DEFAULT 0'],
    ['requester_medal_name', "TEXT NOT NULL DEFAULT ''"],
    ['requester_medal_level', 'INTEGER NOT NULL DEFAULT 0'],
  ];

  for (const [name, definition] of wanted) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${name} ${definition}`);
    }
  }
}

function ensureGiftColumns(db) {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(gift_events)')
      .all()
      .map((column) => column.name),
  );
  const wanted = [
    ['cmd', "TEXT NOT NULL DEFAULT ''"],
    ['is_blind_box', 'INTEGER NOT NULL DEFAULT 0'],
    ['blind_box_name', "TEXT NOT NULL DEFAULT ''"],
    ['blind_box_price', 'REAL'],
    ['blind_profit', 'REAL'],
    ['counted_in_sprint', 'INTEGER NOT NULL DEFAULT 0'],
    ['raw_json', "TEXT NOT NULL DEFAULT ''"],
  ];

  for (const [name, definition] of wanted) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE gift_events ADD COLUMN ${name} ${definition}`);
    }
  }
}

function ensureGiftBlindBoxIdColumn(db) {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(gift_events)')
      .all()
      .map((column) => column.name),
  );
  if (!columns.has('blind_box_id')) {
    db.exec('ALTER TABLE gift_events ADD COLUMN blind_box_id TEXT');
  }
}

function ensureGiftDetectionColumns(db) {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(gift_events)')
      .all()
      .map((column) => column.name),
  );
  const wanted = [
    ['detection_status', "TEXT NOT NULL DEFAULT 'progress'"],
    ['first_detected_at_ms', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_platform_at_ms', 'INTEGER NOT NULL DEFAULT 0'],
    ['finalized_at_ms', 'INTEGER NOT NULL DEFAULT 0'],
    ['gift_stats_eligible', 'INTEGER NOT NULL DEFAULT 0'],
    ['gift_stats_delivered', 'INTEGER NOT NULL DEFAULT 0'],
    ['overtime_epoch', 'INTEGER NOT NULL DEFAULT 0'],
  ];

  for (const [name, definition] of wanted) {
    if (!columns.has(name)) db.exec(`ALTER TABLE gift_events ADD COLUMN ${name} ${definition}`);
  }
}

function collapseDuplicateGiftIdentities(db) {
  const groups = db
    .prepare(
      `
    SELECT platform_id, uid
    FROM gift_events
    WHERE platform_id != '' AND uid != ''
    GROUP BY platform_id, uid
    HAVING COUNT(*) > 1
  `,
    )
    .all();

  for (const group of groups) {
    const rows = db
      .prepare(
        `
      SELECT * FROM gift_events
      WHERE platform_id = ? AND uid = ?
      ORDER BY id ASC
    `,
      )
      .all(group.platform_id, group.uid);
    const canonical = rows[0];
    const latest = rows.at(-1);
    const mergedNum = Math.max(...rows.map((row) => normalizePositiveInteger(row.num) || 1));
    const mergedTotal = Math.max(...rows.map((row) => Number(row.total_price) || 0));

    db.prepare(
      `
      UPDATE gift_events
      SET user_name = ?, num = ?, unit_price = ?, total_price = ?,
          counted_in_sprint = ?, updated_at = ?
      WHERE id = ?
    `,
    ).run(
      cleanText(latest.user_name) || cleanText(canonical.user_name),
      mergedNum,
      mergedNum > 0 ? mergedTotal / mergedNum : 0,
      mergedTotal,
      rows.some((row) => Number(row.counted_in_sprint) === 1) ? 1 : 0,
      cleanText(latest.updated_at) || cleanText(canonical.updated_at),
      Number(canonical.id),
    );
    db.prepare(
      `
      DELETE FROM gift_events
      WHERE platform_id = ? AND uid = ? AND id != ?
    `,
    ).run(group.platform_id, group.uid, Number(canonical.id));
  }
}

module.exports = {
  getMigrationPlan,
  runAllMigrations,
  getSchemaVersions,
  ensureSongColumns,
  ensureSongRequestPriceColumn,
  ensureSongClipColumn,
  ensureQueueColumns,
  ensureRequesterMetaColumns,
  ensureGiftColumns,
  ensureGiftDetectionColumns,
  collapseDuplicateGiftIdentities,
  migrateLegacySuperChatsToDedicatedDatabase,
  dropLegacySuperChatTable,
};
