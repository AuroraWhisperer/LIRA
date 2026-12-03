'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readAdminFragmentHtml } = require('../helpers/admin-html');
const { createUiFixture } = require('../helpers/ui-edit-state-fixture');
const fixture = createUiFixture();

async function editorFixture(t, category = 'replies', library = false) {
  const page = await fixture(t, 'fixed-replies');
  await page.evaluate(async ({ html, library }) => {
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const panel = parsed.getElementById('otherDanmakuFeature');
    panel.hidden = false;
    document.body.append(panel);
    window.writes = [];
    window.queryWrites = [];
    const { DEFAULT_GIFT_THANKS_TEMPLATES, createGiftThanksReplies } = await import('/js/shared/gift-thanks-templates.js');
    window.queryState = { ok: true, status: 'confirmed', templates: { ...DEFAULT_GIFT_THANKS_TEMPLATES },
      values: { giftAutoThanksEnabled: true, giftStatsQueryEnabled: false } };
    if (library) window.queryState.replies = createGiftThanksReplies();
    window.templateWrites = [];
    const giftListeners = new Set();
    const accountListeners = new Set();
    window.changeAccount = state => accountListeners.forEach(listener => listener(state));
    window.changeGiftState = (state) => giftListeners.forEach((listener) => listener(state));
    window.remote = {
      ok: true, customExactReplyEnabled: false, customExactReplies: [{ trigger: '歌单', reply: '发送 点歌 歌名' }],
      scheduledDanmakuEnabled: false,
      scheduledDanmaku: { mode: 'fixed', intervalSeconds: 300, minSeconds: 300, maxSeconds: 600, selection: 'sequential', messages: [] },
    };
    const bridge = {
      getState: async () => ({ state: 'authorized', streamer: { accountName: 'one' } }),
      onStateChanged(fn) { accountListeners.add(fn); return () => accountListeners.delete(fn); },
      getFixedReplySettings: async () => structuredClone(window.remote),
      getGiftInteractionState: async () => structuredClone(window.queryState),
      onGiftInteractionStateChanged(fn) { giftListeners.add(fn); return () => giftListeners.delete(fn); },
      async setGiftInteraction(key, enabled) {
        window.queryWrites.push({ key, enabled });
        window.queryState.values[key] = enabled;
        window.changeGiftState(structuredClone(window.queryState));
        return structuredClone(window.queryState);
      },
      async setGiftThanksTemplates(templates) {
        window.templateWrites.push(structuredClone(templates));
        if (window.holdThanksSave) await new Promise(resolve => { window.finishThanksSave = resolve; });
        if (window.failThanksSave) return { ...structuredClone(window.queryState), ok: false };
        window.queryState.templates = structuredClone(templates);
        window.changeGiftState(structuredClone(window.queryState));
        return structuredClone(window.queryState);
      },
      async setGiftThanksReplies(replies) {
        window.templateWrites.push(structuredClone(replies));
        if (window.holdThanksSave) await new Promise(resolve => { window.finishThanksSave = resolve; });
        if (window.failThanksSave) return { ...structuredClone(window.queryState), ok: false };
        window.queryState.replies = structuredClone(replies);
        window.changeGiftState(structuredClone(window.queryState));
        return structuredClone(window.queryState);
      },
      async updateFixedReplySettings(patch) {
        const remote = window.remote;
        window.writes.push(structuredClone(patch));
        if (window.holdSave) await new Promise((resolve) => { window.finishSave = resolve; });
        if (window.failSave) return { ok: false, error: 'INVALID_FIXED_REPLY_SETTINGS' };
        Object.assign(remote, structuredClone(patch));
        return structuredClone(remote);
      },
    };
    const { initDanmakuCloudReplies } = await import('/js/admin/danmaku-cloud-replies.js');
    const { initFixedReplyEditor } = await import('/js/admin/danmaku-fixed-replies.js');
    const { initDanmakuTabs } = await import('/js/admin/danmaku-tabs.js');
    const { initDanmakuQueryReplies } = await import('/js/admin/danmaku-query-replies.js');
    const { initGiftInteractionControls } = await import('/js/admin/gifts/interaction-controls.js');
    const { initDanmakuGiftThanks } = await import('/js/admin/danmaku-gift-thanks.js');
    window.fixed = initDanmakuCloudReplies({ bridge });
    initDanmakuQueryReplies();
    const thanks = initDanmakuGiftThanks({ bridge });
    initGiftInteractionControls({ bridge, notify: () => {}, onState: thanks.updateState });
    initDanmakuTabs();
    initFixedReplyEditor();
  }, { html: readAdminFragmentHtml('pages/admin/toolbox/danmaku.html'), library });
  await page.waitForFunction(() => !document.getElementById('danmakuExactReplyToggle').disabled);
  page.setDefaultTimeout(7000);
  await page.clock.install();
  await page.locator(`[data-danmaku-tab="${category}"]`).click();
  return page;
}

async function saveEdits(page, selector) {
  const button = page.locator(selector);
  if (await button.isVisible()) await button.click();
  else await page.clock.runFor(600);
}

async function likeThanksEditor(t) {
  const page = await editorFixture(t, 'welcome');
  await page.evaluate(async () => {
    Object.assign(window.remote, { likeThanksEnabled: false, likeThanksMessages: ['original'] });
    await window.fixed.refresh();
  });
  const open = page.getByRole('button', { name: '编辑点赞感谢词库' });
  await open.click();
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)));
  return { page, open, input: page.locator('#danmakulikeThanksLibraryList input').first(),
    toggle: page.locator('#danmakulikeThanksToggle') };
}

for (const delay of [900, 400]) {
  test(`a ${delay} ms interaction switch saves the edited library once`, async t => {
    const { page, input, toggle } = await likeThanksEditor(t);
    await input.fill('edited');
    await page.keyboard.press('Escape');
    await page.evaluate(() => { window.holdSave = true; });
    await toggle.click();
    await page.clock.runFor(delay);
    await page.evaluate(() => { window.holdSave = false; window.finishSave(); });
    await page.clock.runFor(2000);
    const { writes, remote } = await page.evaluate(() => ({ writes: window.writes, remote: window.remote }));
    assert.deepEqual(writes, [{ likeThanksEnabled: true }, { likeThanksMessages: ['edited'] }]);
    assert.deepEqual(remote.likeThanksMessages, ['edited']);
  });
}

test('changing account drops the library waiting for an old switch reply', async t => {
  const { page, input, toggle, open } = await likeThanksEditor(t);
  await input.fill('abandoned');
  await page.keyboard.press('Escape');
  await page.evaluate(() => { window.holdSave = true; });
  await toggle.click();
  await page.clock.runFor(900);
  await page.evaluate(() => {
    window.remote = { ...window.remote, likeThanksMessages: ['other account'] };
    window.changeAccount({ state: 'authorized', streamer: { accountName: 'two' } });
    window.holdSave = false;
    window.finishSave();
  });
  await page.clock.runFor(2000);
  assert.deepEqual(await page.evaluate(() => window.writes), [{ likeThanksEnabled: true }]);
  assert.equal(await toggle.isChecked(), false);
  await open.click();
  assert.equal(await input.inputValue(), 'other account');
});

test('a late interaction library reply cannot revive its draft or release the next account’s switch', async t => {
  const { page, input, toggle, open } = await likeThanksEditor(t);
  await page.evaluate(() => { window.holdSave = true; });
  await input.fill('first account');
  await page.clock.runFor(650);
  await input.fill('abandoned edit');
  await page.evaluate(() => {
    window.finishFirst = window.finishSave;
    window.remote = { ...window.remote, likeThanksMessages: ['other account'] };
    window.changeAccount({ state: 'authorized', streamer: { accountName: 'two' } });
  });
  assert.equal(await input.inputValue(), 'other account');
  await input.fill('second account');
  await page.keyboard.press('Escape');
  await toggle.click();
  await page.clock.runFor(900);
  await page.evaluate(() => window.finishFirst());
  await page.clock.runFor(900);
  assert.equal(await page.evaluate(() => window.writes.length), 2);
  await page.evaluate(() => { window.holdSave = false; window.finishSave(); });
  await page.clock.runFor(2000);
  assert.deepEqual(await page.evaluate(() => window.writes), [
    { likeThanksMessages: ['first account'] }, { likeThanksEnabled: true }, { likeThanksMessages: ['second account'] },
  ]);
  await open.click();
  assert.equal(await input.inputValue(), 'second account');
});

test('the shared editor saves only full-match rules and keeps built-in commands read-only', async (t) => {
  const page = await editorFixture(t);
  await page.getByRole('button', { name: '编辑完整匹配回复', exact: true }).click();
  const builtIn = page.locator('#danmakuExactReplyList .danmaku-custom-reply-row').first();
  assert.equal(await builtIn.locator('input').first().inputValue(), '菜单');
  assert.equal(await builtIn.locator('input[readonly]').count(), 2);
  assert.equal(await builtIn.locator('button').count(), 0);
  await page.locator('#danmakuExactKeywordInput').fill('月卡');
  await page.locator('#danmakuExactReplyInput').fill('上舰解锁点歌月卡');
  await page.locator('#danmakuExactReplyAddBtn').click();
  assert.equal(await page.evaluate(() => window.writes.length), 0);
  await saveEdits(page, '#danmakuExactReplySaveBtn');
  await page.locator('#danmakuExactReplyStatus').filter({ hasText: '已保存 2 条' }).waitFor({ state: 'attached' });
  assert.deepEqual(await page.evaluate(() => window.writes[0]), { customExactReplies: [
    { trigger: '歌单', reply: '发送 点歌 歌名' }, { trigger: '月卡', reply: '上舰解锁点歌月卡' },
  ] });
  await page.keyboard.press('Escape');
  await page.locator('#danmakuExactReplyToggle').check();
  await page.waitForFunction(() => window.remote.customExactReplyEnabled);
  assert.deepEqual(await page.evaluate(() => window.writes[1]), { customExactReplyEnabled: true });
});

async function keywordEditor(t) {
  const page = await fixture(t, 'fixed-replies');
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.evaluate(async html => {
    const panel = new DOMParser().parseFromString(html, 'text/html').getElementById('danmakuCustomRepliesPanel');
    document.body.append(panel);
    panel.hidden = false;
    panel.open = true;
    const { createCustomReplyEditor } = await import('/js/admin/danmaku-libraries.js');
    window.keywordEditor = createCustomReplyEditor({ document, saveSetting: window.saveSetting, toast: message => window.messages.push(message) });
    const initial = JSON.stringify([{ keyword: 'A', reply: 'first reply' }, { keyword: 'second', reply: 'second reply' }]);
    window.reloadKeywords = () => window.keywordEditor.load(initial);
    window.reloadKeywords();
  }, readAdminFragmentHtml('pages/admin/toolbox/danmaku.html'));
  const list = page.locator('#danmakuCustomReplyList');
  return { page, list, keyword: list.getByRole('textbox').first(), retry: page.locator('#danmakuCustomReplySaveBtn') };
}

test('keyword reply limit preserves the new input and only saves after a slot is free', async (t) => {
  const { page, list } = await keywordEditor(t);
  const { MAX_CUSTOM_REPLY_RULES: limit } = require('../../src/bilibili/custom-reply-service');
  const rules = Array.from({ length: limit }, (_, i) => ({ keyword: `key-${i}`, reply: `reply-${i}` }));
  await page.evaluate(rules => window.keywordEditor.load(JSON.stringify(rules)), rules);
  const keyword = page.locator('#danmakuCustomKeywordInput');
  const reply = page.locator('#danmakuCustomReplyInput');
  await keyword.fill('next');
  await reply.fill('new reply');
  await page.locator('#danmakuCustomReplyAddBtn').click();
  await reply.press('Enter');
  await page.clock.runFor(650);
  assert.equal(await list.getByRole('button').count(), limit);
  assert.equal(await keyword.inputValue(), 'next');
  assert.equal(await reply.inputValue(), 'new reply');
  assert.equal(await page.evaluate(() => window.pendingSaves.length), 0);
  assert.match(await page.evaluate(() => window.messages.at(-1)), /30 条/);

  await list.getByRole('button').last().click();
  await reply.press('Enter');
  await page.clock.runFor(650);
  const saved = await page.evaluate(() => {
    const [write] = window.pendingSaves;
    write.resolve();
    return JSON.parse(write.value);
  });
  assert.equal(saved.length, limit);
  assert.deepEqual(saved.at(-1), { keyword: 'next', reply: 'new reply', enabled: true });
  await page.evaluate(saved => { window.keywordEditor.reset(); window.keywordEditor.load(JSON.stringify(saved)); }, saved);
  assert.equal(await list.getByRole('textbox').nth((limit - 1) * 2).inputValue(), 'next');
});

test('keyword replies keep focus on unchanged refresh and reload clean data after save or reset', async (t) => {
  const { page, list, keyword, retry } = await keywordEditor(t);
  await keyword.focus();
  await page.evaluate(() => window.reloadKeywords());
  assert.equal(await keyword.evaluate(input => input === document.activeElement), true);
  await keyword.fill(' B ');
  await page.clock.fastForward(1000);
  assert.equal(await retry.isDisabled(), true);
  await retry.dispatchEvent('click');
  assert.deepEqual(await page.evaluate(() => window.pendingSaves.map(({ key, value }) => [key, JSON.parse(value)[0].keyword])),
    [['customReplyRules', 'B']], 'A second save while the first is pending must not write twice.');
  await page.evaluate(() => window.pendingSaves[0].resolve());
  assert.equal(await retry.isDisabled(), true);
  assert.equal(await keyword.inputValue(), ' B ');
  await page.evaluate(() => window.reloadKeywords());
  assert.equal(await keyword.inputValue(), 'A');
  await page.evaluate(() => window.keywordEditor.reset());
  assert.equal(await list.getByRole('textbox').count(), 0);
  await page.evaluate(() => window.reloadKeywords());
  assert.equal(await keyword.inputValue(), 'A');
});

const submittedRule = ['submitted', 'first reply'];
const editedRule = ['newer', 'first reply'];
const secondRule = ['second', 'second reply'];
const changeKeyword = ({ keyword }) => keyword.fill('newer');
for (const { name, fail, change, expected } of [
  { name: 'an edit after submission', change: changeKeyword, expected: [editedRule, secondRule] },
  { name: 'an edit after a submission that fails', fail: true, change: changeKeyword, expected: [editedRule, secondRule] },
  { name: 'the original draft after a failed save', fail: true, expected: [submittedRule, secondRule] },
  { name: 'an edit reverted to the submitted value', change: async editor => {
    await changeKeyword(editor);
    await editor.keyword.fill('submitted');
  }, expected: [submittedRule, secondRule] },
  { name: 'a rule added during a save', change: async ({ page }) => {
    await page.locator('#danmakuCustomKeywordInput').fill('new');
    await page.locator('#danmakuCustomReplyInput').fill('new reply');
    await page.locator('#danmakuCustomReplyAddBtn').click();
  }, expected: [submittedRule, secondRule, ['new', 'new reply']] },
  { name: 'a deletion during a save', change: ({ list }) => list.getByRole('button').last().click(), expected: [submittedRule] },
]) {
  test(`keyword replies retain ${name} through refresh and retry`, async (t) => {
    const editor = await keywordEditor(t);
    const { page, list, keyword, retry } = editor;
    await keyword.fill('submitted');
    await page.clock.fastForward(1000);
    if (change) await change(editor);
    await page.evaluate(fail => {
      const save = window.pendingSaves[0];
      if (fail) save.reject(new Error('synthetic failure'));
      else save.resolve();
    }, fail);
    await page.evaluate(() => window.reloadKeywords());
    assert.deepEqual(await list.getByRole('textbox').evaluateAll(fields => fields.map(field => field.value)), expected.flat());
    await retry.click();
    const saved = await page.evaluate(() => JSON.parse(window.pendingSaves[1].value).map(({ keyword, reply }) => [keyword, reply]));
    assert.deepEqual(saved, expected);
    await page.evaluate(() => window.pendingSaves[1].resolve());
    assert.equal(await retry.isDisabled(), true);
  });
}

test('query and thanks switches each write once through the single interaction settings entry', async (t) => {
  const page = await editorFixture(t);
  await page.locator('#danmakuQueryToggle').check();
  await page.waitForFunction(() => window.queryState.values.giftStatsQueryEnabled);
  assert.deepEqual(await page.evaluate(() => window.queryWrites), [{ key: 'giftStatsQueryEnabled', enabled: true }]);
  assert.equal(await page.locator('#danmakuQueryToggle').isChecked(), true);
  assert.equal(await page.evaluate(() => window.queryState.values.giftAutoThanksEnabled), true);
  assert.deepEqual(await page.evaluate(() => window.writes), []);
  await page.locator('#danmakuQueryToggle').uncheck();
  await page.waitForFunction(() => !document.getElementById('danmakuQueryToggle').checked);
  assert.deepEqual(await page.evaluate(() => window.queryWrites), [
    { key: 'giftStatsQueryEnabled', enabled: true }, { key: 'giftStatsQueryEnabled', enabled: false },
  ]);
  assert.equal(await page.locator('#danmakuQueryToggle').isChecked(), false);
  assert.equal(await page.locator('#danmakuGiftThanksToggle').isChecked(), true);
  await page.locator('[data-danmaku-tab="welcome"]').click();
  await page.locator('#danmakuGiftThanksToggle').uncheck();
  await page.waitForFunction(() => !window.queryState.values.giftAutoThanksEnabled);
  assert.equal(await page.locator('#danmakuQueryToggle').isChecked(), false);
  await page.locator('#danmakuGiftThanksToggle').check();
  await page.waitForFunction(() => window.queryState.values.giftAutoThanksEnabled);
  assert.deepEqual((await page.evaluate(() => window.queryWrites)).slice(2), [
    { key: 'giftAutoThanksEnabled', enabled: false }, { key: 'giftAutoThanksEnabled', enabled: true },
  ]);
});

test('thanks edits keep parameters atomic, support native undo and paste untrusted HTML as text', async (t) => {
  const page = await editorFixture(t, 'welcome');
  await page.getByRole('button', { name: '编辑礼物答谢文案' }).click();
  const editor = page.getByRole('textbox', { name: '礼物答谢', exact: true });
  assert.equal(await editor.locator('[contenteditable="false"]').count(), 3);
  await editor.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node.firstChild);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    node.focus();
  });
  await page.keyboard.insertText('谢谢');
  await editor.locator('[data-thanks-token="{称呼}"]').click();
  await page.keyboard.press('Backspace');
  assert.equal(await page.locator('#danmakuGiftThanksSave').isDisabled(), true);
  await page.getByRole('group', { name: '插入礼物答谢参数', exact: true }).getByRole('button', { name: '观众称呼', exact: true }).click();
  assert.equal(await editor.locator('[data-thanks-token="{称呼}"]').count(), 1);
  await editor.press('Control+z');
  assert.equal(await editor.locator('[data-thanks-token="{称呼}"]').count(), 0);
  await editor.press('Control+Shift+z');
  assert.equal(await editor.locator('[data-thanks-token="{称呼}"]').count(), 1);
  const tokenLabel = await editor.locator('[data-thanks-token="{称呼}"]').textContent();
  await page.keyboard.insertText('呀');
  assert.equal(await editor.locator('[data-thanks-token="{称呼}"]').textContent(), tokenLabel);
  await editor.press('Control+z');
  await saveEdits(page, '#danmakuGiftThanksSave');
  await page.locator('#danmakuGiftThanksSaveState').filter({ hasText: '文案已保存到云端' }).waitFor({ state: 'attached' });
  assert.equal((await page.evaluate(() => window.templateWrites[0])).gift, '谢谢{称呼}投喂{礼物}；{金额}');
  assert.equal(await page.evaluate(() => window.queryState.values.giftAutoThanksEnabled), true);
  assert.deepEqual(await page.evaluate(() => window.queryWrites), []);
  await editor.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', '<img src=x>感谢{称呼}投喂{礼物}；{金额}');
    clipboard.setData('text/html', '<img src=x onerror="throw new Error(\'unsafe\')">');
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
  });
  assert.equal(await editor.locator('img').count(), 0);
  assert.equal(await editor.locator('[data-thanks-token]').count(), 3);
  assert.match(await editor.textContent(), /^<img src=x>/);
  await page.getByRole('button', { name: '恢复默认文案' }).click();
  assert.equal(await page.evaluate(() => window.templateWrites.length), 1);
  assert.equal(await page.locator('#danmakuGiftThanksSave').isDisabled(), false);
  await editor.fill('长'.repeat(70) + '{称呼}{礼物}{金额}');
  assert.equal(await page.locator('#danmakuGiftThanksSave').isDisabled(), true);
});

test('thanks drafts survive a failed save and account changes discard the prior account draft', async (t) => {
  const page = await editorFixture(t, 'welcome');
  await page.getByRole('button', { name: '编辑礼物答谢文案' }).click();
  const editor = page.getByRole('textbox', { name: '礼物答谢', exact: true });
  await editor.fill('谢谢{称呼}支持{礼物}；{金额}');
  await page.evaluate(() => { window.failThanksSave = true; });
  await saveEdits(page, '#danmakuGiftThanksSave');
  await page.locator('#danmakuGiftThanksSaveState').filter({ hasText: '草稿已保留' }).waitFor({ state: 'attached' });
  assert.equal(await editor.textContent(), '谢谢{称呼}支持{礼物}；{金额}');
  await page.evaluate(() => { window.failThanksSave = false; window.holdThanksSave = true; });
  await saveEdits(page, '#danmakuGiftThanksSave');
  await page.waitForFunction(() => typeof window.finishThanksSave === 'function');
  await page.evaluate(() => { window.changeAccount({ state: 'unauthorized' }); window.finishThanksSave(); });
  assert.doesNotMatch(await editor.textContent(), /谢谢|支持/);
  assert.equal(await editor.getAttribute('contenteditable'), 'false');
});

test('gift and three guard libraries keep independent modes and drafts through scene switches and failed saves', async (t) => {
  const page = await editorFixture(t, 'welcome', true);
  await page.getByRole('button', { name: '编辑礼物答谢文案', exact: true }).click();
  const panel = page.locator('#danmakuGiftThanksLibrary');
  await panel.getByRole('textbox', { name: '礼物答谢第 1 条', exact: true }).fill('谢谢{称呼}的支持！');
  await panel.getByRole('button', { name: '添加文案', exact: true }).click();
  assert.equal(await page.locator('#danmakuGiftThanksSave').isDisabled(), true);
  await panel.getByRole('textbox', { name: '礼物答谢第 2 条', exact: true }).fill('谢谢你送的{礼物}！');
  await panel.getByLabel('礼物答谢发送方式', { exact: true }).selectOption('mention');
  for (const preview of await panel.locator('output').allTextContents()) assert.match(preview, /^@小明的B站昵称 /);
  await panel.getByLabel('礼物答谢发送方式', { exact: true }).selectOption('plain');
  assert.match(await panel.locator('output').nth(0).textContent(), /小明的支持/);
  for (const preview of await panel.locator('output').allTextContents()) assert.doesNotMatch(preview, /^@/);
  for (const [kind, label] of [['captain', '舰长'], ['admiral', '提督'], ['governor', '总督']]) {
    await panel.locator('[data-thanks-scene]').selectOption(kind);
    await panel.getByRole('textbox', { name: `${label}答谢第 1 条`, exact: true }).fill(`谢谢你成为${label}！`);
    await panel.getByLabel(`${label}答谢发送方式`, { exact: true }).selectOption(kind === 'admiral' ? 'plain' : 'mention');
  }
  await panel.locator('[data-thanks-enabled]').uncheck();
  await page.evaluate(() => { window.failThanksSave = true; });
  await saveEdits(page, '#danmakuGiftThanksSave');
  await page.locator('#danmakuGiftThanksSaveState').filter({ hasText: '草稿已保留' }).waitFor({ state: 'attached' });
  await panel.locator('[data-thanks-scene]').selectOption('gift');
  assert.equal(await panel.getByLabel('礼物答谢发送方式', { exact: true }).inputValue(), 'plain');
  assert.equal(await panel.getByRole('textbox', { name: '礼物答谢第 2 条', exact: true }).textContent(), '谢谢你送的礼物和数量！');
  await page.evaluate(() => { window.failThanksSave = false; });
  await saveEdits(page, '#danmakuGiftThanksSave');
  await page.locator('#danmakuGiftThanksSaveState').filter({ hasText: '文案已保存到云端' }).waitFor({ state: 'attached' });
  const saved = await page.evaluate(() => window.queryState.replies);
  assert.deepEqual(saved.gift.messages, [{ text: '谢谢{称呼}的支持！' }, { text: '谢谢你送的{礼物}！' }]);
  assert.equal(saved.gift.mode, 'plain');
  assert.equal(saved.governor.enabled, false);
  assert.equal(saved.captain.mode, 'mention');
  assert.equal(saved.admiral.mode, 'plain');
  assert.equal(saved.admiral.messages[0].text, '谢谢你成为提督！');
  await panel.getByRole('button', { name: '删除礼物答谢第 2 条' }).click();
  assert.equal(await panel.getByRole('textbox').count(), 1);
  await page.evaluate(() => window.changeAccount({ state: 'unauthorized' }));
  assert.equal(await panel.isVisible(), false);
  assert.doesNotMatch(await panel.textContent(), /谢谢.*的支持/);
  assert.equal(await page.locator('#danmakuGiftThanksSave').isDisabled(), true);
});

test('timer edits auto-save together; invalid ranges and failures retain the draft', async (t) => {
  const page = await editorFixture(t, 'send');
  await page.getByRole('button', { name: '设置定时随机弹幕' }).click();
  await page.locator('#danmakuScheduledMode').selectOption('random');
  await page.locator('#danmakuScheduledMin').fill('70');
  await page.locator('#danmakuScheduledMax').fill('60');
  await page.locator('#danmakuScheduledLibraryAdd').click();
  await page.getByLabel('定时弹幕第 1 条', { exact: true }).fill('上舰解锁点歌月卡');
  await page.locator('#danmakuScheduledLibraryAdd').click();
  await page.getByLabel('定时弹幕第 2 条', { exact: true }).fill('欢迎发送菜单查看互动');
  await page.clock.runFor(600);
  assert.equal(await page.evaluate(() => window.writes.length), 0);
  await page.locator('#danmakuScheduledMax').fill('90');
  await page.locator('#danmakuScheduledSelection').selectOption('random');
  await page.evaluate(() => { window.failSave = true; });
  await page.clock.runFor(600);
  await page.waitForFunction(() => window.writes.length === 1 && !document.getElementById('danmakuScheduledToggle').disabled);
  assert.equal(await page.evaluate(() => window.remote.scheduledDanmaku.mode), 'fixed');
  await page.evaluate(() => window.fixed.refresh());
  assert.equal(await page.locator('#danmakuScheduledMin').inputValue(), '70');
  assert.deepEqual(await page.locator('#danmakuScheduledLibraryList input').evaluateAll(
    (inputs) => inputs.map((input) => input.value),
  ), ['上舰解锁点歌月卡', '欢迎发送菜单查看互动']);
  await page.evaluate(async () => { window.failSave = false; await window.fixed.refresh(); });
  await page.clock.runFor(600);
  await page.waitForFunction(() => window.remote.scheduledDanmaku.mode === 'random');
  assert.deepEqual(await page.evaluate(() => window.remote.scheduledDanmaku), {
    mode: 'random', intervalSeconds: 300, minSeconds: 70, maxSeconds: 90, selection: 'random',
    messages: ['上舰解锁点歌月卡', '欢迎发送菜单查看互动'],
  });
  assert.equal(await page.locator('#danmakuScheduledToggle').isChecked(), false);
});

test('scheduled library auto-saves distant edits up to capacity while searches do not write', async (t) => {
  const page = await editorFixture(t, 'send');
  const original = Array.from({ length: 299 }, (_, index) => `文案 ${index + 1}`);
  await page.evaluate(async (messages) => {
    window.remote.scheduledDanmaku.messages = messages;
    await window.fixed.refresh();
  }, original);
  await page.getByRole('button', { name: '设置定时随机弹幕' }).click();
  const list = page.locator('#danmakuScheduledLibraryList');
  await page.locator('#danmakuScheduledLibrarySearch').fill('文案 299');
  assert.equal(await list.locator('input').count(), 1);
  await page.clock.runFor(600);
  assert.equal(await page.evaluate(() => window.writes.length), 0);
  await page.getByLabel('定时弹幕第 299 条', { exact: true }).fill('末条已编辑');
  await page.locator('#danmakuScheduledLibrarySearch').fill('文案 7');
  await page.getByLabel('定时弹幕第 7 条', { exact: true }).fill('第二页已编辑');
  await page.locator('#danmakuScheduledLibrarySearch').fill('文案 8');
  await page.getByRole('button', { name: '删除第 8 条定时弹幕', exact: true }).click();
  await page.locator('#danmakuScheduledLibraryAdd').click();
  await page.getByLabel('定时弹幕第 299 条', { exact: true }).fill('新增文案');
  await page.locator('#danmakuScheduledLibraryAdd').click();
  await page.getByLabel('定时弹幕第 300 条', { exact: true }).fill('最后一个空位');
  assert.equal(await page.locator('#danmakuScheduledLibraryAdd').isDisabled(), true);
  await page.clock.runFor(600);
  await page.waitForFunction(() => window.remote.scheduledDanmaku.messages.length === 300);
  const expected = [...original];
  expected[6] = '第二页已编辑';
  expected[298] = '末条已编辑';
  expected.splice(7, 1);
  expected.push('新增文案');
  expected.push('最后一个空位');
  assert.deepEqual(await page.evaluate(() => window.remote.scheduledDanmaku.messages), expected);
  assert.equal(await page.locator('#danmakuScheduledToggle').isChecked(), false);
});

test('scheduled auto-save rejects invalid off-page drafts and clears them when the account changes', async (t) => {
  const page = await editorFixture(t, 'send');
  await page.getByRole('button', { name: '设置定时随机弹幕' }).click();
  for (let index = 1; index <= 30; index++) {
    await page.locator('#danmakuScheduledLibraryAdd').click();
    if (index !== 1) await page.getByLabel(`定时弹幕第 ${index} 条`, { exact: true }).fill(`文案 ${index}`);
  }
  await page.clock.runFor(600);
  assert.equal(await page.evaluate(() => window.writes.length), 0);
  await page.locator('#danmakuScheduledLibrarySearch').fill('');
  const first = page.getByLabel('定时弹幕第 1 条', { exact: true });
  assert.equal(await first.isVisible(), true);
  await first.fill('字'.repeat(121));
  await page.clock.runFor(600);
  assert.equal(await page.evaluate(() => window.writes.length), 0);
  await first.fill('😀'.repeat(120));
  await page.evaluate(() => { window.holdSave = true; });
  await page.clock.runFor(600);
  await page.waitForFunction(() => typeof window.finishSave === 'function');
  await page.evaluate(() => { window.changeAccount({ state: 'unauthorized' }); window.finishSave(); });
  assert.equal(await page.locator('#danmakuScheduledLibraryList input').count(), 0);
});

test('exact rule drafts survive failed saves and are cleared when the account changes during a save', async (t) => {
  const page = await editorFixture(t);
  await page.getByRole('button', { name: '编辑完整匹配回复', exact: true }).click();
  const field = page.getByLabel('第 1 条完整匹配回复的回复内容', { exact: true });
  await field.fill('保留我的草稿');
  await page.evaluate(() => { window.failSave = true; });
  await saveEdits(page, '#danmakuExactReplySaveBtn');
  await page.locator('#danmakuExactReplyStatus').filter({ hasText: '保存失败' }).waitFor({ state: 'attached' });
  await page.evaluate(() => window.fixed.refresh());
  assert.equal(await field.inputValue(), '保留我的草稿');
  await page.evaluate(() => { window.failSave = false; window.holdSave = true; });
  await saveEdits(page, '#danmakuExactReplySaveBtn');
  await page.waitForFunction(() => typeof window.finishSave === 'function');
  await page.evaluate(() => { window.changeAccount({ state: 'unauthorized' }); window.finishSave(); });
  assert.equal(await page.locator('#danmakuExactReplyList input:not([readonly])').count(), 0);
  assert.equal(await page.locator('#danmakuExactReplyToggle').isChecked(), false);
});

test('switching timer modes preserves saved values for inactive interval fields', async (t) => {
  const page = await editorFixture(t, 'send');
  await page.getByRole('button', { name: '设置定时随机弹幕' }).click();
  await page.locator('#danmakuScheduledInterval').fill('');
  await page.locator('#danmakuScheduledMode').selectOption('random');
  await page.locator('#danmakuScheduledMin').fill('30');
  await page.locator('#danmakuScheduledMax').fill('60');
  await page.clock.runFor(600);
  await page.waitForFunction(() => window.remote.scheduledDanmaku.mode === 'random');
  assert.equal(await page.evaluate(() => window.remote.scheduledDanmaku.intervalSeconds), 300);
  await page.locator('#danmakuScheduledMin').fill('');
  await page.locator('#danmakuScheduledMax').fill('1');
  await page.locator('#danmakuScheduledMode').selectOption('fixed');
  await page.locator('#danmakuScheduledInterval').fill('120');
  await page.clock.runFor(600);
  await page.waitForFunction(() => window.remote.scheduledDanmaku.mode === 'fixed');
  assert.deepEqual(await page.evaluate(() => window.remote.scheduledDanmaku), {
    mode: 'fixed', intervalSeconds: 120, minSeconds: 30, maxSeconds: 60, selection: 'sequential', messages: [],
  });
});

test('scheduled auto-save preserves edits made during a request and cancels queued writes on account change', async (t) => {
  const page = await editorFixture(t, 'send');
  await page.getByRole('button', { name: '设置定时随机弹幕' }).click();
  await page.locator('#danmakuScheduledLibraryAdd').click();
  const input = page.getByLabel('定时弹幕第 1 条', { exact: true });
  await page.evaluate(() => { window.holdSave = true; });
  await input.fill('第一次修改');
  await page.clock.runFor(600);
  await page.waitForFunction(() => typeof window.finishSave === 'function');
  await input.fill('保存期间继续修改');
  await page.clock.runFor(600);
  await page.evaluate(() => { window.holdSave = false; window.finishSave(); });
  await page.clock.runFor(600);
  await page.waitForFunction(() => window.remote.scheduledDanmaku.messages[0] === '保存期间继续修改');
  assert.equal(await input.inputValue(), '保存期间继续修改');
  assert.equal(await input.evaluate(node => node === document.activeElement), true);
  assert.equal(await page.evaluate(() => window.writes.length), 2);
  await input.fill('旧账号待保存内容');
  await page.evaluate(() => window.changeAccount({ state: 'unauthorized' }));
  await page.clock.runFor(600);
  assert.equal(await page.evaluate(() => window.writes.length), 2);
  assert.equal(await page.locator('#danmakuScheduledLibraryList input').count(), 0);
});
