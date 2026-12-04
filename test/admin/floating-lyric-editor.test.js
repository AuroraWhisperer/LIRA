'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { readAdminFragmentHtml } = require('../helpers/admin-html');
const { startComponentPreviewServer } = require('../helpers/component-preview-server');
const { useSharedBrowser } = require('../helpers/shared-browser');

const openSession = useSharedBrowser();
let fixture;
test.before(async () => {
  const markup = readAdminFragmentHtml('pages/admin/song/desktop-lyric.html');
  fixture = await startComponentPreviewServer({ parentHtml: `<!doctype html><meta charset="utf-8">${markup}
    <script type="module">
      import { desktopLyric } from '/js/admin/desktop-lyric.js';
      import { stateService } from '/js/admin/state.js';
      import { enhanceColorControls } from '/js/shared/color-control.js';
      import { enhanceSelects } from '/js/shared/select-menu.js';
      document.getElementById('desktopLyricPage').hidden = false;
      window.updateLyrics = patch => stateService.applySnapshot({ ...stateService.getAppState(), ...patch });
      updateLyrics({ settings: { desktopLyricFontSize: '52' } });
      enhanceSelects();
      enhanceColorControls();
      desktopLyric.initDesktopLyricForm();
    </script>` });
  assert.equal((await fetch(`${fixture.origin}/preview-test-host`)).status, 200);
});
test.after(() => fixture?.close());

async function openPage(t, installBridge) {
  const session = openSession();
  const page = await session.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await session.close(); assert.deepEqual(errors, []); });
  if (installBridge) await page.addInitScript(installBridge);
  await page.goto(`${fixture.origin}/preview-test-host`);
  return page;
}

test('tab navigation preserves floating window state and explicit opening forwards live changes throughout its lifetime', async t => {
  const page = await openPage(t, () => {
    let notify;
    let status = { open: false, locked: false };
    window.opens = 0;
    window.sent = [];
    const report = (open, locked) => {
      status = { open, locked };
      notify?.(status);
      return status;
    };
    window.floatingLyrics = {
      getStatus: async () => status,
      onStatus(cb) { notify = cb; return () => { notify = null; window.unsubscribed = true; }; },
      open() {
        window.opens++;
        return new Promise(resolve => { window.finishOpen = () => resolve(report(true, false)); });
      },
      onScaleChanged(cb) { window.reportScale = cb; return () => { window.reportScale = null; }; },
      close: async () => report(false, false),
      setLocked: async locked => report(true, locked),
      publish(kind, value) { window.sent.push({ kind, value }); },
    };
  });
  const basic = page.locator('#desktopLyricBasicTab');
  const floating = page.locator('#desktopLyricFloatingTab');
  await basic.press('End');
  assert.equal(await page.evaluate(() => window.opens), 0);
  await page.locator('#floatingLyricWindowToggle').click();
  await floating.press('Home');
  await basic.press('End');
  await floating.press('Enter');
  await page.evaluate(() => {
    updateLyrics({ lyricTimeline: { status: 'ready', lines: [{ text: '合成歌词', startMs: 0 }] },
      lyricState: { generation: 1, sequence: 1, currentMs: 1234 } });
  });
  assert.equal(await page.evaluate(() => window.sent.length), 0);
  await page.evaluate(() => window.finishOpen());
  const seed = await page.evaluate(() => window.sent);
  assert.equal(seed.find(item => item.kind === 'state').value.currentMs, 1234);
  assert.equal(seed.find(item => item.kind === 'timeline').value.lines[0].text, '合成歌词');
  assert.equal(seed.filter(item => item.kind === 'appearance').length, 1);
  await page.evaluate(() => window.reportScale(125));
  const scale = page.getByRole('spinbutton', { name: '整体缩放（百分比）' });
  assert.equal(await scale.inputValue(), '125');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('admin.floatingLyrics.appearance:v1')).scalePercent), 125);
  assert.equal(await page.evaluate(() => window.sent.filter(item => item.kind === 'appearance').length), 1);
  const livePreview = page.locator('#desktopLyricLivePreview');
  const browserSource = page.locator('#desktopLyricCopyUrlBtn');
  assert.equal(await livePreview.isVisible(), true);
  assert.match(await browserSource.getAttribute('title'), /layer=basic/);

  const opacity = page.getByRole('spinbutton', { name: '不透明度（百分比）', exact: true });
  await opacity.fill('76');
  await opacity.press('Tab');
  assert.equal(await page.evaluate(() => window.sent.filter(item => item.kind === 'appearance').at(-1).value.opacity), 0.76);
  await page.locator('[data-floating-field="karaokeMode"][value="discrete"]').check();
  assert.equal(await page.evaluate(() => window.sent.filter(item => item.kind === 'appearance').at(-1).value.karaokeMode), 'discrete');
  await page.getByRole('button', { name: '锁定窗口', exact: true, pressed: false }).click();
  assert.equal(await page.evaluate(async () => (await window.floatingLyrics.getStatus()).locked), true);
  await page.locator('#desktopLyricAdvancedTab').click();
  assert.equal(await livePreview.isVisible(), true);
  const advancedSource = await browserSource.getAttribute('title');
  assert.match(advancedSource, /layer=advanced/);
  await page.evaluate(() => updateLyrics({ lyricState: { generation: 1, sequence: 2, currentMs: 2345 } }));
  await floating.click();
  assert.equal(await livePreview.isVisible(), true);
  assert.equal(await browserSource.getAttribute('title'), advancedSource);
  await page.getByRole('button', { name: '锁定窗口', exact: true, pressed: true }).click();
  assert.deepEqual(await page.evaluate(() => window.floatingLyrics.getStatus()), { open: true, locked: false });
  assert.equal(await page.evaluate(() => window.opens), 1);
  assert.deepEqual(await page.evaluate(() => window.sent.filter(item => item.kind === 'state').map(item => item.value.currentMs)), [1234, 2345]);
  assert.equal(await page.evaluate(() => window.sent.filter(item => item.kind === 'timeline').length), 1);

  await page.locator('#floatingLyricWindowToggle').click();
  assert.equal(await livePreview.isVisible(), true);
  await basic.click();
  await floating.click();
  assert.equal(await page.evaluate(() => window.opens), 1);
  const count = await page.evaluate(() => window.sent.length);
  await page.evaluate(() => updateLyrics({ lyricState: { generation: 1, sequence: 3, currentMs: 3456 } }));
  assert.equal(await page.evaluate(() => window.sent.length), count);
  await page.locator('#floatingLyricWindowToggle').click();
  await page.evaluate(() => window.finishOpen());
  assert.equal(await page.evaluate(() => window.sent.at(-1).value.currentMs), 3456);
  assert.equal(await page.evaluate(() => window.sent.filter(item => item.kind === 'appearance').at(-1).value.scalePercent), 125);
  const beforePreset = await page.evaluate(() => window.sent.filter(item => item.kind === 'appearance').length);
  await page.getByRole('button', { name: '配色预设', exact: true }).click();
  await page.getByRole('option', { name: '海洋蓝', exact: true }).click();
  assert.equal(await page.evaluate(() => window.sent.filter(item => item.kind === 'appearance').length), beforePreset + 1);
  assert.equal(await scale.inputValue(), '125');
  await page.getByRole('button', { name: '锁定窗口', exact: true, pressed: false }).click();
  await page.locator('#floatingLyricResetBtn').click();
  await page.getByRole('button', { name: '恢复桌面默认', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.lira-confirm-dialog'));
  assert.equal(await page.evaluate(() => window.sent.filter(item => item.kind === 'appearance').length), beforePreset + 2);
  assert.equal(await scale.inputValue(), String(seed.find(item => item.kind === 'appearance').value.scalePercent));
  assert.deepEqual(await page.evaluate(() => window.floatingLyrics.getStatus()), { open: true, locked: true });
  const afterHide = await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
    const before = window.sent.length;
    updateLyrics({ lyricState: { generation: 1, sequence: 4, currentMs: 4567 } });
    return { sent: window.sent.length - before, unsubscribed: window.unsubscribed };
  });
  assert.deepEqual(afterHide, { sent: 0, unsubscribed: true });
});

test('floating appearance survives reload and cannot commit an unfinished broadcast edit, including without a bridge', async t => {
  const page = await openPage(t);
  const writes = [];
  await page.route('**/api/settings', route => {
    const patch = route.request().postDataJSON();
    writes.push(patch);
    return route.fulfill({ json: { ok: true, data: { settings: patch } } });
  });
  await page.locator('#desktopLyricFloatingTab').click();
  const defaultSung = await page.locator('[data-floating-field="sungColor"]').inputValue();
  const defaultSize = await page.getByRole('spinbutton', { name: '字号（像素）', exact: true }).inputValue();
  const defaultKaraoke = await page.locator('[data-floating-field="karaokeMode"]:checked').inputValue();
  const auxiliarySize = page.getByRole('spinbutton', { name: '翻译与音译字号（百分比）', exact: true });
  const shadowStrength = page.getByRole('spinbutton', { name: '阴影强度（百分比）', exact: true });
  const strokeWidth = page.getByRole('spinbutton', { name: '描边宽度（像素）', exact: true });
  const defaultAuxiliarySize = await auxiliarySize.inputValue();
  const defaultShadowStrength = await shadowStrength.inputValue();
  const defaultStrokeWidth = await strokeWidth.inputValue();
  await page.evaluate(() => { document.getElementById('desktopLyricFontSize').value = '68'; });
  const size = page.getByRole('spinbutton', { name: '字号（像素）', exact: true });
  await size.fill('61');
  await size.press('Tab');
  const width = page.getByRole('spinbutton', { name: '基准宽度（像素）' });
  await width.fill('850');
  await page.getByRole('radio', { name: '竖排', exact: true }).check();
  const height = page.getByRole('spinbutton', { name: '基准高度（像素）' });
  await height.fill('550');
  await page.getByRole('checkbox', { name: '显示音译 / 罗马音', exact: true }).check();
  await page.getByRole('checkbox', { name: '优先使用繁体字形', exact: true }).check();
  await page.getByRole('checkbox', { name: '覆盖任务栏区域', exact: true }).check();
  await page.getByRole('checkbox', { name: '窗口置顶', exact: true }).uncheck();
  await page.locator('[data-floating-field="karaokeMode"][value="discrete"]').check();
  await auxiliarySize.fill('67');
  await shadowStrength.fill('42');
  await strokeWidth.fill('2.8');
  await page.getByRole('checkbox', { name: '文字阴影', exact: true }).uncheck();
  await page.getByRole('checkbox', { name: '文字描边', exact: true }).uncheck();
  await page.getByRole('checkbox', { name: '显示翻译', exact: true }).uncheck();
  await page.getByRole('checkbox', { name: '显示音译 / 罗马音', exact: true }).uncheck();
  await page.getByRole('button', { name: '配色预设', exact: true }).click();
  await page.getByRole('option', { name: '海洋蓝', exact: true }).click();
  const palette = await page.evaluate(() => JSON.parse(localStorage.getItem('admin.floatingLyrics.appearance:v1')));
  assert.notEqual(palette.sungColor, defaultSung);
  assert.equal(palette.traditionalMode && palette.coverTaskbar, true);
  assert.equal(palette.alwaysOnTop, false);
  assert.equal(palette.translationScale, .67, 'displayed percentages persist as ratios even while their controls are folded away');
  assert.equal(palette.shadowIntensity, .42);
  await page.clock.runFor(600);
  assert.equal(writes.length, 0);
  await page.reload();
  await page.locator('#desktopLyricFloatingTab').click();
  assert.equal(await size.inputValue(), '61');
  assert.equal(await height.inputValue(), '550');
  assert.equal(await page.getByRole('checkbox', { name: '显示音译 / 罗马音', exact: true }).isChecked(), false);
  assert.equal(await page.getByRole('checkbox', { name: '优先使用繁体字形', exact: true }).isChecked(), true);
  assert.equal(await page.getByRole('checkbox', { name: '覆盖任务栏区域', exact: true }).isChecked(), true);
  assert.equal(await page.getByRole('checkbox', { name: '窗口置顶', exact: true }).isChecked(), false);
  assert.equal(await page.locator('[data-floating-field="karaokeMode"]:checked').inputValue(), 'discrete');
  await page.getByRole('checkbox', { name: '显示音译 / 罗马音', exact: true }).check();
  await page.getByRole('checkbox', { name: '文字阴影', exact: true }).check();
  await page.getByRole('checkbox', { name: '文字描边', exact: true }).check();
  assert.equal(await auxiliarySize.inputValue(), '67');
  assert.equal(await shadowStrength.inputValue(), '42');
  assert.equal(await strokeWidth.inputValue(), '2.8', 'disabling the effect must not reset its last chosen appearance');
  assert.equal(await page.locator('#floatingLyricColorPreset').inputValue(), 'ocean');
  const sung = page.locator('[data-floating-field="sungColor"]');
  assert.equal(await sung.inputValue(), palette.sungColor);
  assert.equal(await sung.locator('..').locator('.lira-color-hex-value').textContent(), palette.sungColor.toUpperCase());
  await sung.evaluate(input => { input.value = '#123456'; input.dispatchEvent(new Event('input', { bubbles: true })); });
  assert.equal(await page.locator('#floatingLyricColorPreset').inputValue(), 'custom');
  await sung.evaluate((input, value) => { input.value = value; input.dispatchEvent(new Event('change', { bubbles: true })); }, palette.sungColor);
  assert.equal(await page.locator('#floatingLyricColorPreset').inputValue(), 'ocean');
  await page.getByRole('radio', { name: '横排', exact: true }).check();
  assert.equal(await width.inputValue(), '850');
  await page.evaluate(() => { document.getElementById('desktopLyricFontSize').value = '68'; });
  await page.locator('#floatingLyricResetBtn').click();
  await page.getByRole('button', { name: '恢复桌面默认', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.lira-confirm-dialog'));
  assert.equal(await size.inputValue(), defaultSize);
  assert.equal(await sung.inputValue(), defaultSung);
  assert.equal(await sung.locator('..').locator('.lira-color-hex-value').textContent(), defaultSung.toUpperCase());
  assert.equal(await page.locator('#floatingLyricColorPreset').inputValue(), 'warm');
  assert.equal(await auxiliarySize.inputValue(), defaultAuxiliarySize);
  assert.equal(await shadowStrength.inputValue(), defaultShadowStrength);
  assert.equal(await strokeWidth.inputValue(), defaultStrokeWidth);
  const reset = await page.evaluate(() => JSON.parse(localStorage.getItem('admin.floatingLyrics.appearance:v1')));
  assert.equal(reset.showRoma || reset.traditionalMode || reset.coverTaskbar, false);
  assert.equal(reset.karaokeMode, defaultKaraoke);
  assert.equal(writes.length, 0);
  await page.locator('#desktopLyricBasicTab').click();
  assert.equal(await page.locator('#desktopLyricFontSize').inputValue(), '68');
  const committed = page.waitForResponse(response => response.url().endsWith('/api/settings'));
  await page.locator('#desktopLyricFontSizeNumber').fill('58');
  await page.locator('#desktopLyricFontSizeNumber').press('Tab');
  await committed;
  assert.deepEqual(writes, [{ desktopLyricFontSize: '58' }]);
});
