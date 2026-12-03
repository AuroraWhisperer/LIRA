'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createUiFixture } = require('../helpers/ui-edit-state-fixture');
const { readAdminFragmentHtml } = require('../helpers/admin-html');
const { createWheelSessionService } = require('../../src/games/wheel-session-service');

const fixture = createUiFixture();

test('wheel drafts block spins, survive broadcasts and can retry a failed save', async (t) => {
  const page = await fixture(t, 'wheel');
  await page.setContent(readAdminFragmentHtml('pages/admin/toolbox/games.html'));
  await page.evaluate(async () => {
    document.getElementById('otherGamesFeature').hidden = false;
    window.wheelData = {
      entries: [{ label: '唱歌', weight: 1 }, { label: '跳舞', weight: 2 }],
      limits: { minEntries: 2, maxEntries: 10, minWeight: 1, maxWeight: 100, maxLabelLength: 20 },
      totalWeight: 3, spin: null, lastResult: null,
    };
    window.wheelReadCount = 0;
    window.fetch = async () => { window.wheelReadCount++; return { json: async () => ({ ok: true, data: window.wheelData }) }; };
    const { initWheelAdmin, subscribeWheelPreview } = await import('/js/admin/games-wheel.js');
    const ready = initWheelAdmin();
    window.stopWheelPreview = subscribeWheelPreview(data => { window.wheelPreview = data; });
    await ready;
  });
  await page.locator('#wheelCardTrigger').click();
  assert.equal(await page.locator('#wheelSpinBtn').isEnabled(), true);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('app:wheel-update', { detail: window.wheelData })));
  assert.equal(await page.locator('.wheel-label-input').first().evaluate(input => input === document.activeElement), true);
  await page.locator('.wheel-label-input').first().fill('新的选项');
  await page.locator('.wheel-weight-input').first().fill('5');
  assert.deepEqual(await page.evaluate(() => [window.wheelReadCount, window.wheelPreview.entries[0]]),
    [1, { label: '唱歌', weight: 1 }], 'the editor and preview share a read and only saved entries reach the preview');
  assert.equal(await page.locator('#wheelSpinBtn').isDisabled(), true);
  assert.match(await page.locator('#wheelStatus').textContent(), /未保存/);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('app:wheel-update', { detail: window.wheelData })));
  assert.equal(await page.locator('.wheel-label-input').first().inputValue(), '新的选项');
  assert.equal(await page.locator('#wheelTotalWeight').textContent(), '总份数 7');
  await page.locator('#wheelSpinBtn').dispatchEvent('click');
  assert.equal(await page.evaluate(() => window.pendingSaves.length), 0);
  await page.locator('#wheelSaveBtn').click();
  assert.equal(await page.locator('.wheel-label-input').first().isDisabled(), true);
  await page.evaluate(() => window.pendingSaves.shift().reject(new Error('临时保存失败')));
  await page.waitForFunction(() => !document.getElementById('wheelSaveBtn').disabled);
  assert.equal(await page.locator('#wheelSpinBtn').isDisabled(), true);
  assert.equal(await page.locator('.wheel-label-input').first().inputValue(), '新的选项');
  await page.locator('#wheelSaveBtn').click();
  await page.evaluate(() => {
    const save = window.pendingSaves.shift();
    window.wheelData.entries = save.body.entries;
    save.resolve({ data: window.wheelData });
  });
  await page.waitForFunction(() => !document.getElementById('wheelSpinBtn').disabled);
  await page.locator('#wheelSpinBtn').click();
  assert.deepEqual(await page.evaluate(() => window.pendingSaves.map((call) => call.url)), ['/api/wheel/spin']);
  await page.evaluate(() => window.pendingSaves.shift().resolve({ data: { ...window.wheelData, spin: {} } }));
  await page.waitForFunction(() => document.getElementById('wheelStatus').textContent.includes('正在转动'));
  assert.equal(await page.locator('.wheel-label-input').first().isDisabled(), true);
});

test('wheel drafts compare against the latest saved options after a background update', async (t) => {
  const page = await fixture(t, 'wheel');
  await page.setContent(readAdminFragmentHtml('pages/admin/toolbox/games.html'));
  await page.evaluate(async () => {
    document.getElementById('otherGamesFeature').hidden = false;
    window.wheel = await import('/js/admin/games-wheel.js');
    window.wheelData = {
      entries: [{ label: '原选项', weight: 1 }, { label: '另一个', weight: 1 }],
      limits: { minEntries: 2, maxEntries: 10, minWeight: 1, maxWeight: 100, maxLabelLength: 20 },
      spin: null,
    };
    window.fetch = async () => ({ json: async () => ({ ok: true, data: window.wheelData }) });
    await window.wheel.initWheelAdmin();
  });
  await page.locator('#wheelCardTrigger').click();
  await page.locator('.wheel-label-input').first().fill('本地草稿');
  await page.evaluate(() => {
    window.wheelData.entries[0].label = '其他入口保存的选项';
    window.wheelData.limits = { ...window.wheelData.limits, maxLabelLength: 18, maxWeight: 50 };
    window.wheel.renderWheelState(window.wheelData);
  });
  assert.equal(await page.locator('.wheel-label-input').first().inputValue(), '本地草稿');
  assert.equal(await page.locator('.wheel-weight-input').first().getAttribute('max'), '50');
  await page.locator('.wheel-label-input').first().fill('原选项');
  assert.equal(await page.locator('#wheelSpinBtn').isDisabled(), true);
});

test('a successful save after a reconnect read enables spinning even when its broadcast was missed', async t => {
  const service = createWheelSessionService();
  t.after(() => service.dispose());
  const initial = service.configure([{ label: '旧节目', weight: 1 }, { label: '返场', weight: 1 }]);
  const page = await fixture(t, 'wheel');
  await page.setContent(readAdminFragmentHtml('pages/admin/toolbox/games.html'));
  await page.evaluate(async initial => {
    document.getElementById('otherGamesFeature').hidden = false;
    window.fetch = async () => ({ json: async () => ({ ok: true, data: initial }) });
    const { initWheelAdmin } = await import('/js/admin/games-wheel.js');
    await initWheelAdmin();
    const { eventBus } = await import('/js/shared/event-bus.js');
    window.reconnect = () => eventBus.emit('ws:connected');
  }, initial);
  await page.locator('#wheelCardTrigger').click();
  await page.locator('.wheel-label-input').first().fill('新节目');
  await page.locator('#wheelSaveBtn').click();
  const entries = await page.evaluate(() => { window.reconnect(); return window.pendingSaves[0].body.entries; });
  await page.evaluate(data => window.pendingSaves.shift().resolve({ data }), service.configure(entries));
  assert.equal(await page.locator('#wheelSpinBtn').isEnabled(), true);
  await page.evaluate(old => window.dispatchEvent(new CustomEvent('app:wheel-update', { detail: old })), initial);
  assert.equal(await page.locator('.wheel-label-input').first().inputValue(), '新节目');
});

test('a late spin acknowledgement cannot overwrite its completion broadcast', async t => {
  const page = await fixture(t, 'wheel');
  await page.setContent(readAdminFragmentHtml('pages/admin/toolbox/games.html'));
  await page.evaluate(async () => {
    document.getElementById('otherGamesFeature').hidden = false;
    window.wheelData = {
      entries: [{ label: '唱歌', weight: 1 }, { label: '跳舞', weight: 1 }],
      limits: { minEntries: 2, maxEntries: 10, minWeight: 1, maxWeight: 100, maxLabelLength: 20 }, spin: null,
    };
    window.fetch = async () => ({ json: async () => ({ ok: true, data: window.wheelData }) });
    const { initWheelAdmin } = await import('/js/admin/games-wheel.js');
    await initWheelAdmin();
  });
  await page.locator('#wheelCardTrigger').click();
  await page.locator('#wheelSpinBtn').click();
  await page.evaluate(() => {
    const initial = { ...window.wheelData, spin: { id: 'finished-spin' } };
    window.dispatchEvent(new CustomEvent('app:wheel-update', { detail: initial }));
    window.dispatchEvent(new CustomEvent('app:wheel-update', {
      detail: { ...window.wheelData, lastResult: { label: '唱歌' } },
    }));
    window.pendingSaves.shift().resolve({ data: initial });
  });
  assert.equal(await page.locator('#wheelSpinBtn').isEnabled(), true);
  assert.equal(await page.locator('.wheel-label-input').first().isEnabled(), true);
  assert.match(await page.locator('#wheelCardResult').textContent(), /唱歌/);
});

test('a delayed config acknowledgement preserves an active spin and its subsequent result', async t => {
  const page = await fixture(t, 'wheel');
  await page.setContent(readAdminFragmentHtml('pages/admin/toolbox/games.html'));
  await page.evaluate(async () => {
    document.getElementById('otherGamesFeature').hidden = false;
    window.wheelData = {
      entries: [{ label: '甲', weight: 1 }, { label: '乙', weight: 1 }],
      limits: { minEntries: 2, maxEntries: 12, minWeight: 1, maxWeight: 100, maxLabelLength: 40 }, spin: null,
    };
    window.fetch = async () => ({ json: async () => ({ ok: true, data: window.wheelData }) });
    const { initWheelAdmin } = await import('/js/admin/games-wheel.js');
    await initWheelAdmin();
  });
  await page.locator('#wheelCardTrigger').click();
  for (const afterFinish of [false, true]) {
    const label = afterFinish ? '终场甲' : '新场甲';
    await page.locator('.wheel-label-input').first().fill(label);
    await page.locator('#wheelSaveBtn').click();
    await page.evaluate(afterFinish => {
      const save = window.pendingSaves.shift();
      const saved = { ...window.wheelData, entries: save.body.entries };
      const lastResult = { index: 0, label: saved.entries[0].label };
      const update = state => window.dispatchEvent(new CustomEvent('app:wheel-update', { detail: state }));
      update(saved);
      update({ ...saved, lastResult, spin: { id: 'active' } });
      window.finishSpin = () => update({ ...saved, lastResult });
      if (afterFinish) window.finishSpin();
      save.resolve({ data: saved });
    }, afterFinish);
    assert.equal(await page.locator('#wheelSpinBtn').isEnabled(), afterFinish);
    if (!afterFinish) await page.evaluate(() => window.finishSpin());
    assert.ok((await page.locator('#wheelCardResult').textContent()).includes(label));
    assert.equal(await page.locator('#wheelSpinBtn').isEnabled(), true);
  }
});

test('wheel reconnect recovers a missed finish, preserves drafts and ignores older reads', async (t) => {
  const page = await fixture(t, 'wheel');
  await page.setContent(readAdminFragmentHtml('pages/admin/toolbox/games.html'));
  await page.evaluate(async () => {
    document.getElementById('otherGamesFeature').hidden = false;
    window.wheelData = { entries: [{ label: '唱歌', weight: 1 }, { label: '跳舞', weight: 1 }],
      limits: { minEntries: 2, maxEntries: 10, minWeight: 1, maxWeight: 100, maxLabelLength: 20 }, spin: {} };
    window.fetch = async () => ({ json: async () => ({ ok: true, data: window.wheelData }) });
    const { initWheelAdmin } = await import('/js/admin/games-wheel.js');
    await initWheelAdmin();
    const { eventBus } = await import('/js/shared/event-bus.js');
    window.reconnectWheel = () => eventBus.emit('ws:connected');
    window.wheelReads = [];
    window.fetch = () => new Promise(resolve => window.wheelReads.push(data => resolve({ json: async () => ({ ok: true, data }) })));
  });
  await page.locator('#wheelCardTrigger').click();
  assert.equal(await page.locator('#wheelSpinBtn').isDisabled(), true);
  await page.evaluate(() => { window.reconnectWheel(); window.wheelReads.shift()({ ...window.wheelData, spin: null }); });
  await page.waitForFunction(() => !document.getElementById('wheelSpinBtn').disabled);
  await page.locator('.wheel-label-input').first().fill('本地草稿');
  await page.evaluate(() => {
    window.reconnectWheel(); window.reconnectWheel();
    window.wheelReads.pop()({ ...window.wheelData, spin: null, lastResult: { label: '最新结果' } });
  });
  await page.waitForFunction(() => document.getElementById('wheelCardResult').textContent.includes('最新结果'));
  await page.evaluate(() => window.wheelReads.shift()(window.wheelData));
  assert.equal(await page.locator('.wheel-label-input').first().inputValue(), '本地草稿');
  assert.equal(await page.locator('.wheel-label-input').first().isEnabled(), true);
  await page.evaluate(() => {
    window.reconnectWheel();
    window.dispatchEvent(new CustomEvent('app:wheel-update', { detail: { ...window.wheelData, spin: null, lastResult: { label: '广播结果' } } }));
    window.wheelReads.shift()(window.wheelData);
  });
  assert.match(await page.locator('#wheelCardResult').textContent(), /广播结果/);
});
