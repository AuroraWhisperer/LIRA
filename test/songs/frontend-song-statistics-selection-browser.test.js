'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { readAdminFragmentHtml } = require('../helpers/admin-html');
const { createUiFixture } = require('../helpers/ui-edit-state-fixture');

const fixture = createUiFixture();

async function openStatistics(t) {
  const page = await fixture(t, 'song-statistics');
  await page.setContent(readAdminFragmentHtml('pages/admin/toolbox/song-statistics.html'));
  await page.addStyleTag({ path: 'public/css/admin/collapsible.css' });
  await page.addStyleTag({ path: 'public/css/admin/toolbox/song-statistics.css' });
  await page.evaluate(async () => {
    document.getElementById('otherSongStatisticsFeature').hidden = false;
    window.liraLicense = { getState: () => ({ state: 'authorized', streamer: { accountName: 'test' } }) };
    const rows = ['a', 'b', 'c', 'd'].map(stableId => ({ stableId, songName: '同名歌曲' }));
    window.queries = [];
    window.fetch = async url => {
      window.queries.push(new URL(url, location.href).searchParams);
      return Response.json({ ok: true, data: {
        rows, page: 1, totalPages: 2, pageSize: rows.length, total: 8, matched: 8, songs: 1, viewers: 1,
      } });
    };
    const { initSongStatistics } = await import('/js/admin/song-statistics.js');
    initSongStatistics();
  });
  await page.locator('#songStatsRows tr').first().waitFor();
  return page;
}

test('custom dates stay drafts until applied and a preset drops the custom bounds', async t => {
  const page = await openStatistics(t);
  const open = () => page.locator('#songStatsDateTrigger').click();
  const from = page.locator('#songStatsFromDraft');
  const to = page.locator('#songStatsToDraft');
  const apply = page.locator('#songStatsDateApply');
  const queries = () => page.evaluate(() => window.queries.map(params =>
    ['range', 'from', 'to'].map(key => params.get(key))));
  await open();
  await from.fill('2026-12-11');
  await to.fill('2026-12-10');
  assert.equal(await apply.isDisabled(), true);
  await to.fill('2026-12-12');
  await apply.click();
  await open();
  await from.fill('2026-12-01');
  await page.keyboard.press('Escape');
  await page.locator('#songStatsRefresh').click();
  await open();
  await page.locator('[data-song-range="24h"]').click();
  await open();
  await apply.click();
  const applied = ['custom', '2026-12-11', '2026-12-12'];
  assert.deepEqual(await queries(), [['all', null, null], applied, applied, ['24h', null, null]]);
});

test('reselecting today after Beijing midnight requests the new day', async t => {
  const page = await openStatistics(t);
  for (const [time, day] of [['15:59', '2026-12-11'], ['16:01', '2026-12-12']]) {
    await page.clock.setFixedTime(new Date(`2026-12-11T${time}:00Z`));
    await page.locator('#songStatsDateTrigger').click();
    await page.locator('[data-song-range="today"]').click();
    await page.locator('#songStatsDateTrigger').click();
    assert.equal(await page.locator('#songStatsFromDraft').inputValue(), day);
    await page.keyboard.press('Escape');
  }
  assert.deepEqual(await page.evaluate(() => window.queries.map(params => params.get('range'))), ['all', 'today', 'today']);
});

test('weekday readings combine adjacent hours without crossing days during keyboard navigation', async t => {
  const page = await fixture(t, 'song-statistics');
  await page.addStyleTag({ path: 'public/css/admin/toolbox/song-statistics-time.css' });
  await page.evaluate(async () => {
    const { timeChart } = await import('/js/admin/song-statistics-time.js');
    const weekdayHours = Array.from({ length: 7 }, () => Array(24).fill(0));
    weekdayHours[0][22] = 5;
    weekdayHours[0][23] = 7;
    weekdayHours[1][0] = 9;
    weekdayHours[1][23] = 3;
    document.body.append(timeChart(document.body, { weekdayHours, trend: { unit: 'month', buckets: [] } }));
  });
  const grid = page.getByRole('grid');
  const reading = async () => parseInt(await page.locator('.song-stats-hour-readout strong').textContent(), 10);
  assert.equal(await reading(), 12);
  await grid.press('ArrowDown');
  assert.equal(await reading(), 3);
  await grid.getByRole('gridcell').first().hover();
  assert.equal(await reading(), 0);
  await grid.getByRole('rowheader').first().hover();
  assert.equal(await reading(), 3);
  await grid.press('Home');
  assert.equal(await reading(), 9);
});

test('releasing a marquee over the sticky header excludes the fully covered row', async t => {
  const page = await openStatistics(t);
  await page.addStyleTag({ content: `
    #songStatsTableWrap { height: 100px; overflow: auto; }
    #songStatsTable { border-spacing: 0; }
    #songStatsTable :is(th, td) { height: 32px; padding: 0; }
  ` });
  const { x, y, top } = await page.locator('#songStatsTableWrap').evaluate(surface => {
    const rows = surface.querySelectorAll('tbody tr');
    surface.scrollTop = rows[0].offsetHeight;
    // Release before the first auto-scroll frame can expose the covered row.
    window.requestAnimationFrame = () => 0;
    const cell = rows[2].cells[2].getBoundingClientRect();
    return { x: cell.left + 5, y: cell.top + 10, top: surface.getBoundingClientRect().top };
  });
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, top + 2);
  await page.mouse.up();
  assert.deepEqual(await page.locator('#songStatsRows input:checked').evaluateAll(inputs => inputs.map(input => input.value)), ['b', 'c']);
});

test('song detail row clicks and Ctrl marquee determine the IDs submitted for deletion', async t => {
  const page = await openStatistics(t);
  const rows = page.locator('#songStatsRows tr');
  const checked = () => page.locator('#songStatsRows input:checked').evaluateAll(inputs => inputs.map(input => input.value));
  await rows.nth(1).getByText('同名歌曲').click();
  assert.deepEqual(await checked(), ['b']);
  await page.keyboard.down('Control');
  await rows.first().getByRole('checkbox').hover();
  await page.mouse.down();
  await rows.nth(2).getByText('同名歌曲').hover();
  await page.mouse.up();
  await page.keyboard.up('Control');
  assert.deepEqual(await checked(), ['a', 'c']);
  await page.locator('#songStatsDeleteSelected').click();
  await page.locator('.lira-confirm-confirm').click();
  await page.waitForFunction(() => window.pendingSaves.length);
  await rows.last().getByText('同名歌曲').click();
  const next = await page.locator('#songStatsNext').boundingBox();
  await page.mouse.click(next.x + next.width / 2, next.y + next.height / 2);
  assert.equal(await page.evaluate(() => window.queries.length), 1);
  assert.deepEqual(await checked(), ['a', 'c']);
  assert.deepEqual(await page.evaluate(() => window.pendingSaves.map(save => save.body.stableIds)), [['a', 'c']]);
  await page.evaluate(() => window.pendingSaves[0].resolve({ data: { deleted: 2 } }));
  await page.locator('#songStatsNext').click();
  assert.equal(await page.evaluate(() => window.queries.at(-1).get('page')), '2');
});
