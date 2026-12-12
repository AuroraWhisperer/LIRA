'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createUiFixture } = require('../helpers/ui-edit-state-fixture');

const fixture = createUiFixture();
const html = fs.readFileSync(path.resolve('public/pages/admin/gifts/history.html'), 'utf8');

async function openHistory(t) {
  const page = await fixture(t, 'gift-history-selection');
  await page.setContent(`<style>
    [hidden] { display: none !important; }
    #giftHistoryScroll { position: relative; height: 260px; overflow: auto; }
    table { width: 800px; border-collapse: collapse; }
    td { height: 40px; padding: 0; user-select: none; }
    td:first-child { width: 40px; }
    .table-selection-marquee { position: absolute; pointer-events: none; }
  </style>${html}`);
  await page.evaluate(async () => {
    const drawer = document.getElementById('giftHistoryDrawer');
    drawer.inert = false;
    drawer.removeAttribute('aria-hidden');
    window.historyState = {
      items: Array.from({ length: 100 }, (_, index) => ({ eventId: `gift-${index}` })),
      selected: new Set(),
      filters: {},
      total: 100,
      partial: false,
      viewRevision: 'synthetic',
    };
    window.renderRows = () => {
      document.getElementById('giftHistoryBody').innerHTML = historyState.items
        .map(
          ({ eventId }) =>
            `<tr data-event-id="${eventId}"><td><input type="checkbox" data-gift-select="${eventId}"></td><td colspan="6">${eventId}</td></tr>`,
        )
        .join('');
    };
    renderRows();
    window.fetch = () =>
      new Promise((resolve) => {
        window.finishSelection = resolve;
      });
    const { createGiftHistoryTools } = await import('/js/admin/gifts/history-tools.js');
    window.historyTools = createGiftHistoryTools({ state: historyState, reload() {}, resetPagination() {} });
    historyTools.update();
  });
  return page;
}

const selected = (page) => page.evaluate(() => [...historyState.selected].sort());

test('failed select-all clears its activity and preserves the previous selection', async (t) => {
  const page = await openHistory(t);
  await page.locator('[data-gift-select="gift-0"]').check();
  await page.locator('#giftHistorySelectAll').click();
  const pending = await page.locator('#giftHistorySelectionNotice').textContent();
  await page.evaluate(async () => {
    finishSelection({ ok: false, status: 500, json: async () => ({ ok: false, error: 'Synthetic selection failure' }) });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.notEqual(await page.locator('#giftHistorySelectionNotice').textContent(), pending);
  assert.equal(await page.locator('#giftHistoryCancelSelect').isHidden(), true);
  assert.deepEqual(await selected(page), ['gift-0']);
});

async function dragRows(page, from, to, startSelector = 'td:last-child') {
  const rows = page.locator('#giftHistoryBody tr');
  await rows.nth(from).locator(startSelector).hover();
  const end = await rows.nth(to).boundingBox();
  await page.mouse.down();
  await page.mouse.move(end.x + 360, end.y + end.height / 2, { steps: 5 });
}

test('whole rows toggle once, slight movement stays a click, and checkboxes retain keyboard control', async (t) => {
  const page = await openHistory(t);
  const cell = page.locator('#giftHistoryBody tr').first().locator('td').last();
  await cell.click();
  assert.deepEqual(await selected(page), ['gift-0']);
  await cell.click();
  assert.deepEqual(await selected(page), []);
  const box = await cell.boundingBox();
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 22, box.y + 21);
  await page.mouse.up();
  assert.deepEqual(await selected(page), ['gift-0']);
  const checkbox = page.locator('[data-gift-select="gift-1"]');
  await checkbox.click({ modifiers: ['Control'] });
  assert.deepEqual(await selected(page), ['gift-0', 'gift-1']);
  await cell.click({ modifiers: ['Control'] });
  assert.deepEqual(await selected(page), ['gift-1']);
  await cell.click({ modifiers: ['Control'] });
  assert.deepEqual(await selected(page), ['gift-0', 'gift-1']);
  await checkbox.focus();
  await page.keyboard.press('Space');
  assert.deepEqual(await selected(page), ['gift-0']);
});

test('marquee replaces the page selection and Ctrl toggles its range against the initial selection', async (t) => {
  const page = await openHistory(t);
  await page.evaluate(() => {
    historyState.selected.add('other-page');
    historyState.selected.add('gift-4');
    historyTools.update();
  });
  await dragRows(page, 2, 3);
  await page.mouse.up();
  assert.deepEqual(await selected(page), ['gift-2', 'gift-3', 'other-page']);
  await page.keyboard.down('Control');
  await dragRows(page, 4, 3);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.deepEqual(await selected(page), ['gift-2', 'gift-4', 'other-page']);
  await page.locator('#giftHistoryBody tr').nth(4).locator('td:last-child').hover();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.deepEqual(await selected(page), ['gift-2', 'gift-3', 'gift-4', 'other-page']);
  await page.locator('#giftHistoryBody tr').nth(3).locator('td:last-child').hover();
  await page.mouse.up();
  assert.deepEqual(await selected(page), ['gift-2', 'gift-4', 'other-page']);

  const count = page.locator('#giftHistorySelectedCount');
  await dragRows(page, 2, 0, 'input');
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.deepEqual((await count.textContent()).match(/\d+/g), ['4', '2', '1']);
  await page.locator('[data-gift-select="gift-1"]').hover();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.deepEqual((await count.textContent()).match(/\d+/g), ['3', '1', '1']);
  await page.mouse.up();
  assert.deepEqual(await selected(page), ['gift-1', 'gift-4', 'other-page']);
  assert.deepEqual((await count.textContent()).match(/\d+/g), ['3']);
  await dragRows(page, 2, 1, 'input');
  await page.mouse.up();
  await page.keyboard.up('Control');
  assert.deepEqual(await selected(page), ['gift-2', 'gift-4', 'other-page']);
  await page.locator('#giftHistoryDeselect').click();
  assert.deepEqual(await selected(page), []);
});

test('drag cancellation or row replacement restores the initial selection', async (t) => {
  const page = await openHistory(t);
  await page.evaluate(() => {
    historyState.selected.add('gift-0');
    historyState.selected.add('gift-2');
    historyTools.update();
  });
  await page.keyboard.down('Control');
  await dragRows(page, 1, 3);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.mouse.up();
  assert.deepEqual(await selected(page), ['gift-0', 'gift-2']);
  await dragRows(page, 1, 3);
  await page.evaluate(() => {
    renderRows();
    historyTools.update();
  });
  await page.mouse.up();
  await page.keyboard.up('Control');
  assert.deepEqual(await selected(page), ['gift-0', 'gift-2']);
});

test('100-row marquee flushes batched movement and the release position', async (t) => {
  const page = await openHistory(t);
  await page.evaluate(() => {
    window.pendingFrames = new Map();
    let id = 0;
    window.requestAnimationFrame = (callback) => {
      pendingFrames.set(++id, callback);
      return id;
    };
    window.cancelAnimationFrame = (frame) => pendingFrames.delete(frame);
    document.addEventListener(
      'pointerdown',
      (event) => {
        window.dragPointerId = event.pointerId;
      },
      { once: true },
    );
  });
  await dragRows(page, 0, 2);
  await page.evaluate(() => {
    const rows = document.querySelectorAll('#giftHistoryBody tr');
    for (let i = 0; i < 120; i += 1) {
      const rect = rows[1 + (i % 3)].getBoundingClientRect();
      document.dispatchEvent(
        new PointerEvent('pointermove', {
          pointerId: dragPointerId,
          buttons: 1,
          clientX: rect.left + 200,
          clientY: rect.top + rect.height / 2,
        }),
      );
    }
  });
  await page.evaluate(() => {
    const callbacks = [...pendingFrames.values()];
    pendingFrames.clear();
    callbacks.forEach((callback) => callback());
  });
  assert.deepEqual(await selected(page), ['gift-0', 'gift-1', 'gift-2', 'gift-3']);
  const last = await page.locator('#giftHistoryBody tr').nth(4).boundingBox();
  await page.mouse.move(last.x + 300, last.y + last.height / 2);
  await page.mouse.up();
  assert.deepEqual(await selected(page), ['gift-0', 'gift-1', 'gift-2', 'gift-3', 'gift-4']);
  assert.equal(await page.evaluate(() => pendingFrames.size), 0);
});

test('manual selection supersedes pending select-all and exports the same selected IDs', async (t) => {
  const page = await openHistory(t);
  await page.locator('[data-gift-select="gift-0"]').check();
  await page.locator('#giftHistorySelectAll').click();
  await page.waitForFunction(() => typeof window.finishSelection === 'function');
  await page.keyboard.down('Control');
  await dragRows(page, 0, 2, 'input');
  await page.mouse.up();
  await page.keyboard.up('Control');
  await page.evaluate(async () => {
    finishSelection({ json: async () => ({ ok: true, data: { items: historyState.items } }) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    window.giftExport = {
      prepare: (selection) => {
        window.exportedSelection = selection;
        return new Promise(() => {});
      },
    };
  });
  const expectedIds = ['gift-1', 'gift-2'];
  assert.deepEqual(await selected(page), expectedIds);
  await page.locator('#giftHistoryExport').click();
  await page.waitForFunction(() => window.exportedSelection);
  assert.deepEqual(await page.evaluate(() => exportedSelection.eventIds.toSorted()), expectedIds);
  await page.locator('#giftHistorySelectPage').check();
  assert.equal((await selected(page)).length, 100);
  await page.locator('#giftHistorySelectPage').uncheck();
  assert.deepEqual(await selected(page), []);
});
