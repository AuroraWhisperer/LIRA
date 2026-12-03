'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { useSharedBrowser } = require('../helpers/shared-browser');
const { startComponentPreviewServer } = require('../helpers/component-preview-server');
const { readAdminFragmentHtml } = require('../helpers/admin-html');
const { createSettingsStore, DEFAULT_SETTINGS } = require('../../src/storage/settings-store');
const { migrateTestSongDb } = require('../helpers/song-database');

const openBrowserSession = useSharedBrowser();

async function openPicker(t) {
  let authorized = true;
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migrateTestSongDb(db);
  const store = createSettingsStore(db);
  const server = await startComponentPreviewServer({
    parentHtml: `<link rel="stylesheet" href="/css/admin/toolbox/settings.css">
      ${readAdminFragmentHtml('pages/admin/toolbox/settings.html')}`,
    isLicenseAuthorized: () => authorized,
    getState: () => ({ settings: store.getSettings() }),
    settings: { defaults: DEFAULT_SETTINGS, get: store.getSettings, setMany: store.setSettings,
      listAccountAvatarUploads: store.listAccountAvatarUploads },
  });
  t.after(() => server.close());
  const session = openBrowserSession();
  t.after(() => session.close());
  const page = await session.newPage();
  await page.setExtraHTTPHeaders({ Authorization: `Bearer ${server.token}` });
  page.setDefaultTimeout(5000);
  const url = `${server.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  async function open() {
    await page.goto(url);
    await page.evaluate(async () => {
      const { initLicenseAccountDevice } = await import('/js/admin/settings-license.js');
      const response = await fetch('/api/state');
      const { data } = await response.json();
      document.getElementById('otherSettingsFeature').hidden = document.getElementById('settingsAccountPanel').hidden = false;
      await initLicenseAccountDevice({ documentRef: document, getSettings: () => data.settings,
        licenseBridge: { getProfile: async () => ({ streamer: { accountName: 'Fixture' } }) } });
    });
  }
  await open();
  return { page, open, store, authorize(value) { authorized = value; } };
}

test('avatar previews can be discarded, a failed save preserves the draft, and a saved center crop reopens', async t => {
  const { page, open, store, authorize } = await openPicker(t);
  const trigger = page.getByRole('button', { name: '更换账号头像', exact: true });
  const card = page.locator('#licenseAccountAvatarImage');
  const dialog = page.locator('#accountAvatarDialog');
  const preview = dialog.locator('#accountAvatarPreview');
  const save = dialog.locator('#accountAvatarSave');
  const otter = dialog.getByRole('radio', { name: '水獭', exact: true });
  await trigger.press('Enter');
  await page.keyboard.press('ArrowRight');
  assert.equal(await preview.getAttribute('src'), '/img/account-avatars/cat.webp');
  await dialog.locator('#accountAvatarCancel').click();
  assert.equal(await card.getAttribute('src'), '/img/account-avatars/fox.webp');
  await card.click();
  assert.equal(await dialog.getByRole('radio', { name: '狐狸', exact: true }).isChecked(), true);
  await otter.check();
  await save.click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(store.getSettings().accountAvatar, 'otter');

  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 120; canvas.height = 40;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'blue';
    ctx.fillRect(0, 0, 120, 40);
    ctx.fillStyle = 'lime';
    ctx.fillRect(40, 0, 40, 40);
    return canvas.toDataURL().split(',')[1];
  });
  await trigger.click();
  await dialog.locator('input[type=file]').setInputFiles({ name: 'wide.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await dialog.locator('#accountAvatarPreview[src^="data:image/webp;base64,"]').waitFor();
  const thumbnail = await preview.getAttribute('src');
  assert.ok(thumbnail.length <= 32 * 1024);
  const cropped = await preview.evaluate(async image => {
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    return { width: canvas.width, height: canvas.height,
      greenEdges: [2, canvas.width - 3].every(x => ctx.getImageData(x, 64, 1, 1).data[1] > 240) };
  });
  assert.deepEqual(cropped, { width: 128, height: 128, greenEdges: true });
  authorize(false);
  await save.click();
  await dialog.locator('#accountAvatarStatus[data-error]').waitFor();
  assert.equal(await card.getAttribute('src'), '/img/account-avatars/otter.webp');
  assert.equal(await preview.getAttribute('src'), thumbnail);
  authorize(true);
  await save.click();
  await dialog.waitFor({ state: 'hidden' });
  await open();
  assert.equal(await card.getAttribute('src'), thumbnail);
});

test('saved uploads can be chosen again after another upload, a preset and a reload', async t => {
  const { page, open } = await openPicker(t);
  const trigger = page.locator('#licenseAccountAvatar');
  const dialog = page.locator('#accountAvatarDialog');
  const library = dialog.getByRole('group', { name: '已上传头像' });
  const save = dialog.locator('#accountAvatarSave');
  async function chooseFile(name) {
    await dialog.locator('input[type=file]').setInputFiles(path.resolve(__dirname, '../../public/img/account-avatars', name));
    await dialog.locator('#accountAvatarSave:enabled').waitFor();
    return dialog.locator('#accountAvatarPreview').getAttribute('src');
  }
  async function saveAndReopen() {
    await save.click();
    await dialog.waitFor({ state: 'hidden' });
    await trigger.click();
  }
  await trigger.click();
  const first = await chooseFile('fox.webp');
  await saveAndReopen();
  const second = await chooseFile('cat.webp');
  await dialog.getByRole('button', { name: '取消' }).click();
  await trigger.click();
  await library.waitFor();
  assert.equal(await library.getByRole('radio').count(), 1, 'cancelling leaves the upload out of the collection');
  await chooseFile('cat.webp');
  await saveAndReopen();
  await dialog.getByRole('radio', { name: '水獭' }).check();
  await save.click();
  await dialog.waitFor({ state: 'hidden' });
  await open();
  await trigger.click();
  await library.waitFor();
  const options = library.getByRole('radio');
  assert.deepEqual(await options.evaluateAll(inputs => inputs.map(input => input.value)), [second, first]);
  await options.last().check();
  await saveAndReopen();
  await library.waitFor();
  assert.equal(await options.count(), 2, 'reusing an upload does not duplicate it');
  assert.equal(await page.locator('#licenseAccountAvatarImage').getAttribute('src'), first);
  assert.equal(await options.last().isChecked(), true);
});

test('avatar input limits apply before bitmap decode and mislabeled files cannot enter the preview', async t => {
  const { page } = await openPicker(t);
  const results = await page.evaluate(async () => {
    const { prepareAccountAvatar } = await import('/js/admin/account-avatar-image.js');
    const canvas = document.createElement('canvas');
    const blob = type => new Promise(resolve => canvas.toBlob(resolve, type));
    canvas.width = 40; canvas.height = 120;
    const supported = [];
    for (const type of ['image/jpeg', 'image/webp']) supported.push(await prepareAccountAvatar(await blob(type)));
    const original = window.createImageBitmap;
    let decodes = 0;
    window.createImageBitmap = (...args) => { decodes++; return original(...args); };
    try {
      canvas.width = 8193; canvas.height = 1;
      const wide = await blob('image/png');
      const pixels = new DataView(await wide.arrayBuffer());
      pixels.setUint32(16, 5000); pixels.setUint32(20, 5000);
      const inputs = [wide, new Blob([pixels]), new Blob([new Uint8Array(8 * 1024 * 1024 + 1)]),
        new File(['not an image'], 'invalid.png', { type: 'image/png' })];
      const results = await Promise.allSettled(inputs.map(prepareAccountAvatar));
      return { decodes, rejected: results.every(result => result.status === 'rejected'),
        supported: supported.every(url => url.startsWith('data:image/webp;base64,')) };
    } finally {
      window.createImageBitmap = original;
    }
  });
  assert.deepEqual(results, { decodes: 0, rejected: true, supported: true });
});

test('a late photo decode cannot replace a preset reselected while the photo was loading', async t => {
  const { page } = await openPicker(t);
  await page.locator('#licenseAccountAvatar').click();
  await page.evaluate(async () => {
    const bitmap = window.createImageBitmap;
    const ready = Promise.withResolvers();
    const resume = Promise.withResolvers();
    window.createImageBitmap = async file => {
      window.createImageBitmap = bitmap;
      const decoded = await bitmap(file);
      ready.resolve();
      await resume.promise;
      return decoded;
    };
    const canvas = document.createElement('canvas');
    const blob = await new Promise(resolve => canvas.toBlob(resolve));
    const files = new DataTransfer();
    files.items.add(new File([blob], 'test.png', { type: 'image/png' }));
    const input = document.getElementById('accountAvatarFile');
    input.files = files.files;
    input.dispatchEvent(new Event('change'));
    await ready.promise;
    // Reselect the already checked radio. Its native change event does not fire.
    document.querySelector('input[value="fox"][name="accountAvatarPreset"]').click();
    resume.resolve();
    await new Promise(requestAnimationFrame);
  });
  assert.equal(await page.locator('#accountAvatarPreview').getAttribute('src'), '/img/account-avatars/fox.webp');
  assert.equal(await page.locator('#accountAvatarSave').isDisabled(), true);
});
