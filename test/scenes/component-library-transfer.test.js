'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { createScratchDirectory } = require('../helpers/scratch-directory');
const { startCanvasOutputFixture } = require('../helpers/canvas-output-fixture');
const { createComponentLibraryTransfer } = require('../../src/server/component-library-transfer');
const { MAX_SCENE_BYTES } = require('../../src/scenes/scene-contract');
const { getClockConfig } = require('../../src/server/clock-contract');
const { createComponentStyleStore } = require('../../src/storage/component-style-store');
const { createComponentStyleLibrary } = require('../../src/server/component-style-library');
const { createComponentWebLibrary } = require('../../src/server/component-web-library');
const { pruneUploadedMedia } = require('../../src/server/uploaded-media-retention');
const { storeTextImage } = require('../../src/server/scene-text-images');
const { createStoredStyleZip } = require('../../scripts/component-style-zip');
const { createTextBoxDefaults } = require('../../public/js/shared/text-box-config.js');
const { createSceneItemController } = require('../../public/js/admin/scene-item-controller.js');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
const webp = fs.readFileSync(path.resolve(__dirname, '../../public/img/component-previews/clock-moonlit-fan.webp'));
const allow = () => {};
const bytes = async stream => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return Buffer.concat(chunks); };
const item = (type, config, name = type) => ({ id: randomUUID(), type, name, x: 0, y: 0, width: 320, height: 180,
  visible: true, locked: false, appearance: { mode: 'independent', config } });

async function fixture(t, withContents = true, extraContext) {
  const dataDir = createScratchDirectory('library-transfer-', t);
  const server = await startCanvasOutputFixture({ dataDir, extraContext }); t.after(() => server.close());
  const library = createComponentStyleLibrary(dataDir); const store = createComponentStyleStore(dataDir);
  const transfer = createComponentLibraryTransfer({ dataDir, scenes: server.service });
  if (!withContents) return { dataDir, server, library, store, transfer };
  const manifest = { schemaVersion: 2, id: 'test.transfer', version: '1.0.0', name: '配套许愿', styles: [{
    type: 'gift-wishes', name: '许愿', preset: 'moonlit-wishes', width: 640, height: 143, preview: 'frame.webp',
    resources: { '/img/shared/gift-wish-moonlit.webp': 'frame.webp', '/img/shared/gift-wish-moonlit-start.svg': 'star.svg' },
  }] };
  const archive = createStoredStyleZip(new Map([['lira-pack.json', Buffer.from(JSON.stringify(manifest))],
    ['frame.webp', webp], ['star.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')]]));
  const inspected = await library.inspect(Readable.from([archive]), allow, 'gift-wishes');
  const pack = await library.install(inspected.id, allow, 'gift-wishes');
  library.config({ id: pack.styles[0].id, patch: { limit: 4, gap: 20 } });
  const text = storeTextImage(dataDir, png, 'image/png');
  const imageId = path.basename(text.imagePath, '.png');
  const entry = `${imageId}.html`;
  const web = await createComponentWebLibrary(dataDir).add([
    { path: entry, stream: Readable.from(['<html><img src="image.png"><script src="empty.js"></script></html>']) },
    { path: 'image.png', stream: Readable.from([png]) }, { path: 'empty.js', stream: Readable.from([]) },
  ], { type: 'background', entry, name: '网页背景' }, allow);
  const created = server.service.create({ title: '备份场景', canvas: { width: 1920, height: 1080 } });
  const document = { ...created.document, items: [item('gift-wishes', pack.styles[0].config),
    item('browser', { ...web.styles[0].config, styleParameters: { [`web:${web.id}`]: { outline: { width: 3 } } } }),
    item('browser', { url: 'https://provider.test/?token=SYNTHETIC_PRIVATE_TOKEN', viewportWidth: 800, viewportHeight: 600 }),
    item('text-box', { ...createTextBoxDefaults(), nodes: [{ type: 'image', name: '配图', src: text.imagePath },
      { type: 'text', text: `配图编号 ${imageId}，工单 ${randomUUID()}` }] })] };
  const saved = server.service.save({ id: document.id, document, expectedRevision: created.revision });
  server.service.publishCanvas({ id: document.id, expectedRevision: saved.revision, expectedPublishedVersion: 0 });
  return { dataDir, server, library, store, transfer, pack, web, document };
}

test('a published poll backs up and restores the complete title and hint at their grapheme limits', async t => {
  const source = await fixture(t, false);
  const scenes = source.server.service;
  const { document, revision } = scenes.create({ title: '投票', canvas: { width: 800, height: 600 } });
  document.items.push(item('interactions', {}));
  const saved = scenes.save({ id: document.id, document, expectedRevision: revision });
  scenes.publishCanvas({ id: document.id, expectedRevision: saved.revision, expectedPublishedVersion: 0 });
  const hint = '提'.repeat(79) + '👍🏻';
  for (const title of ['票'.repeat(59) + '👍', '票'.repeat(59) + '👍🏻']) {
    const settings = await fetch(`${source.server.origin}/api/settings`, { method: 'POST',
      headers: { Authorization: `Bearer ${source.server.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ interactionOverlayTitle: title, interactionOverlayHint: hint }) });
    assert.equal(settings.status, 200);
    const target = await fixture(t, false);
    const preview = await target.transfer.inspect(source.transfer.backup(allow), allow);
    assert.equal((await target.transfer.restore(preview.id, allow)).created, 2);
    for (const record of target.server.service.list()) {
      const config = record.document.items[0].appearance.config;
      assert.equal(config.interactionOverlayTitle, title);
      assert.equal(config.interactionOverlayHint, hint);
    }
  }
});

test('saved and published native boards round-trip without copying the source power preference into scene config', async t => {
  const display = { songs: { list: () => [] }, gifts: { getBlindBoxStats: () => ({}) } };
  for (const length of [80, 81]) await t.test(`${length}-character public titles`, async t => {
    const source = await fixture(t, false, display); const target = await fixture(t, false, display);
    const boardTitle = '展'.repeat(length); const blindboxTitle = '榜'.repeat(length);
    const settings = await fetch(`${source.server.origin}/api/settings`, { method: 'POST',
      headers: { Authorization: `Bearer ${source.server.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ overlayLowPowerMode: 'true', songBoardSyncTheme: 'false', songBoardTitle: boardTitle,
        songBoardFontSize: '42', blindboxOverlayTitle: blindboxTitle, blindboxCompact: 'false' }) });
    assert.equal(settings.status, 200);
    Object.assign(target.server.runtime.settings, { overlayLowPowerMode: 'false', songBoardSyncTheme: 'false',
      songBoardTitle: '接收端歌单', blindboxOverlayTitle: '接收端盲盒' });
    const local = source.server.service;
    const { document, revision } = local.create({ title: '默认展示板与盲盒', canvas: { width: 1280, height: 720 } });
    document.items.push(item('songlist', { songBoardTitle: '布局歌单', songBoardFontSize: '34' }),
      item('blindbox', { blindboxOverlayTitle: '布局盲盒', compact: true }));
    const saved = local.save({ id: document.id, document, expectedRevision: revision });
    local.publishCanvas({ id: document.id, expectedRevision: saved.revision, expectedPublishedVersion: 0 });
    document.items[0].x = 120;
    local.save({ id: document.id, document, expectedRevision: saved.revision });
    const live = await local.getOutput({ ...local.getSource(local.getCanvas().outputId), version: 0 });
    assert.equal(live.appearances[document.items[0].id].songBoardTitle, boardTitle);
    assert.equal(live.appearances[document.items[1].id].blindboxOverlayTitle, blindboxTitle);
    for (const layer of live.document.items) assert.equal(live.appearances[layer.id].overlayLowPowerMode, 'true');

    const response = await fetch(`${source.server.origin}/api/component-styles/backup`, { method: 'POST',
      headers: { Authorization: `Bearer ${source.server.token}`, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 200);
    const preview = await target.transfer.inspect(Readable.from([Buffer.from(await response.arrayBuffer())]), allow);
    assert.equal((await target.transfer.restore(preview.id, allow)).created, 2);
    const copies = target.server.service.list();
    assert.deepEqual(copies.map(copy => copy.document.items[0].x).sort((a, b) => a - b), [0, 120]);
    for (const copy of copies) {
      const [board, blindbox] = copy.document.items;
      assert.equal(board.type, 'songlist');
      assert.equal(blindbox.type, 'blindbox');
      assert.equal(board.appearance.config.songBoardTitle, length === 80 ? boardTitle : '布局歌单');
      assert.equal(board.appearance.config.songBoardFontSize, length === 80 ? '42' : '34');
      assert.equal(blindbox.appearance.config.blindboxOverlayTitle, length === 80 ? blindboxTitle : '布局盲盒');
      assert.equal(blindbox.appearance.config.compact, length !== 80);
      for (const layer of [board, blindbox]) assert.equal(Object.hasOwn(layer.appearance.config, 'overlayLowPowerMode'), false);
      target.server.service.publish({ id: copy.document.id, expectedRevision: copy.revision });
      const output = await target.server.service.getOutput({ ...target.server.service.getSource(copy.document.id), version: 0 });
      assert.equal(output.document.items.length, 2);
      assert.equal(output.appearances[board.id].songBoardTitle, '接收端歌单');
      assert.equal(output.appearances[blindbox.id].blindboxOverlayTitle, '接收端盲盒');
      for (const layer of output.document.items) assert.equal(output.appearances[layer.id].overlayLowPowerMode, 'false');
    }
    const published = await local.getOutput({ ...local.getSource(local.getCanvas().outputId), version: 0 });
    assert.equal(published.appearances[document.items[0].id].songBoardTitle, boardTitle);
    assert.equal(published.appearances[document.items[1].id].blindboxOverlayTitle, blindboxTitle);
    for (const original of [local.get(document.id).document, published.document]) {
      assert.equal(original.items[0].appearance.config.songBoardTitle, '布局歌单');
      assert.equal(original.items[0].appearance.config.songBoardFontSize, '34');
      assert.equal(original.items[1].appearance.config.blindboxOverlayTitle, '布局盲盒');
      assert.equal(original.items[1].appearance.config.compact, true);
    }
    if (length === 81) {
      const invalid = structuredClone(saved.document);
      invalid.items[0].appearance.config.songBoardTitle = boardTitle;
      const archive = createStoredStyleZip(new Map([['lira-library-backup.json', Buffer.from(JSON.stringify({
        format: 'lira-component-library-backup', version: 1, packages: [], files: [], warnings: [],
        documents: [{ kind: 'saved', document: invalid }],
      }))]]));
      await assert.rejects(target.transfer.inspect(Readable.from([archive]), allow), { code: 'SCENE_INVALID_DOCUMENT' });
    }
  });
});

test('portable backup restores current parameters, media, local HTML and text images into a different data directory', async t => {
  const source = await fixture(t); const destination = await fixture(t, false);
  const archive = await bytes(source.transfer.backup(allow));
  assert.equal(archive.includes(Buffer.from('SYNTHETIC_PRIVATE_TOKEN')), false);
  assert.equal(archive.includes(Buffer.from('capability')), false);
  const before = destination.server.service.create({ title: '当前直播', canvas: { width: 1920, height: 1080 } });
  destination.server.service.publishCanvas({ id: before.document.id, expectedRevision: before.revision, expectedPublishedVersion: 0 });
  const binding = destination.server.service.getCanvas(); const token = destination.server.service.getSource(before.document.id).token;
  const preview = await destination.transfer.inspect(Readable.from([archive]), allow);
  assert.equal(preview.packages, 2); assert.equal(preview.scenes, 2); assert.ok(preview.warnings.length > 0);
  assert.deepEqual(destination.store.list(), []);
  const restored = await destination.transfer.restore(preview.id, allow);
  assert.equal(restored.created, 2);
  assert.deepEqual(destination.server.service.getCanvas(), binding);
  assert.equal(destination.server.service.getSource(before.document.id).token, token);
  const scenes = destination.server.service.list().filter(record => record.document.id !== before.document.id);
  assert.ok(scenes.every(scene => scene.publishedVersion === 0 && scene.document.items.length === 3));
  const resource = destination.store.list().flatMap(pack => pack.styles).find(style => style.type === 'gift-wishes');
  assert.equal(resource.config.limit, 4); assert.equal(resource.config.gap, 20);
  assert.notEqual(resource.id, source.pack.styles[0].id);
  assert.equal(scenes[0].document.items[0].appearance.config.resourceStyle.id, resource.id);
  const { url: browser, styleParameters } = scenes[0].document.items[1].appearance.config;
  assert.notEqual(browser, source.web.styles[0].config.url);
  assert.equal(styleParameters[`web:${browser.split('/')[2]}`].outline.width, 3);
  assert.equal((await fetch(`${destination.server.origin}${browser}`)).status, 200);
  const original = source.document.items.at(-1).appearance.config.nodes;
  for (const scene of scenes) {
    const nodes = scene.document.items[2].appearance.config.nodes;
    assert.equal(nodes[1].text, original[1].text);
    assert.notEqual(nodes[0].src, original[0].src);
  }
  const image = scenes[0].document.items[2].appearance.config.nodes[0].src;
  assert.deepEqual(Buffer.from(await (await fetch(`${destination.server.origin}${image}`)).arrayBuffer()), png);
  const again = await destination.transfer.inspect(Readable.from([archive]), allow);
  assert.equal((await destination.transfer.restore(again.id, allow)).existing, 2);
  assert.equal(destination.server.service.list().length, 3); assert.equal(destination.store.list().length, 2);
  const roundTrip = await bytes(destination.transfer.backup(allow));
  const final = await fixture(t, false);
  const roundPreview = await final.transfer.inspect(Readable.from([roundTrip]), allow);
  assert.equal(roundPreview.packages, 2);
  await final.transfer.restore(roundPreview.id, allow);
  assert.equal(final.store.list().flatMap(pack => pack.styles).find(style => style.type === 'gift-wishes').config.limit, 4);
});

test('deleted backup presets restore beside their retained output without duplicating later restores', async t => {
  const source = await fixture(t); const destination = await fixture(t, false);
  const archive = await bytes(source.transfer.backup(allow));
  const inspected = await destination.transfer.inspect(Readable.from([archive]), allow);
  await destination.transfer.restore(inspected.id, allow);
  const local = destination.server.service;
  const copies = local.list(); const packs = destination.store.list();
  local.publishCanvas({ id: copies[0].document.id, expectedRevision: copies[0].revision, expectedPublishedVersion: 0 });
  for (const record of copies) local.delete({ id: record.document.id, expectedRevision: record.revision });
  assert.equal(local.list().length, 0);
  const binding = local.getCanvas(); const token = local.getSource(binding.outputId).token;
  const original = local.create({ title: '保留本地草稿', canvas: { width: 1280, height: 720 } });
  for (const pack of packs) destination.store.removePack(pack.id);
  const cleanup = await fetch(`${destination.server.origin}/api/component-styles/cleanup`, { method: 'POST',
    headers: { Authorization: `Bearer ${destination.server.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: packs.map(pack => pack.id) }) });
  assert.equal(cleanup.status, 200);
  for (const pack of packs) assert.equal(fs.existsSync(destination.store.directory(pack.id)), false);

  const preview = await destination.transfer.inspect(Readable.from([archive]), allow);
  assert.equal((await destination.transfer.restore(preview.id, allow)).created, 2);
  const restored = local.list().filter(record => record.document.id !== original.document.id);
  assert.equal(restored.length, 2);
  assert.ok(restored.every(record => record.document.id !== binding.outputId && record.document.items.length === 3));
  assert.equal(local.get(original.document.id).document.title, original.document.title);
  assert.equal(local.getSource(binding.outputId).token, token);
  assert.deepEqual(local.getCanvas(), binding);
  assert.deepEqual(destination.store.list(), []);
  for (const record of restored) {
    const url = record.document.items.find(entry => entry.type === 'browser').appearance.config.url;
    assert.equal((await fetch(`${destination.server.origin}${url}`)).status, 200);
  }
  const changed = restored[0];
  local.save({ id: changed.document.id, expectedRevision: changed.revision, document: { ...changed.document, title: '保留副本修改' } });
  const repeat = await destination.transfer.inspect(Readable.from([archive]), allow);
  const result = await destination.transfer.restore(repeat.id, allow);
  assert.equal(result.created, 0); assert.equal(result.existing, 2);
  assert.equal(local.list().length, 3);
  assert.equal(local.get(changed.document.id).document.title, '保留副本修改');
});

test('a single-category suite and a near-limit document retain their identity and content after restore', async t => {
  const source = await fixture(t, false); const target = await fixture(t, false);
  for (const [version, types] of [['1.0.0', ['clock', 'background']], ['2.0.0', ['clock']]]) {
    const manifest = { schemaVersion: 1, id: 'test.shrinking', version, name: '小套装',
      styles: types.map(type => ({ type, name: type, file: 'image.png', width: 320, height: 180 })) };
    const zip = createStoredStyleZip(new Map([['lira-pack.json', Buffer.from(JSON.stringify(manifest))], ['image.png', png]]));
    const inspected = await source.library.inspect(Readable.from([zip]), allow, 'suite');
    await source.library.install(inspected.id, allow, 'suite');
  }
  const { document, revision } = source.server.service.create({ title: 'A', canvas: { width: 800, height: 600 } });
  const clock = { ...item('clock', {}), x: 61, y: 37, appearance: { mode: 'shared' } };
  source.server.runtime.settings.clockLabel = '来源时钟';
  target.server.runtime.settings.clockLabel = '接收时钟';
  const image = storeTextImage(source.dataDir, png, 'image/png');
  document.items.push(item('text-box', { ...createTextBoxDefaults(), nodes: [{ type: 'text', text: '' },
    { type: 'image', name: '插图', src: image.imagePath }] }), clock, { ...item('overtime', {}), appearance: { mode: 'shared' } });
  const node = document.items[0].appearance.config.nodes[0];
  node.text = 'x'.repeat(MAX_SCENE_BYTES - Buffer.byteLength(JSON.stringify(document)) - 1);
  const saved = source.server.service.save({ id: document.id, document, expectedRevision: revision });
  assert.equal(Buffer.byteLength(JSON.stringify(saved.document)), MAX_SCENE_BYTES - 1);
  const backup = await bytes(source.transfer.backup(allow));
  const preview = await target.transfer.inspect(Readable.from([backup]), allow);
  assert.equal(preview.packages, 1);
  assert.equal(preview.scenes, 1);
  assert.equal((await target.transfer.restore(preview.id, allow)).created, 1);
  assert.equal(target.store.list()[0].importTarget, 'suite');
  const [{ document: layout }] = target.server.service.list();
  assert.deepEqual(layout.items.map(item => item.type), ['text-box', 'clock', 'overtime']);
  const [text, restoredClock] = layout.items;
  assert.equal(text.appearance.config.nodes[0].text, node.text);
  const { src } = text.appearance.config.nodes[1];
  assert.notEqual(src, image.imagePath);
  assert.deepEqual(Buffer.from(await (await fetch(`${target.server.origin}${src}`)).arrayBuffer()), png);
  assert.deepEqual([restoredClock.x, restoredClock.y, restoredClock.appearance.mode], [clock.x, clock.y, 'shared']);
  const response = await fetch(`${target.server.origin}/api/clock/config`, { headers: { Authorization: `Bearer ${target.server.token}` } });
  assert.equal(response.status, 200);
  const { data } = await response.json();
  const controller = createSceneItemController({ getSnapshot: () => layout }, restoredClock.id, { getState: () => ({ draft: data }) });
  assert.equal(controller.getState().draft.label, '接收时钟');
  const again = await target.transfer.inspect(Readable.from([backup]), allow);
  assert.equal((await target.transfer.restore(again.id, allow)).existing, 1);

  const oversized = { ...document, items: [document.items[0], { ...clock, appearance: { mode: 'independent',
    config: getClockConfig(source.server.runtime.settings) } }] };
  const invalid = createStoredStyleZip(new Map([['lira-library-backup.json', Buffer.from(JSON.stringify({
    format: 'lira-component-library-backup', version: 1, packages: [], files: [], warnings: [],
    documents: [{ kind: 'saved', document: oversized }],
  }))]]));
  await assert.rejects(target.transfer.inspect(Readable.from([invalid]), allow), { code: 'SCENE_INVALID_DOCUMENT' });
});

test('saved and published gift motion layers remain portable alongside an incoming backup', async t => {
  const source = await fixture(t, false);
  const other = await fixture(t, false);
  other.server.service.create({ title: '已有有效备份', canvas: { width: 640, height: 480 } });
  const incoming = await bytes(other.transfer.backup(allow));
  const local = source.server.service;
  const created = local.create({ title: '内置动效', canvas: { width: 1280, height: 720 } });
  const configs = [{}, { style: 'follow' }, { style: 'gift-drop' }, { style: 'gift-swing' }];
  const saved = local.save({ id: created.document.id, expectedRevision: created.revision,
    document: { ...created.document, items: configs.map(config => item('gift-frame', config)) } });
  local.publish({ id: saved.document.id, expectedRevision: saved.revision });
  const inspection = await source.transfer.inspect(Readable.from([incoming]), allow);
  assert.equal((await source.transfer.restore(inspection.id, allow)).created, 1);
  const exported = await bytes(source.transfer.backup(allow));
  const preview = await other.transfer.inspect(Readable.from([exported]), allow);
  assert.equal((await other.transfer.restore(preview.id, allow)).created, 3);
  const copies = other.server.service.list().filter(record => record.document.items.length);
  assert.equal(copies.length, 2);
  for (const { document } of copies) assert.deepEqual(document.items.map(i => i.appearance.config), configs);
  assert.equal(local.get(saved.document.id).publishedVersion, 1);
});

test('backup enforces the restore document limit before streaming and still accepts a valid incoming backup', async t => {
  const { server, transfer } = await fixture(t, false);
  const create = () => server.service.create({ title: '边界布局', canvas: { width: 640, height: 480 } });
  const first = create();
  const incoming = await bytes(transfer.backup(allow));
  for (let i = 1; i < 1000; i++) create();
  const atLimit = await bytes(transfer.backup(allow));
  const destination = await fixture(t, false);
  const preview = await destination.transfer.inspect(Readable.from([atLimit]), allow);
  assert.equal(preview.scenes, 1000);
  assert.equal((await destination.transfer.restore(preview.id, allow)).created, 1000);
  server.service.publish({ id: first.document.id, expectedRevision: first.revision });
  const response = await fetch(`${server.origin}/api/component-styles/backup`, { method: 'POST',
    headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /1000/);
  const valid = await transfer.inspect(Readable.from([incoming]), allow);
  assert.equal((await transfer.restore(valid.id, allow)).created, 1);
  assert.equal(server.service.get(first.document.id).publishedVersion, 1);
});

test('switched web styles survive backup after the previous package is reclaimed', async t => {
  const source = await fixture(t, false);
  const web = createComponentWebLibrary(source.dataDir);
  const add = name => web.add([{ path: `${name}.html`, stream: Readable.from([`<p>${name}</p>`]) }],
    { type: 'background', name, entry: `${name}.html` }, allow);
  const a = await add('A'); const b = await add('B');
  const created = source.server.service.create({ title: '更换网页样式', canvas: { width: 1280, height: 720 } });
  const browser = item('browser', { ...a.styles[0].config, styleParameters: { [`web:${a.id}`]: { outline: { width: 3 } } } });
  const document = { ...created.document, items: [browser] };
  const saved = source.server.service.save({ id: document.id, document, expectedRevision: created.revision });
  browser.appearance.config = { ...b.styles[0].config,
    styleParameters: { ...browser.appearance.config.styleParameters, [`web:${b.id}`]: { outline: { width: 5 } } } };
  const switched = source.server.service.save({ id: document.id, document, expectedRevision: saved.revision });
  source.server.service.publishCanvas({ id: document.id, expectedRevision: switched.revision, expectedPublishedVersion: 0 });
  const both = await bytes(source.transfer.backup(allow));
  source.store.removePack(a.id);
  const cleanup = await fetch(`${source.server.origin}/api/component-styles/cleanup`, { method: 'POST',
    headers: { Authorization: `Bearer ${source.server.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [a.id] }) });
  assert.equal(cleanup.status, 200);
  assert.equal(fs.existsSync(source.store.directory(a.id)), false);

  const onlyB = await bytes(source.transfer.backup(allow));
  for (const [archive, count] of [[both, 2], [onlyB, 1]]) {
    const destination = await fixture(t, false);
    const inspected = await destination.transfer.inspect(Readable.from([archive]), allow);
    assert.equal(inspected.packages, count);
    assert.equal((await destination.transfer.restore(inspected.id, allow)).created, 2);
    const packs = destination.store.list();
    const restoredB = packs.find(pack => pack.styles[0].config.url.endsWith('/B.html'));
    const historyId = count === 2 ? packs.find(pack => pack.id !== restoredB.id).id : a.id;
    assert.notEqual(restoredB.id, b.id);
    for (const { document: copy } of destination.server.service.list()) {
      const config = copy.items[0].appearance.config;
      assert.equal(config.url, restoredB.styles[0].config.url);
      assert.equal(config.styleParameters[`web:${historyId}`].outline.width, 3);
      assert.equal(config.styleParameters[`web:${restoredB.id}`].outline.width, 5);
    }
  }
});

test('literal upload and style paths require no files, while actual attachment fields do', async t => {
  const source = await fixture(t, false);
  const existing = storeTextImage(source.dataDir, png, 'image/png').imagePath;
  const missing = `/scene-text-images/${randomUUID()}.png`;
  const hidden = await createComponentWebLibrary(source.dataDir).add([
    { path: 'ink.css', stream: Readable.from(['body { color: navy }']) },
  ], { type: 'text-box', entry: 'ink.css' }, allow);
  source.store.removePack(hidden.id);
  const { cssStyle } = hidden.styles[0].config;
  const created = source.server.service.create({ title: '素材路径备忘', canvas: { width: 1280, height: 720 } });
  const config = { ...createTextBoxDefaults(), nodes: [missing, existing, cssStyle.src].map(text => ({ type: 'text', text })) };
  const document = { ...created.document, items: [item('text-box', config)] };
  let saved = source.server.service.save({ id: document.id, document, expectedRevision: created.revision });
  const preview = await source.transfer.inspect(Readable.from([await bytes(source.transfer.backup(allow))]), allow);
  assert.equal(preview.bytes, 0);
  await source.transfer.restore(preview.id, allow);
  const copy = source.server.service.list().find(scene => scene.document.id !== document.id);
  assert.deepEqual(copy.document.items[0].appearance.config.nodes, config.nodes);
  config.cssStyle = cssStyle;
  saved = source.server.service.save({ id: document.id, document, expectedRevision: saved.revision });
  const destination = await fixture(t, false);
  const styled = await destination.transfer.inspect(Readable.from([await bytes(source.transfer.backup(allow))]), allow);
  assert.equal(styled.packages, 1);
  await destination.transfer.restore(styled.id, allow);
  const restored = destination.server.service.list().map(scene => scene.document.items[0].appearance.config).find(config => config.cssStyle);
  assert.equal(restored.nodes[2].text, cssStyle.src);
  assert.notEqual(restored.cssStyle.id, cssStyle.id);
  assert.equal((await fetch(`${destination.server.origin}${restored.cssStyle.src}`)).status, 200);
  config.nodes = [{ type: 'image', name: '配图', src: missing }];
  source.server.service.save({ id: document.id, document, expectedRevision: saved.revision });
  await assert.rejects(bytes(source.transfer.backup(allow)));
});

test('an image-only backup retains its files after scene edits until the stream is cancelled', async t => {
  const source = await fixture(t, false);
  const text = storeTextImage(source.dataDir, png, 'image/png');
  const image = path.join(source.dataDir, text.imagePath);
  const now = Date.now(); const old = new Date(now - 60 * 86400000);
  fs.utimesSync(image, old, old);
  const created = source.server.service.create({ title: '图片备份', canvas: { width: 1920, height: 1080 } });
  const document = { ...created.document, items: [item('text-box', {
    ...createTextBoxDefaults(), nodes: [{ type: 'image', name: '配图', src: text.imagePath }],
  })] };
  const saved = source.server.service.save({ id: document.id, document, expectedRevision: created.revision });
  const stream = source.transfer.backup(allow); t.after(() => stream.return());
  assert.equal((await stream.next()).done, false);
  source.server.service.save({ id: document.id, document: { ...document, items: [] }, expectedRevision: saved.revision });
  const context = { system: { dataDir: source.dataDir }, scenes: source.server.service,
    componentPreviews: { visitAssetReferences() {} }, settings: { get: () => ({}) } };
  pruneUploadedMedia(context, now);
  assert.equal(fs.existsSync(image), true);
  await stream.return();
  pruneUploadedMedia(context, now + 31 * 86400000);
  assert.equal(fs.existsSync(image), false);
});

test('backup stays within the current account and restoration rechecks owner and staged file integrity', async t => {
  const source = await fixture(t); const destination = await fixture(t, false);
  const archive = await bytes(source.transfer.backup(allow));
  source.server.owner.scope = 'different-account'; source.server.owner.epoch++;
  const otherArchive = await bytes(source.transfer.backup(allow));
  const other = await destination.transfer.inspect(Readable.from([otherArchive]), allow);
  assert.equal(other.scenes, 0); destination.store.removePending(other.id);
  const inspected = await destination.transfer.inspect(Readable.from([archive]), allow);
  destination.server.owner.epoch++;
  await assert.rejects(destination.transfer.restore(inspected.id, allow), { statusCode: 409 });
  assert.deepEqual(destination.store.list(), []);
  const current = await destination.transfer.inspect(Readable.from([archive]), allow);
  const directory = destination.store.directory(current.id, true);
  const receipt = JSON.parse(fs.readFileSync(path.join(directory, 'restore.json')));
  const target = path.join(directory, receipt.manifest.files[0].name);
  const damaged = fs.readFileSync(target); damaged[damaged.length - 1] ^= 1; fs.writeFileSync(target, damaged);
  await assert.rejects(destination.transfer.restore(current.id, allow));
  assert.deepEqual(destination.store.list(), []); assert.deepEqual(destination.server.service.list(), []);
});

test('failed scene restore is retryable and never publishes or duplicates partially restored data', async t => {
  const source = await fixture(t); const destination = await fixture(t, false);
  const archive = await bytes(source.transfer.backup(allow));
  const inspected = await destination.transfer.inspect(Readable.from([archive]), allow);
  const mocked = t.mock.method(destination.server.service, 'restoreBackup', () => { throw new Error('synthetic database failure'); });
  await assert.rejects(destination.transfer.restore(inspected.id, allow), /synthetic database failure/);
  assert.deepEqual(destination.store.list(), []); assert.deepEqual(destination.server.service.list(), []);
  mocked.mock.restore();
  assert.equal((await destination.transfer.restore(inspected.id, allow)).created, 2);
  assert.equal(destination.store.list().length, 2); assert.equal(destination.server.service.list().length, 2);
});

test('restoration tolerates temporary Windows locks before committing the package batch', async t => {
  const source = await fixture(t); const destination = await fixture(t, false);
  const inspected = await destination.transfer.inspect(Readable.from([await bytes(source.transfer.backup(allow))]), allow);
  const rename = fs.renameSync; const attempts = new Map();
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from.includes('.pending-')) {
      const count = attempts.get(from) || 0; attempts.set(from, count + 1);
      if (!count) throw Object.assign(new Error('temporary lock'), { code: 'EPERM' });
    }
    return rename(from, to);
  });
  assert.equal((await destination.transfer.restore(inspected.id, allow)).created, 2);
  assert.deepEqual([...attempts.values()], [2, 2]);
});

test('malformed archives and permission loss leave no staged backup or installed files', async t => {
  const source = await fixture(t); const destination = await fixture(t, false);
  const bad = createStoredStyleZip(new Map([['../escape.png', png]]));
  await assert.rejects(destination.transfer.inspect(Readable.from([bad]), allow));
  const archive = await bytes(source.transfer.backup(allow));
  await assert.rejects(destination.transfer.inspect(Readable.from([archive]), () => { throw new Error('revoked'); }), /revoked/);
  assert.equal(fs.readdirSync(destination.store.root).length, 0);
  assert.deepEqual(destination.store.list(), []);
});

test('backup HTTP entry streams an authenticated ZIP and rejects anonymous or obsolete canvas access', async t => {
  const f = await fixture(t);
  for (const action of ['inventory', 'cleanup', 'backup', 'inspect-backup', 'restore-backup']) {
    const response = await fetch(`${f.server.origin}/api/component-styles/${action}`, { method: 'POST', body: '{}' });
    assert.equal(response.status, 401, action);
    const canvas = await fetch(`${f.server.origin}/api/component-preview/styles/${action}?id=${randomUUID()}&attachmentId=${randomUUID()}`,
      { method: 'POST', headers: { Authorization: `Bearer ${'a'.repeat(64)}` }, body: '{}' });
    assert.ok([403, 410].includes(canvas.status), action);
  }
  const response = await fetch(`${f.server.origin}/api/component-styles/backup`, { method: 'POST',
    headers: { Authorization: `Bearer ${f.server.token}`, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 200); assert.equal(response.headers.get('Content-Type'), 'application/zip');
  assert.ok((await response.arrayBuffer()).byteLength > png.length);
});
