'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createUiFixture } = require('../helpers/ui-edit-state-fixture');
const { readAdminFragmentHtml } = require('../helpers/admin-html');
const { DatabaseSync } = require('node:sqlite');
const { SONG_SCHEMA } = require('../../src/storage/schema');
const { createSongStore } = require('../../src/storage/song-store');
const songService = require('../../src/music/song-service');
const { previewSongImport, applySongImport } = require('../../src/music/song-import-update');

const fixture = createUiFixture();

async function open(t) {
  const page = await fixture(t, 'song-editor');
  await page.setContent(`<div id="songAssistantPage" class="main-page active">${readAdminFragmentHtml('pages/admin/song/library.html')}</div>`);
  await page.evaluate(async () => {
    const { createSongs } = await import('/js/admin/songs.js');
    window.library = [
      { id: 1, name: '歌曲甲', artist: '歌手甲', language: '国语', is_enabled: true },
      { id: 2, name: '歌曲乙', artist: '歌手乙', language: '英语', is_enabled: true },
    ];
    const filters = [new Set(), new Set(), new Set()];
    window.songState = { reloadSongs() {}, reloadAll() {}, reloadState() {} };
    window.songs = createSongs({ state: window.songState });
    window.songs.initSongForm();
    window.renderSongs = (songs) => window.songs.renderSongs(songs, ...filters);
    window.renderSongs(window.library);
  });
  return page;
}

test('song category filter splits stored categories and retains choices on refresh', async (t) => {
  const page = await open(t);
  await page.evaluate(() => {
    window.categoryRows = [
      { name: '儿歌; 流行；儿歌' },
      { name: '儿歌；甜歌' },
      { name: '流行，R&B' },
    ];
    window.filterChanges = [];
    window.songState.reloadSongs = () => window.filterChanges.push(window.songs.readSongFilters().categories);
    window.songs.renderCategoryFilter(window.categoryRows);
  });
  await page.locator('#categoryFilter summary').click();
  const options = page.locator('#categoryFilterOptions');
  assert.deepEqual(
    await options.locator('input').evaluateAll((inputs) => inputs.map((input) => input.value).sort()),
    ['儿歌', '流行', '甜歌', 'R&B'].sort(),
  );
  for (const name of ['儿歌', '流行']) {
    await options.getByRole('checkbox', { name, exact: true }).check();
  }
  assert.deepEqual(await page.evaluate(() => window.filterChanges), [['儿歌'], ['儿歌', '流行']]);
  await page.evaluate(() => window.songs.renderCategoryFilter(window.categoryRows));
  assert.equal(await options.locator('input:checked').count(), 2);
  await page.locator('#clearCategoryFilter').click();
  assert.equal(await options.locator('input:checked').count(), 0);
  assert.deepEqual(await page.evaluate(() => window.filterChanges), [['儿歌'], ['儿歌', '流行'], []]);
});

test('a large song library renders every song and keeps delegated actions and filters consistent', async (t) => {
  const page = await open(t);
  await page.evaluate(() => {
    window.library = Array.from({ length: 5000 }, (_, index) => ({
      id: index + 1, name: `歌曲 ${index + 1}`, artist: '测试歌手', is_enabled: true,
    }));
    window.renderSongs(window.library);
    window.firstSongRow = document.querySelector('#songsTable tr');
    window.artistOption = document.querySelector('#artistFilter option[value="测试歌手"]');
    for (let count = 0; count < 3; count++) window.renderSongs(window.library.map(song => ({ ...song })));
  });
  assert.equal(await page.locator('#songsTable tr').count(), 5000);
  assert.equal(await page.evaluate(() => window.firstSongRow === document.querySelector('#songsTable tr')), true);
  assert.equal(await page.evaluate(() => window.artistOption === document.querySelector('#artistFilter option[value="测试歌手"]')), true);
  assert.equal(await page.locator('[data-edit-song="5000"]').count(), 1);
  assert.equal(await page.locator('[data-edit-song="101"]').count(), 1);
  await page.locator('[data-edit-song="101"]').dispatchEvent('click');
  await page.waitForFunction(() => document.getElementById('songId').value === '101');
  assert.equal(await page.locator('#songName').inputValue(), '歌曲 101');
  await page.locator('[data-add-song="101"]').dispatchEvent('click');
  await page.waitForFunction(() => window.pendingSaves.length === 1);
  assert.deepEqual(await page.evaluate(() => window.pendingSaves.map(({ url, body }) => [url, body.songId, body.songName])), [
    ['/api/queue/add', 101, '歌曲 101'],
  ]);
  await page.evaluate(() => {
    window.pendingSaves[0].resolve({ ok: true });
    window.library[100].name = '已改名的歌曲';
    window.renderSongs(window.library);
  });
  assert.equal(await page.locator('#songsTable tr').count(), 5000, 'refresh keeps the complete library');
  assert.equal(await page.locator('#songsTable tr').nth(100).locator('strong').textContent(), '已改名的歌曲');
  assert.equal(await page.evaluate(() => window.firstSongRow === document.querySelector('#songsTable tr')), true,
    'editing one song keeps unaffected rows mounted');
});

test('deleting the last song refreshes the complete library', async (t) => {
  const page = await open(t);
  await page.evaluate(() => {
    window.library = Array.from({ length: 201 }, (_, index) => ({ id: index + 1, name: `歌曲 ${index + 1}`, is_enabled: true }));
    window.songState.reloadAll = () => {
      window.library.pop();
      window.renderSongs(window.library);
    };
    window.renderSongs(window.library);
  });
  assert.equal(await page.locator('#songsTable tr').count(), 201);
  await page.locator('[data-delete-song="201"]').dispatchEvent('click');
  await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await page.waitForFunction(() => window.pendingSaves.length === 1);
  assert.deepEqual(await page.evaluate(() => window.pendingSaves.map(({ url, body }) => [url, body.id])), [
    ['/api/songs/delete', '201'],
  ]);
  await page.evaluate(() => window.pendingSaves[0].resolve({ ok: true }));
  await page.waitForFunction(() => document.querySelectorAll('#songsTable tr').length === 200);
  assert.equal(await page.locator('[data-delete-song="201"]').count(), 0);
  assert.equal(await page.locator('[data-edit-song="200"]').count(), 1);
});

test('a hidden library renders only the latest received result when both pages become visible', async (t) => {
  const page = await open(t);
  await page.evaluate(() => {
    document.getElementById('songAssistantPage').classList.remove('active');
    document.getElementById('songsPage').hidden = true;
    window.tableChanges = 0;
    window.tableObserver = new MutationObserver(() => window.tableChanges++);
    window.tableObserver.observe(document.getElementById('songsTable'), { childList: true });
    window.renderSongs([{ id: 3, name: '较早的结果', artist: '较早的歌手', is_enabled: true }]);
    window.renderSongs([{ id: 4, name: '最新的结果', artist: '最新的歌手', is_enabled: true }]);
  });
  assert.equal(await page.evaluate(() => window.tableChanges), 0);
  assert.equal(await page.locator('[data-edit-song="1"]').count(), 1);
  assert.equal(await page.locator('#artistFilter option[value="最新的歌手"]').count(), 0);
  await page.evaluate(() => document.getElementById('songAssistantPage').classList.add('active'));
  assert.equal(await page.evaluate(() => window.tableChanges), 0);
  await page.evaluate(() => { document.getElementById('songsPage').hidden = false; });
  await page.waitForFunction(() => document.querySelector('[data-edit-song="4"]'));
  assert.equal(await page.locator('[data-edit-song="3"]').count(), 0);
  assert.equal(await page.locator('#artistFilter option[value="最新的歌手"]').count(), 1);
  assert.equal(await page.evaluate(() => window.tableChanges), 1);
  await page.evaluate(() => window.tableObserver.disconnect());
});

for (const switchSong of [false, true]) test(`deleting the edited song ${switchSong ? 'preserves a later edit' : 'resets the editor'}`, async (t) => {
  const page = await open(t);
  await page.locator('[data-edit-song="1"]').dispatchEvent('click');
  await page.waitForFunction(() => document.getElementById('songId').value === '1');
  await page.locator('[data-delete-song="1"]').dispatchEvent('click');
  await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await page.waitForFunction(() => window.pendingSaves.length === 1);
  if (switchSong) {
    await page.locator('[data-edit-song="2"]').dispatchEvent('click');
    await page.waitForFunction(() => document.getElementById('songId').value === '2');
    await page.locator('#songName').fill('新的未保存草稿');
  }
  await page.evaluate(() => window.pendingSaves[0].resolve({ ok: true }));
  await page.waitForFunction(() => window.messages.length === 1);
  assert.equal(await page.locator('#songId').inputValue(), switchSong ? '2' : '');
  assert.equal(await page.locator('#songName').inputValue(), switchSong ? '新的未保存草稿' : '');
});

test('a complete library refresh resets the editor only when its song was removed', async (t) => {
  const page = await open(t);
  await page.evaluate(() => {
    window.renderComplete = (songs) => window.songs.renderSongs(songs, new Set(), new Set(), new Set(), { complete: true });
    window.renderComplete(window.library);
  });
  await page.locator('[data-edit-song="1"]').dispatchEvent('click');
  await page.waitForFunction(() => document.getElementById('songId').value === '1');
  await page.evaluate(() => window.renderSongs([window.library[1]]));
  assert.equal(await page.locator('#songId').inputValue(), '1', 'a filtered result is not treated as a deletion');
  await page.evaluate(() => window.renderComplete([{ ...window.library[0], request_price: '30', is_enabled: false }, window.library[1]]));
  assert.equal(await page.locator('#songRequestPrice').inputValue(), '30');
  assert.equal(await page.locator('#songIsEnabled').inputValue(), 'false');
  await page.evaluate(() => window.renderComplete([window.library[1]]));
  assert.equal(await page.locator('#songId').inputValue(), '');
  await page.evaluate(() => {
    document.getElementById('songId').value = '3';
    window.renderComplete([window.library[1]]);
  });
  assert.equal(await page.locator('#songId').inputValue(), '3', 'a newly saved song not yet listed stays in the editor');
});

for (const editedPrice of [null, '20']) test(`a dirty song form preserves imported fields${editedPrice ? ' and an explicit price draft' : ''}`, async (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec(SONG_SCHEMA);
  t.after(() => db.close());
  const store = createSongStore(db);
  const song = songService.saveSong(store, { name: '合并测试', requestPrice: '10', isEnabled: true });
  const page = await open(t);
  if (!editedPrice) await page.locator('#enabledFilter').selectOption('true');
  const refresh = async () => {
    const filters = await page.evaluate(() => window.songs.readSongFilters());
    await page.evaluate(({ rows, complete }) => {
      window.songs.renderSongs(rows, new Set(), new Set(), new Set(), { complete });
    }, { rows: songService.listSongs(store, filters), complete: !filters.enabledOnly });
  };
  await refresh();
  await page.locator(`[data-edit-song="${song.id}"]`).dispatchEvent('click');
  await page.waitForFunction((id) => document.getElementById('songId').value === String(id), song.id);
  await page.locator('#songNote').fill('my note');
  if (editedPrice) await page.locator('#songRequestPrice').fill(editedPrice);
  await page.locator('#songNote').evaluate((input) => { input.focus(); input.setSelectionRange(0, 2); });

  const input = { replaceAll: true, rows: [{ name: song.name, requestPrice: '30', isEnabled: false, note: 'imported note' }] };
  const preview = previewSongImport(store, input);
  assert.equal(applySongImport(store, { ...input, previewToken: preview.previewToken }).updated, 1);
  await refresh();
  await refresh();
  if (!editedPrice) assert.equal(await page.locator(`[data-edit-song="${song.id}"]`).count(), 0);
  assert.deepEqual(await page.locator('#songNote').evaluate((input) => [input.selectionStart, input.selectionEnd]), [0, 2],
    'refresh must not replace the active draft input and move its selection');
  await page.getByRole('button', { name: '保存歌曲', exact: true }).click();
  await page.waitForFunction(() => window.pendingSaves.length === 1);
  const saved = songService.saveSong(store, await page.evaluate(() => window.pendingSaves[0].body));
  await page.evaluate((data) => window.pendingSaves[0].resolve({ ok: true, data }), saved);
  await page.waitForFunction(() => document.getElementById('songName').value === '');
  const row = db.prepare('SELECT request_price, is_enabled, note FROM songs WHERE id = ?').get(song.id);
  assert.deepEqual([row.request_price, row.is_enabled, row.note], [editedPrice || '30', 0, 'my note']);
});

test('song editing protects drafts when changing songs or clearing the form', async (t) => {
  const page = await open(t);
  await page.locator('[data-edit-song="1"]').dispatchEvent('click');
  await page.waitForFunction(() => document.getElementById('songId').value === '1');
  await page.locator('#songName').fill('未保存的标题');
  await page.locator('[data-edit-song="1"]').dispatchEvent('click');
  assert.equal(await page.locator('[role="dialog"]').count(), 0);
  assert.equal(await page.locator('#songName').inputValue(), '未保存的标题');
  await page.locator('[data-edit-song="2"]').dispatchEvent('click');
  await page.getByRole('button', { name: '继续编辑', exact: true }).click();
  await page.locator('.lira-confirm-backdrop').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#songName').inputValue(), '未保存的标题');
  await page.locator('[data-edit-song="2"]').dispatchEvent('click');
  await page.getByRole('button', { name: '放弃修改', exact: true }).click();
  await page.locator('.lira-confirm-backdrop').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#songName').inputValue(), '歌曲乙');
  await page.locator('#songNote').fill('新备注');
  await page.locator('#resetSongForm').click();
  await page.getByRole('button', { name: '继续编辑', exact: true }).click();
  await page.locator('.lira-confirm-backdrop').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#songNote').inputValue(), '新备注');
  await page.locator('#resetSongForm').click();
  await page.getByRole('button', { name: '放弃修改', exact: true }).click();
  await page.locator('.lira-confirm-backdrop').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#songName').inputValue(), '');
  await page.locator('[data-edit-song="1"]').dispatchEvent('click');
  await page.waitForFunction(() => document.getElementById('songId').value === '1');
  assert.equal(await page.locator('[role="dialog"]').count(), 0);
});

test('a completed song save clears the unchanged submitted form', async (t) => {
  const page = await open(t);
  await page.locator('#songName').fill('新歌曲');
  await page.getByRole('button', { name: '保存歌曲', exact: true }).click();
  await page.waitForFunction(() => window.pendingSaves.length === 1);
  await page.evaluate(() => window.pendingSaves[0].resolve({ ok: true, data: { id: 3 } }));
  await page.waitForFunction(() => window.messages.length === 1);
  assert.equal(await page.locator('#songName').inputValue(), '');
  assert.equal(await page.locator('#songId').inputValue(), '');
});

test('a completed song save preserves later edits and advances the saved baseline', async (t) => {
  const page = await open(t);
  await page.locator('[data-edit-song="1"]').dispatchEvent('click');
  await page.waitForFunction(() => document.getElementById('songId').value === '1');
  await page.locator('#songName').fill('保存的标题');
  await page.getByRole('button', { name: '保存歌曲', exact: true }).click();
  await page.waitForFunction(() => window.pendingSaves.length === 1);
  await page.locator('#songName').fill('保存期间继续编辑的标题');
  await page.evaluate(() => window.pendingSaves[0].resolve({ ok: true, data: { id: 1 } }));
  await page.waitForFunction(() => window.messages.length === 1);
  assert.equal(await page.locator('#songName').inputValue(), '保存期间继续编辑的标题');
  assert.equal(await page.locator('#songId').inputValue(), '1');
  await page.locator('#resetSongForm').click();
  await page.getByRole('button', { name: '继续编辑', exact: true }).click();
  await page.locator('.lira-confirm-backdrop').waitFor({ state: 'detached' });
  await page.locator('#songName').fill('保存的标题');
  await page.locator('[data-edit-song="2"]').dispatchEvent('click');
  await page.waitForFunction(() => document.getElementById('songId').value === '2');
  assert.equal(await page.locator('[role="dialog"]').count(), 0);
});

test('later edits to a newly saved song keep its id for the next save', async (t) => {
  const page = await open(t);
  await page.locator('#songName').fill('新歌曲');
  await page.getByRole('button', { name: '保存歌曲', exact: true }).click();
  await page.waitForFunction(() => window.pendingSaves.length === 1);
  await page.locator('#songName').fill('新歌曲的后续标题');
  await page.locator('#songForm').dispatchEvent('submit');
  assert.equal(await page.evaluate(() => window.pendingSaves.length), 1, 'a pending save cannot dispatch another write');
  assert.equal(await page.getByRole('button', { name: '保存歌曲', exact: true }).isDisabled(), true);
  await page.evaluate(() => window.pendingSaves[0].resolve({ ok: true, data: { id: 3 } }));
  await page.waitForFunction(() => document.getElementById('songId').value === '3');
  assert.equal(await page.locator('#songName').inputValue(), '新歌曲的后续标题');
  await page.getByRole('button', { name: '保存歌曲', exact: true }).click();
  await page.waitForFunction(() => window.pendingSaves.length === 2);
  assert.deepEqual(await page.evaluate(() => {
    const { id, name } = window.pendingSaves[1].body;
    return { id, name };
  }), { id: '3', name: '新歌曲的后续标题' });
  await page.evaluate(() => window.pendingSaves[1].resolve({ ok: true, data: { id: 3 } }));
  await page.waitForFunction(() => document.getElementById('songName').value === '');
});

test('a failed song save releases the submit control and preserves the draft for retry', async (t) => {
  const page = await open(t);
  await page.evaluate(() => {
    window.addEventListener('unhandledrejection', (event) => {
      if (event.reason.message !== 'synthetic save failure') return;
      event.preventDefault();
      window.saveRejected = true;
    });
  });
  await page.locator('#songName').fill('待重试的歌曲');
  const save = page.getByRole('button', { name: '保存歌曲', exact: true });
  await save.click();
  await page.waitForFunction(() => window.pendingSaves.length === 1);
  await page.evaluate(() => window.pendingSaves[0].reject(new Error('synthetic save failure')));
  await page.waitForFunction(() => window.saveRejected);
  assert.equal(await save.isDisabled(), false);
  assert.equal(await page.locator('#songName').inputValue(), '待重试的歌曲');
  await save.click();
  await page.waitForFunction(() => window.pendingSaves.length === 2);
  await page.evaluate(() => window.pendingSaves[1].resolve({ ok: true, data: { id: 3 } }));
  await page.waitForFunction(() => document.getElementById('songName').value === '');
});

test('an earlier save cannot clear a different song or a reopened editor', async (t) => {
  const page = await open(t);
  await page.locator('[data-edit-song="1"]').dispatchEvent('click');
  await page.waitForFunction(() => document.getElementById('songId').value === '1');
  await page.getByRole('button', { name: '保存歌曲', exact: true }).click();
  await page.waitForFunction(() => window.pendingSaves.length === 1);
  await page.locator('[data-edit-song="2"]').dispatchEvent('click');
  await page.waitForFunction(() => document.getElementById('songId').value === '2');
  await page.evaluate(() => window.pendingSaves[0].resolve({ ok: true, data: { id: 1 } }));
  await page.waitForFunction(() => window.messages.length === 1);
  assert.equal(await page.locator('#songId').inputValue(), '2');
  assert.equal(await page.locator('#songName').inputValue(), '歌曲乙');

  await page.getByRole('button', { name: '保存歌曲', exact: true }).click();
  await page.waitForFunction(() => window.pendingSaves.length === 2);
  await page.locator('#resetSongForm').click();
  await page.locator('[data-edit-song="2"]').dispatchEvent('click');
  await page.waitForFunction(() => document.getElementById('songId').value === '2');
  await page.evaluate(() => window.pendingSaves[1].resolve({ ok: true, data: { id: 2 } }));
  await page.waitForFunction(() => window.messages.length === 2);
  assert.equal(await page.locator('#songId').inputValue(), '2');
  assert.equal(await page.locator('#songName').inputValue(), '歌曲乙');
});

test('song filter candidates survive filtering and refresh after clearing all filters', async (t) => {
  const page = await open(t);
  await page.locator('#artistFilter').selectOption('歌手甲');
  await page.evaluate(() => window.renderSongs([window.library[0]]));
  const candidates = (id) => page.locator(`#${id} option:not([value=""])`).allTextContents();
  assert.deepEqual(await candidates('artistFilter'), ['歌手甲', '歌手乙']);
  assert.deepEqual(await candidates('languageFilter'), ['国语', '英语']);
  await page.locator('#artistFilter').selectOption('歌手乙');
  await page.locator('#languageFilter').selectOption('英语');
  await page.evaluate(() => window.renderSongs([window.library[1]]));
  assert.equal(await page.locator('#artistFilter').inputValue(), '歌手乙');
  assert.equal(await page.locator('#languageFilter').inputValue(), '英语');
  await page.locator('#artistFilter').selectOption('');
  await page.locator('#languageFilter').selectOption('');
  await page.evaluate(() => window.renderSongs([window.library[1]]));
  assert.deepEqual(await candidates('artistFilter'), ['歌手乙']);
  assert.deepEqual(await candidates('languageFilter'), ['英语']);
});
