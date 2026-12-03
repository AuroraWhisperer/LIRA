'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSongImportParser } = require('../helpers/song-import-parser');
const { DatabaseSync, StatementSync } = require('node:sqlite');
const { SONG_SCHEMA } = require('../../src/storage/schema');
const { createSongStore } = require('../../src/storage/song-store');
const songService = require('../../src/music/song-service');
const { previewSongImport, applySongImport } = require('../../src/music/song-import-update');
const { buildSongsWorkbook, parseSongsFromXlsx, buildSongsCsv } = require('../../src/music/song-file-codec');
const { readZipFiles, createZip } = require('../../src/shared/xlsx-codec');
const { routes } = require('../../src/server/routes/song-routes');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(SONG_SCHEMA);
  t.after(() => db.close());
  const store = createSongStore(db);
  return {
    db,
    store,
    save: (song) => songService.saveSong(store, song),
    preview: (input) => previewSongImport(store, input),
    apply: (input, preview) => applySongImport(store, { ...input, previewToken: preview.previewToken }),
  };
}

let parser;
test.before(async () => { parser = await loadSongImportParser(); });

function textParser() {
  return parser.parseTable;
}

test('legacy and previewed imports return their counts without accumulating unused batch rows', (t) => {
  const { db, store, preview, apply } = fixture(t);
  assert.deepEqual(store.importRows([{ name: '重复导入', artist: '', categoryName: '默认' }]), {
    inserted: 1, duplicate: 0, createdCategories: 1,
  });
  assert.equal(store.importRows([{ name: '重复导入', artist: '' }]).duplicate, 1);
  const input = { rows: [{ name: '重复导入', artist: '', tags: '新标签' }, { name: '新增歌曲' }] };
  const result = apply(input, preview(input));
  assert.equal(result.inserted, 1);
  assert.equal(result.updated, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM import_batches').get().n, 0);
});

for (const operation of ['importRows', 'applyImportUpdate', 'replaceAll']) {
  test(`${operation} resolves categories by batch and does not read back every inserted song`, (t) => {
    const { db, store, preview, apply } = fixture(t);
    const rows = Array.from({ length: 5000 }, (_, index) => ({
      name: `批量歌曲 ${index}`, categoryName: `分类 ${index % 5}`, isEnabled: true,
    }));
    const input = { rows };
    const plan = operation === 'applyImportUpdate' ? preview(input) : null;
    const prepare = db.prepare.bind(db);
    const reads = [];
    let preparations = 0;
    db.prepare = (sql) => {
      preparations++;
      const statement = prepare(sql);
      if (/^\s*SELECT\b/i.test(sql)) {
        for (const method of ['get', 'all']) {
          const read = statement[method].bind(statement);
          statement[method] = (...args) => { reads.push(sql); return read(...args); };
        }
      }
      return statement;
    };
    const result = plan ? apply(input, plan) : store[operation](rows);
    assert.equal(result.inserted ?? result.count, 5000);
    if (plan) {
      assert.equal(reads.filter(sql => /\bFROM song_categories\s+ORDER BY\b/i.test(sql)).length, 1);
    }
    assert.ok(reads.length <= 14, `expected batch reads, got ${reads.length}`);
    assert.ok(preparations < 30, `expected reused write statements, got ${preparations}`);
    assert.ok(!reads.some(sql => /SELECT \* FROM songs WHERE/.test(sql)), 'batch callers do not need individual inserted rows');
    assert.equal(store.countSongs(), 5000);
    assert.equal(store.listRows().filter(song => song.category_name === '分类 0').length, 1000);
    assert.equal(store.listCategories().filter(category => category.name.startsWith('分类 ')).length, 5);
  });
}

test('replacement uses the complete table, clears old fields and preserves matched IDs and request history', (t) => {
  const { db, store, save, preview, apply } = fixture(t);
  db.exec('PRAGMA foreign_keys = ON');
  const kept = save({ name: '同歌', artist: '甲', requestPrice: '舰长', tags: '旧标签', isEnabled: false });
  const removed = save({ name: '同歌', artist: '乙' });
  for (const song of [kept, removed]) {
    db.prepare('INSERT INTO queue (song_id, song_name, artist, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(song.id, song.name, song.artist, 'fixture', 'fixture');
    db.prepare('INSERT INTO requests (song_id, song_name, artist, created_at) VALUES (?, ?, ?, ?)')
      .run(song.id, song.name, song.artist, 'fixture');
  }
  const input = { replaceAll: true, rows: [{ name: '同歌', artist: '甲', requestPrice: '' }, { name: '新歌' }] };
  const plan = preview(input);
  assert.equal(plan.counts.deleted, 1);
  assert.equal(plan.counts.updated, 1);
  assert.equal(plan.counts.inserted, 1);
  assert.equal(plan.rows.at(-1).status, 'deleted');
  assert.equal(plan.rows.at(-1).artist, '乙');
  assert.equal(plan.deletions, undefined);
  assert.equal(store.countSongs(), 2);
  const result = apply(input, plan);
  assert.equal(result.total, 2);
  assert.equal(result.deleted, 1);
  const songs = store.listRows();
  assert.equal(songs.length, 2);
  const retained = songs.find((song) => song.id === kept.id);
  assert.equal(retained.request_price, '');
  assert.equal(retained.tags, '');
  assert.equal(retained.is_enabled, 1);
  for (const table of ['queue', 'requests']) {
    const records = db.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
    assert.equal(records.length, 2);
    assert.equal(records[0].song_id, kept.id);
    assert.equal(records[1].song_id, null);
    assert.equal(records[1].artist, '乙');
  }
});

test('a deletion-only replacement batches removals and binds replacement intent to the preview token', (t) => {
  const { store, save, preview, apply } = fixture(t);
  save({ name: '保留' });
  store.importRows(Array.from({ length: 64 }, (_, index) => ({ name: `删除${index}` })));
  const input = { replaceAll: true, rows: [{ name: '保留' }] };
  const plan = preview(input);
  assert.equal(plan.canApply, true);
  assert.equal(plan.counts.updated, 0);
  assert.equal(plan.counts.deleted, 64);
  assert.throws(() => apply({ ...input, replaceAll: false }, plan), { code: 'SONG_IMPORT_PREVIEW_STALE' });
  save({ name: '刚添加' });
  assert.throws(() => apply(input, plan), { code: 'SONG_IMPORT_PREVIEW_STALE' });
  const fresh = preview(input);
  const writes = t.mock.method(StatementSync.prototype, 'run');
  apply(input, fresh);
  assert.ok(writes.mock.callCount() <= 3, `expected grouped unlinks and deletion, got ${writes.mock.callCount()} writes`);
  assert.deepEqual(store.listRows().map((song) => song.name), ['保留']);
  assert.equal(preview(input).canApply, false);
});

test('empty, invalid and conflicting replacement tables leave the old library intact', (t) => {
  const { store, save, preview, apply } = fixture(t);
  save({ name: '原歌' });
  const before = store.listRows();
  assert.throws(() => preview({ replaceAll: true, rows: [] }), { code: 'SONG_IMPORT_INPUT_INVALID' });
  assert.throws(() => preview({ replaceAll: 'true', rows: [{ name: '新歌' }] }), { code: 'SONG_IMPORT_INPUT_INVALID' });
  for (const rows of [[{ name: '' }], [{ name: '重复', tags: '甲' }, { name: '重复', tags: '乙' }]]) {
    const input = { replaceAll: true, rows };
    const plan = preview(input);
    assert.equal(plan.canApply, false);
    assert.throws(() => apply(input, plan), { code: 'SONG_IMPORT_PREVIEW_INVALID' });
    assert.deepEqual(store.listRows(), before);
  }
});

test('CSV replacement preserves multiline quoted fields and rejects the whole file on an unclosed quote', (t) => {
  const { store, preview, apply } = fixture(t);
  function replace(csv) {
    const input = { rows: textParser()(csv, { preserveMissing: true }), replaceAll: true };
    return apply(input, preview(input));
  }

  const price = '免费,\n注明"现场版"';
  replace(buildSongsCsv([{ name: '原歌', request_price: price }]));
  const [original] = store.listRows();
  assert.equal(original.request_price, price);

  const incomplete = '歌曲名字,点歌价格\n完整行,免费\n新歌,"第一行\n原歌,舰长';
  assert.throws(() => replace(incomplete), /引号/);
  assert.deepEqual(store.listRows().map((song) => song.id), [original.id]);
});

test('pasting a single song-name column keeps commas and existing queue references on replacement', (t) => {
  const { db, save, preview, apply } = fixture(t);
  const existing = save({ name: 'Fly, Away' });
  db.prepare('INSERT INTO queue (song_id, song_name, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(existing.id, existing.name, 'fixture', 'fixture');
  const text = '歌名\r\nFly, Away\r\n新歌';
  const rows = textParser()(text, { preserveMissing: true });
  assert.deepEqual(rows, textParser()(text, { preserveMissing: true, delimiter: '\t' }));
  const input = { replaceAll: true, rows };
  const plan = preview(input);
  assert.equal(plan.counts.unchanged, 1);
  assert.equal(plan.counts.deleted, 0);
  apply(input, plan);
  assert.equal(db.prepare('SELECT song_id FROM queue').get().song_id, existing.id);
});

test('replacement rolls back deleted songs, references and prior updates when a later insert fails', (t) => {
  const { db, store, save, preview, apply } = fixture(t);
  const original = save({ name: '删除项' });
  save({ name: '更新项', requestPrice: '舰长' });
  db.prepare('INSERT INTO queue (song_id, song_name, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(original.id, original.name, 'fixture', 'fixture');
  const tables = ['songs', 'song_categories', 'queue', 'requests', 'import_batches', 'settings'];
  const snapshot = () => tables.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  const input = { replaceAll: true, rows: [{ name: '更新项', requestPrice: '提督', categoryName: '新分类' }, { name: '失败' }] };
  const plan = preview(input);
  db.exec("CREATE TRIGGER reject_replacement BEFORE INSERT ON songs WHEN NEW.name = '失败' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  assert.throws(() => apply(input, plan), /fixture failure/);
  assert.deepEqual(snapshot(), before);
});

test('replacement collapses equivalent rows after applying full-row defaults', (t) => {
  const { store, save, preview, apply } = fixture(t);
  save({ name: '旧歌' });
  const input = { replaceAll: true, rows: [{ name: '新歌' }, { name: '新歌', tags: '', isEnabled: '是' }] };
  const plan = preview(input);
  assert.equal(plan.counts.inserted, 1);
  assert.equal(plan.counts.unchanged, 1);
  assert.equal(plan.counts.conflict, 0);
  const result = apply(input, plan);
  assert.equal(result.total, 2);
  assert.equal(store.countSongs(), 1);
});

test('update preview preserves omitted and blank fields and matches exact artist including disabled songs', (t) => {
  const { store, save, preview, apply } = fixture(t);
  const original = save({
    name: '同歌',
    artist: '甲',
    categoryName: '原分类',
    isEnabled: false,
    requestPrice: '舰长',
    songClip: 'BV1',
    tags: '原标签',
    language: '国语',
    note: '备注',
    sourcePlatform: 'QQ音乐',
  });
  const other = save({ name: '同歌', artist: '乙', requestPrice: '总督' });
  const input = {
    rows: [
      {
        name: '同歌',
        artist: '甲',
        requestPrice: '30元SC',
        songClip: '',
        categoryName: '',
      },
      { name: '新歌', artist: '丙', requestPrice: '免费' },
    ],
  };
  const plan = preview(input);
  assert.deepEqual(plan.counts, {
    inserted: 1,
    updated: 1,
    unchanged: 0,
    conflict: 0,
    invalid: 0,
  });
  assert.equal(plan.changes, undefined);
  assert.deepEqual(plan.rows[0].differences, [{ field: 'requestPrice', before: '舰长', after: '30元SC' }]);
  assert.equal(store.listRows().length, 2, 'preview does not mutate');
  assert.equal(apply(input, plan).updated, 1);
  const songs = store.listRows();
  const edited = songs.find((song) => song.id === original.id);
  assert.equal(edited.request_price, '30元SC');
  for (const field of ['song_clip', 'tags', 'language', 'note', 'source_platform', 'is_enabled', 'category_id']) {
    assert.equal(edited[field], original[field], field);
  }
  assert.equal(songs.find((song) => song.id === other.id).request_price, '总督');
  assert.equal(songs.length, 3);
  assert.throws(() => apply(input, plan), {
    code: 'SONG_IMPORT_PREVIEW_STALE',
  });
});

test('allow empty clears only present text fields, defaults category and preserves blank enabled values', (t) => {
  const { save, store, preview, apply } = fixture(t);
  save({
    name: '原歌',
    artist: '甲',
    requestPrice: '舰长',
    songClip: 'BV1',
    categoryName: '流行',
    tags: '标签',
    isEnabled: false,
  });
  const input = {
    rows: [
      {
        name: '原歌',
        artist: '甲',
        requestPrice: '',
        songClip: '',
        categoryName: '',
        isEnabled: '',
      },
    ],
    allowEmptyClear: true,
  };
  const plan = preview(input);
  assert.deepEqual(
    plan.rows[0].differences.map((diff) => diff.field),
    ['categoryName', 'requestPrice', 'songClip'],
  );
  apply(input, plan);
  const [song] = store.listRows();
  assert.equal(song.request_price, '');
  assert.equal(song.song_clip, '');
  assert.equal(song.category_name, '默认');
  assert.equal(song.tags, '标签');
  assert.equal(song.is_enabled, 0);
  const enabledInput = {
    rows: [{ name: '原歌', artist: '甲', isEnabled: '是' }],
  };
  apply(enabledInput, preview(enabledInput));
  assert.equal(store.listRows()[0].is_enabled, 1);
});

test('file duplicates collapse identical content and all differing identities become conflicts', (t) => {
  const { preview, apply, store } = fixture(t);
  const input = {
    rows: [
      { name: '冲突', artist: '甲', requestPrice: '舰长' },
      { name: '冲突', artist: '甲', requestPrice: '提督' },
      { name: '相同', artist: '乙', 点歌价格: '免费' },
      { name: '相同', artist: '乙', 点歌说明: '免费' },
    ],
  };
  const plan = preview(input);
  assert.deepEqual(plan.counts, {
    inserted: 1,
    updated: 0,
    unchanged: 1,
    conflict: 2,
    invalid: 0,
  });
  assert.equal(plan.canApply, false);
  assert.throws(() => apply(input, plan), {
    code: 'SONG_IMPORT_PREVIEW_INVALID',
  });
  assert.equal(store.countSongs(), 0);
  const same = { rows: input.rows.slice(2) };
  const result = apply(same, preview(same));
  assert.equal(result.inserted, 1);
  assert.equal(result.unchanged, 1);
});

test('invalid rows and conflicting price aliases are visible and block the batch', (t) => {
  const { preview, apply } = fixture(t);
  const input = {
    rows: [
      { name: '', requestPrice: '舰长' },
      { name: '长价格', requestPrice: '🎵'.repeat(501) },
      { name: '格式', requestPrice: {} },
      { name: '状态', isEnabled: '也许' },
      { name: '别名', requestPrice: '舰长', 点歌条件: '提督' },
      { name: '正常', requestPrice: 0, isEnabled: false },
    ],
  };
  const plan = preview(input);
  assert.deepEqual(plan.counts, {
    inserted: 1,
    updated: 0,
    unchanged: 0,
    conflict: 1,
    invalid: 4,
  });
  assert.equal(plan.rows[5].differences.find((diff) => diff.field === 'isEnabled').after, false);
  assert.equal(plan.rows[5].differences.find((diff) => diff.field === 'requestPrice').after, '0');
  assert.throws(() => apply(input, plan), {
    code: 'SONG_IMPORT_PREVIEW_INVALID',
  });
  for (const badInput of [
    { rows: [] },
    { rows: Array(5001).fill({ name: '歌' }) },
    { rows: [{}], allowEmptyClear: 'true' },
  ]) {
    assert.throws(() => preview(badInput), {
      code: 'SONG_IMPORT_INPUT_INVALID',
    });
  }
});

test('stale song, category, source input or clear option rejects before writes', (t) => {
  const { store, save, preview, apply } = fixture(t);
  save({ name: '原歌', requestPrice: '舰长' });
  const input = { rows: [{ name: '原歌', requestPrice: '提督' }] };
  let plan = preview(input);
  assert.throws(() => apply({ rows: [{ name: '原歌', requestPrice: '总督' }] }, plan), {
    code: 'SONG_IMPORT_PREVIEW_STALE',
  });
  assert.throws(() => apply({ ...input, allowEmptyClear: true }, plan), {
    code: 'SONG_IMPORT_PREVIEW_STALE',
  });
  save({ name: '无关新歌' });
  assert.throws(() => apply(input, plan), {
    code: 'SONG_IMPORT_PREVIEW_STALE',
  });
  plan = preview(input);
  store.ensureCategory('尚未使用的新分类');
  assert.throws(() => apply(input, plan), {
    code: 'SONG_IMPORT_PREVIEW_STALE',
  });
  assert.equal(store.listRows().find((song) => song.name === '原歌').request_price, '舰长');
});

test('new songs cannot exceed the final 5000-song library boundary while existing updates remain available', (t) => {
  const { db, store, preview, apply } = fixture(t);
  store.importRows(
    Array.from({ length: 5000 }, (_, index) => ({
      name: `歌曲${index}`,
      artist: '',
      isEnabled: true,
    })),
  );
  const input = { rows: [{ name: '第5001首' }] };
  const plan = preview(input);
  assert.equal(plan.canApply, false);
  assert.equal(plan.counts.invalid, 1);
  assert.throws(() => apply(input, plan), {
    code: 'SONG_IMPORT_PREVIEW_INVALID',
  });
  const update = { rows: [{ name: '歌曲0', requestPrice: '舰长' }] };
  apply(update, preview(update));
  assert.equal(store.countSongs(), 5000);
  db.prepare('INSERT INTO songs (name, created_at, updated_at) VALUES (?, ?, ?)').run(
    '历史超限歌曲',
    'fixture',
    'fixture',
  );
  const overLimitUpdate = { rows: [{ name: '歌曲0', requestPrice: '提督' }] };
  const overLimitPlan = preview(overLimitUpdate);
  assert.equal(overLimitPlan.canApply, false);
  assert.equal(overLimitPlan.counts.invalid, 1);
  assert.throws(() => apply(overLimitUpdate, overLimitPlan), {
    code: 'SONG_IMPORT_PREVIEW_INVALID',
  });
  const replacement = { ...overLimitUpdate, replaceAll: true };
  const replacementPlan = preview(replacement);
  assert.equal(replacementPlan.counts.deleted, 5000);
  apply(replacement, replacementPlan);
  assert.equal(store.countSongs(), 1);
});

test('write failure rolls back updates, inserted categories, rows and import batch', (t) => {
  const { db, save, store, preview, apply } = fixture(t);
  save({ name: '原歌', requestPrice: '舰长' });
  const input = {
    rows: [
      { name: '原歌', requestPrice: '提督', categoryName: '新分类' },
      { name: '失败歌曲', categoryName: '失败分类' },
    ],
  };
  const plan = preview(input);
  const before = store.listRows();
  const categories = store.listCategories();
  db.exec(
    "CREATE TRIGGER reject_import BEFORE INSERT ON songs WHEN NEW.name = '失败歌曲' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
  );
  assert.throws(() => apply(input, plan), /fixture failure/);
  assert.deepEqual(store.listRows(), before);
  assert.deepEqual(store.listCategories(), categories);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM import_batches').get().count, 0);
});

for (const format of ['CSV', 'TSV', 'XLSX']) {
  test(`${format} replacement keeps a headerless song with 可点 and a note called 歌名`, (t) => {
    const { store, save, preview, apply } = fixture(t);
    const original = save({ name: '甲', requestPrice: '旧价' });
    const songs = [
      { name: '甲', is_enabled: true, request_price: '舰长', note: '歌名' },
      { name: '乙', is_enabled: false, note: '待核对' },
    ];
    const options = { preserveMissing: true };
    let rows;
    if (format !== 'XLSX') {
      const csv = buildSongsCsv(songs).split('\n').slice(1).join('\n').replace(',是,', ',可点,');
      rows = textParser()(format === 'TSV' ? csv.replaceAll(',', '\t') : csv, options);
    } else {
      const files = readZipFiles(buildSongsWorkbook(songs));
      const sheet = 'xl/worksheets/sheet1.xml';
      files.set(sheet, files.get(sheet).replace(/<row r="1">.*?<\/row>/s, '').replace('<t>是</t>', '<t>可点</t>'));
      rows = parseSongsFromXlsx(createZip([...files]), options);
    }
    const input = { rows, replaceAll: true };
    const plan = preview(input);
    assert.deepEqual([plan.counts.updated, plan.counts.inserted, plan.counts.invalid, plan.canApply], [1, 1, 0, true]);
    apply(input, plan);
    const [first, second] = store.listRows();
    assert.deepEqual([first.id, first.name, first.is_enabled, first.request_price, first.note], [original.id, '甲', 1, '舰长', '歌名']);
    assert.deepEqual([second.name, second.is_enabled], ['乙', 0]);
  });
}

test('replacement blocks a misleading name heading when the first song is invalid or ambiguous', (t) => {
  const { preview } = fixture(t);
  const parseTable = textParser();
  const second = '海风,周青,流行,,是,国语,,,,待核对';
  const rows = parseTable(`海风,林舟,流行,,未知,国语,,,,歌名\n${second}`, { preserveMissing: true });
  const plan = preview({ rows, replaceAll: true });
  assert.equal(plan.counts.invalid, 1);
  assert.equal(plan.canApply, false);
  const flagHeading = parseTable(`海风,林舟,流行,,是否可点,国语,,,,歌名\n${second}`, { preserveMissing: true });
  assert.equal(preview({ rows: flagHeading, replaceAll: true }).canApply, false);
  const missingName = parseTable(`,,,,可点,,,,,歌名\n${second}`, { preserveMissing: true });
  assert.equal(preview({ rows: missingName, replaceAll: true }).canApply, false);
  assert.throws(() => parseTable(`歌手,林舟,曲风,,可点,国语,,,,歌名\n${second}`, { preserveMissing: true }), /表头/);
  assert.throws(() => parseTable(`歌手,,,,可点,,,,,歌名\n${second}`, { preserveMissing: true }), /表头/);
  const trailingEmptyColumn = `海风,林舟,流行,,是,国语,,,,歌名,\n${second},`;
  assert.throws(() => parseTable(trailingEmptyColumn, { preserveMissing: true }), /表头/);
  const trailingData = `海风,林舟,流行,,是,国语,,,,歌名,附加信息\n${second},补充`;
  assert.throws(() => parseTable(trailingData, { preserveMissing: true }), /表头/);
  const external = '外部编号,唱片编号,版本号,分组,,年份,版权方,片号,柜号,歌名';
  const body = 'E-1,LP-1,录音版,甲,是,2026,乙,1,2,晚航';
  assert.throws(() => parseTable(`${external}\n${body}`, { preserveMissing: true }), /表头/);
});

test('update parsing preserves missing columns and empty-name data rows across text and XLSX', (t) => {
  const { preview } = fixture(t);
  const parseTable = textParser();
  for (const separator of ['\t', ',']) {
    const rows = parseTable(`歌曲名字${separator}点歌价格\n测试${separator}舰长\n${separator}提督`, {
      preserveMissing: true,
    });
    assert.equal(rows.length, 2);
    assert.equal(Object.hasOwn(rows[0], 'isEnabled'), false);
    assert.equal(preview({ rows }).counts.invalid, 1);
  }
  assert.throws(() => parseTable('无表头\t测试歌手', { preserveMissing: true }), /完整十列/);
  assert.equal(parseTable('歌\t测试歌手\t\t\t\t\t舰长\t\t\t', { preserveMissing: true }).length, 1);
  const files = readZipFiles(
    buildSongsWorkbook([
      { name: '有效', request_price: '舰长' },
      { name: '', request_price: '提督' },
    ]),
  );
  const xml = files.get('xl/worksheets/sheet1.xml').replace(/<c r="[B-FH-J]\d+"[\s\S]*?<\/c>/g, '');
  files.set('xl/worksheets/sheet1.xml', xml);
  const rows = parseSongsFromXlsx(createZip([...files]), {
    preserveMissing: true,
  });
  assert.equal(rows.length, 2);
  assert.equal(Object.hasOwn(rows[0], '是否可点'), false);
  assert.equal(preview({ rows }).counts.invalid, 1);
});

test('a sole artist in repeated CSV and XLSX headings preserves the original song on replacement', (t) => {
  const csv = '歌名,歌手,歌手,备注\n晴天,甲,,新备注\n夜曲,,乙,新备注';
  const files = readZipFiles(buildSongsWorkbook([
    { name: '晴天', artist: '甲', note: '新备注', is_enabled: true },
    { name: '夜曲', source_platform: '乙', note: '新备注', is_enabled: true },
  ]));
  const sheet = 'xl/worksheets/sheet1.xml';
  files.set(sheet, files.get(sheet).replace('<t>核对平台</t>', '<t>歌手</t>'));
  for (const rows of [textParser()(csv, { preserveMissing: true }), parseSongsFromXlsx(createZip([...files]), { preserveMissing: true })]) {
    const { save, store, preview, apply } = fixture(t);
    const first = save({ name: '晴天', artist: '甲' });
    const second = save({ name: '夜曲', artist: '乙' });
    const input = { rows, replaceAll: true };
    const plan = preview(input);
    assert.deepEqual([plan.counts.inserted, plan.counts.deleted, plan.counts.updated], [0, 0, 2]);
    apply(input, plan);
    const songs = store.listRows().sort((a, b) => a.id - b.id);
    assert.deepEqual(songs.map(song => [song.id, song.artist, song.note]), [[first.id, '甲', '新备注'], [second.id, '乙', '新备注']]);
  }
});

test('repeated price headings retain every source cell until preview validates the row', (t) => {
  const { save, store, preview, apply } = fixture(t);
  save({ name: '旧曲', requestPrice: '原价' });
  save({ name: '只填一格', requestPrice: '原价' });
  const csv = '歌名,点歌价格,点歌价格\n旧曲,Free,Members\n同值,Free,Free\n只填一格,Free,';
  const files = readZipFiles(buildSongsWorkbook([
    { name: '旧曲', request_price: 'Free', note: 'Members' },
    { name: '同值', request_price: 'Free', note: 'Free' },
    { name: '只填一格', request_price: 'Free' },
  ]));
  const sheet = 'xl/worksheets/sheet1.xml';
  files.set(sheet, files.get(sheet).replace('<t>核对备注</t>', '<t>点歌价格</t>'));

  for (const rows of [textParser()(csv, { preserveMissing: true }), parseSongsFromXlsx(createZip([...files]))]) {
    const input = { rows, replaceAll: true };
    const plan = preview(input);
    assert.equal(plan.counts.conflict, 1);
    assert.equal(plan.rows[0].name, '旧曲');
    assert.equal(plan.canApply, false);
    assert.throws(() => apply(input, plan), { code: 'SONG_IMPORT_PREVIEW_INVALID' });
    assert.equal(store.listRows().find((song) => song.name === '旧曲').request_price, '原价');
    // Partial updates also retain the sole non-empty value before a blank duplicate.
    const valid = preview({ rows: rows.slice(1) });
    assert.deepEqual(Array.from(valid.rows, (row) => row.differences.find((d) => d.field === 'requestPrice')?.after), ['Free', 'Free']);
  }
});

test('a song workbook with pronunciation guides updates the original song ID and visible price', (t) => {
  const { save, store, preview, apply } = fixture(t);
  const original = save({ name: '東京', requestPrice: '原价' });
  const files = readZipFiles(buildSongsWorkbook([{ name: '東京', request_price: '舰长', is_enabled: true }]));
  const sheet = 'xl/worksheets/sheet1.xml';
  files.set(sheet, files.get(sheet)
    .replace('<c r="A2" t="inlineStr"><is><t>東京</t></is></c>', '<c r="A2" t="s"><v>0</v></c>')
    .replace('<t>舰长</t>', '<t>舰长</t><rPh sb="0" eb="2"><t>jiàn zhǎng</t></rPh>'));
  files.set('xl/sharedStrings.xml', '<x:sst xmlns:x="urn:test"><x:si><x:r><x:t>東</x:t></x:r><x:r><x:t>京</x:t></x:r><x:rPh sb="0" eb="2"><x:t>トウキョウ</x:t></x:rPh></x:si></x:sst>');
  const input = { replaceAll: true, rows: parseSongsFromXlsx(createZip([...files]), { preserveMissing: true }) };
  const plan = preview(input);
  assert.deepEqual([plan.counts.inserted, plan.counts.deleted, plan.counts.updated], [0, 0, 1]);
  apply(input, plan);
  const [song] = store.listRows();
  assert.deepEqual([song.id, song.name, song.request_price], [original.id, '東京', '舰长']);
});

test('a missing shared string reference cannot clear an existing price on replacement', (t) => {
  const { save, store, preview, apply } = fixture(t);
  const original = save({ name: '東京', requestPrice: '原价' });
  const files = readZipFiles(buildSongsWorkbook([{ name: '東京', request_price: '舰长', is_enabled: true }]));
  const sheet = 'xl/worksheets/sheet1.xml';
  files.set(sheet, files.get(sheet).replace('<c r="G2" t="inlineStr"><is><t>舰长</t></is></c>', '<c r="G2" t="s"><v>1</v></c>'));
  files.set('xl/sharedStrings.xml', '<sst><si><t>舰长</t></si></sst>');
  assert.throws(() => {
    const rows = parseSongsFromXlsx(createZip([...files]), { preserveMissing: true });
    const input = { rows, replaceAll: true };
    apply(input, preview(input));
  }, /Excel/);
  const [song] = store.listRows();
  assert.deepEqual([song.id, song.request_price], [original.id, '原价']);
});

test('platform export preserves stored values with CSV formula protection and XLSX text cells', () => {
  const song = {
    name: '测试',
    source_platform: '=平台,"说明"',
    is_enabled: true,
  };
  const [xlsx] = parseSongsFromXlsx(buildSongsWorkbook([song]));
  const [csv] = textParser()(buildSongsCsv([song]));
  assert.equal(xlsx['核对平台'], song.source_platform);
  assert.equal(csv.sourcePlatform, `'${song.source_platform}`);
});

for (const format of ['rows', 'xlsx']) {
  test(`${format} replacement routes reject stale requests and publish only once on success`, async (t) => {
    const { preview, store, save } = fixture(t);
    save({ name: '旧歌' });
    const signals = [];
    const context = {
      songs: {
        previewImport: preview,
        applyImport: (input) => applySongImport(store, input),
      },
      broadcastSnapshot: (reason) => signals.push(reason),
      cloudSync: { request: (scope) => signals.push(scope) },
    };
    async function call(path, body) {
      const response = {
        writeHead(status) {
          this.status = status;
        },
        end(value) {
          this.body = JSON.parse(value);
        },
      };
      await routes[`POST /api/songs/${path}`](context, { body: async () => body }, response);
      return response;
    }
    const input = {
      replaceAll: true,
      ...(format === 'xlsx'
        ? { base64: buildSongsWorkbook([{ name: '更新导入', request_price: '舰长' }]).toString('base64') }
        : { rows: [{ name: '更新导入', requestPrice: '舰长' }] }),
    };
    for (const invalid of [null, { base64: 1 }]) {
      const response = await call('import-preview', invalid);
      assert.equal(response.status, 400);
      assert.equal(response.body.error, 'SONG_IMPORT_INPUT_INVALID');
    }
    const plan = await call('import-preview', input);
    assert.equal(plan.status, 200);
    assert.equal(plan.body.data.counts.deleted, 1);
    assert.equal(signals.length, 0);
    const stale = await call('import-apply', {
      ...input,
      previewToken: 'untrusted',
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, 'SONG_IMPORT_PREVIEW_STALE');
    assert.equal(signals.length, 0);
    const applied = await call('import-apply', {
      ...input,
      previewToken: plan.body.data.previewToken,
    });
    assert.equal(applied.status, 200);
    assert.deepEqual(signals, ['songs:import', 'songs']);
    assert.equal(store.countSongs(), 1);
    assert.equal(store.listRows()[0].name, '更新导入');
  });
}
