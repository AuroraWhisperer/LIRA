'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { readAdminFragmentHtml } = require('../helpers/admin-html');
const { createUiFixture } = require('../helpers/ui-edit-state-fixture');
const fixture = createUiFixture();

test('ranking panel shows a shared snapshot on warm reopen and clears the old room on cold reopen', async t => {
  const page = await fixture(t, 'rankings');
  const ready = roomId => ({ version: roomId, status: 'ready', room: { roomId },
    boards: ['hot', 'hot-new', 'popular', 'popular-area'].map(id => ({
      id, title: id, status: 'ready', limit: 50, rows: [{ roomId, rank: 1, score: 10 }],
    })) });
  await page.evaluate(async html => {
    document.body.innerHTML = `<main id="liveComponentsPage">${html}</main>`;
    window.fetch = () => new Promise(resolve => {
      window.replyRankings = data => {
        window.replyRankings = null;
        resolve({ ok: true, json: async () => ({ ok: true, data }) });
      };
    });
    const { initLiveRankings } = await import('/js/admin/live-rankings.js');
    document.getElementById('liveRankingsFeature').hidden = false;
    initLiveRankings();
  }, readAdminFragmentHtml('pages/admin/live-components/live-rankings.html'));
  const panel = page.locator('#liveRankingsFeature');
  const show = visible => panel.evaluate((root, visible) => { root.hidden = !visible; }, visible);
  const reply = async data => {
    await page.waitForFunction(() => Boolean(window.replyRankings));
    await page.evaluate(data => window.replyRankings(data), data);
  };
  const displayed = () => panel.evaluate(root => {
    const room = root.querySelector('[data-rankings="room-id"]');
    return {
      room: room.checkVisibility() ? room.textContent.match(/\d+/)?.[0] : null,
      rows: [...root.querySelectorAll('.ranking-list .ranking-row')].filter(row => row.checkVisibility()).length,
      hasStatus: Boolean(root.querySelector('[role="status"]').textContent.trim()),
    };
  });
  await reply(ready('101'));
  await page.evaluate(async () => {
    const { subscribeLiveRankings } = await import('/js/admin/live-rankings-client.js');
    window.stopOther = subscribeLiveRankings(() => {});
  });
  await show(false);
  await show(true);
  assert.deepEqual(await displayed(), { room: '101', rows: 4, hasStatus: false });

  await show(false);
  await page.evaluate(() => window.stopOther());
  await show(true);
  await page.waitForFunction(() => Boolean(window.replyRankings));
  const pending = await displayed();
  await reply({ version: 'loading-202', status: 'loading', room: null, boards: [] });
  const loading = await displayed();
  await reply(ready('202'));
  assert.deepEqual(await displayed(), { room: '202', rows: 4, hasStatus: false });
  assert.deepEqual(loading, { room: null, rows: 0, hasStatus: true });
  assert.deepEqual(pending, loading, 'the first reply for the new room is still in flight');
});

test('the desktop projection settings save the edited field while the live overview shows all ranks', async t => {
  const page = await fixture(t, 'rankings');
  await page.evaluate(async html => {
    document.body.innerHTML = `<main id="liveComponentsPage">${html}</main>`;
    const snapshot = { version: 'r1', status: 'ready', room: { roomId: '1' },
      boards: ['hot', 'hot-new', 'popular', 'popular-area'].map(id => ({
        id, title: id, status: 'ready', limit: 50, rows: [{ roomId: '9', rank: 1, score: 20 }],
      })) };
    window.fetch = async () => ({ ok: true, json: async () => ({ ok: true, data: snapshot }) });
    const { receiveComponentSettings } = await import('/js/admin/component-settings-sync.js');
    receiveComponentSettings({ liveRankingsRange: 'nearby', liveRankingsTheme: 'dark', liveRankingsColumns: '4' });
    const { initLiveRankings } = await import('/js/admin/live-rankings.js');
    document.getElementById('liveRankingsFeature').hidden = false;
    initLiveRankings();
  }, readAdminFragmentHtml('pages/admin/live-components/live-rankings.html'));
  const settings = page.locator('[data-rankings="settings"]');
  await settings.locator(':scope > summary').click();
  const theme = settings.locator('[data-component-parameter="theme"]');
  assert.equal(await theme.inputValue(), 'dark');
  await theme.selectOption('transparent');
  await page.waitForFunction(() => window.pendingSaves.length === 1);
  const saved = await page.evaluate(() => {
    const { url, body, resolve } = window.pendingSaves[0];
    const { base, ...patch } = body;
    resolve({ data: { settings: { ...patch, liveRankingsRange: 'nearby', liveRankingsColumns: '4' } } });
    return { url, body };
  });
  assert.deepEqual(saved, { url: '/api/settings', body: { liveRankingsTheme: 'transparent', base: { liveRankingsTheme: 'dark' } } });
  assert.equal(await page.locator('[data-rankings="boards"] .ranking-list .ranking-row:visible').count(), 4);
});

test('choosing a single board keeps the multi-board column setting and fills the output width', async t => {
  const page = await fixture(t, 'rankings');
  await page.addStyleTag({ path: require.resolve('../../public/css/shared/live-rankings.css') });
  const widths = await page.evaluate(async () => {
    const { rankingSelection } = await import('/js/shared/live-rankings.js');
    const { createRankingsView } = await import('/js/shared/live-rankings-view.js');
    const root = document.createElement('div');
    document.body.append(root);
    const view = createRankingsView(root, { scrollable: true });
    const config = { columns: '4', showHot: true, showNew: true };
    const data = { boards: ['hot', 'hot-new'].map(id => ({ id, title: id, status: 'ready', rows: [] })) };
    view.update(data, config);
    const card = root.querySelectorAll('.ranking-card')[1];
    const multi = card.clientWidth;
    Object.assign(config, rankingSelection('hot-new'));
    view.update(data, config);
    const single = card.getBoundingClientRect().width;
    const available = root.getBoundingClientRect().width;
    view.dispose();
    return { multi, single, available, saved: config.columns };
  });
  assert.equal(widths.saved, '4');
  assert.ok(widths.single > widths.multi);
  assert.equal(widths.single, widths.available);
});

test('ranking failures have one status owner while cached rows retain their rank context', async t => {
  const page = await fixture(t, 'rankings');
  await page.evaluate(async () => {
    const { createRankingsView } = await import('/js/shared/live-rankings-view.js');
    document.body.innerHTML = '<div id="admin"></div><div id="overlay"></div>';
    const admin = createRankingsView(document.getElementById('admin'), { scrollable: true, statusExternallyRendered: true });
    const overlay = createRankingsView(document.getElementById('overlay'), { scrollable: true });
    window.updateRankings = (snapshot, range = 'all') => { admin.update(snapshot, { range }); overlay.update(snapshot, { range }); };
    window.disposeRankings = () => { admin.dispose(); overlay.dispose(); };
  });
  const board = { id: 'hot', title: '测试榜单', unit: '热度值', limit: 50, rows: [], current: null };
  for (const status of ['loading', 'unavailable', 'stale']) {
    await page.evaluate(snapshot => window.updateRankings(snapshot), { status, message: 'synthetic status',
      boards: [{ ...board, status: status === 'stale' ? 'unavailable' : status, message: 'synthetic status' }] });
    assert.equal(await page.locator('#admin .ranking-empty:visible, #admin .ranking-distance:visible, #admin .ranking-freshness:visible').count(), 0);
    assert.equal(await page.locator('#overlay .ranking-empty:visible, #overlay .ranking-distance:visible, #overlay .ranking-freshness:visible').count(), 1);
  }
  const firstFailure = { status: 'ready', boards: [{ ...board, status: 'stale' }] };
  for (const range of ['all', 'nearby']) {
    await page.evaluate(([snapshot, range]) => window.updateRankings(snapshot, range), [firstFailure, range]);
    for (const host of ['#admin', '#overlay']) {
      assert.match(await page.locator(`${host} .ranking-empty:visible`).innerText(), /连接.*重试/);
    }
  }
  const current = { roomId: '25', uid: '1', rank: 1, name: '测试直播间', score: 3210, avatarUrl: '' };
  await page.evaluate(snapshot => window.updateRankings(snapshot), { status: 'stale', message: 'synthetic status', room: { roomId: '25' },
    boards: [{ ...board, status: 'stale', message: 'synthetic status', rows: [current], current }] });
  for (const host of ['#admin', '#overlay']) {
    assert.equal(await page.locator(`${host} .ranking-list .ranking-row`).count(), 1);
    assert.equal(await page.locator(`${host} .ranking-distance`).isVisible(), true);
    assert.equal(await page.locator(`${host} .ranking-freshness`).isVisible(), true);
    assert.equal(await page.locator(`${host} .ranking-empty`).isVisible(), false);
  }
  await page.evaluate(() => window.disposeRankings());
});

test('nearby mode marks the unranked room distance as delayed even with no visible neighbors', async t => {
  const page = await fixture(t, 'rankings');
  await page.evaluate(async () => {
    const { createRankingsView } = await import('/js/shared/live-rankings-view.js');
    const root = document.createElement('div');
    document.body.replaceChildren(root);
    let now = 10000;
    const view = createRankingsView(root, { now: () => now });
    const board = { id: 'hot', title: '热门', unit: '热度值', limit: 50, updatedAt: now,
      current: { roomId: '2', rank: null, distance: 38 }, rows: [{ roomId: '1', rank: 1, score: 90 }] };
    window.showBoard = (status, age) => {
      now = board.updatedAt + age;
      view.update({ status: 'ready', boards: [{ ...board, status }] }, { range: 'nearby' });
    };
    window.showBoard('ready', 0);
  });
  const delayed = page.locator('.ranking-freshness');
  assert.equal(await page.locator('.ranking-list .ranking-row').count(), 0);
  assert.match(await page.locator('.ranking-distance').innerText(), /38/);
  assert.equal(await delayed.isVisible(), false);
  for (const [status, age] of [['ready', 6000], ['stale', 500]]) {
    await page.evaluate(([status, age]) => window.showBoard(status, age), [status, age]);
    assert.equal(await delayed.isVisible(), true);
  }
});
