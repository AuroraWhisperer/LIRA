'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { PassThrough } = require('node:stream');
const { startComponentPreviewServer } = require('../helpers/component-preview-server');
const { createScratchDirectory } = require('../helpers/scratch-directory');
const { DEFAULT_SETTINGS } = require('../../src/storage/settings-defaults');
const { createComponentPreviewSessions } = require('../../src/server/component-preview-sessions');

const state = { draft: { document: {} }, saved: { document: {} }, generation: 0, loaded: true };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');

async function fixture(t, inflightTracker) {
  const dataDir = createScratchDirectory('opening-canvas-', t);
  const values = { ...DEFAULT_SETTINGS, openingTitle: '经典文案', openingQuality: 'high' };
  const server = await startComponentPreviewServer({ dataDir, inflightTracker, getState: () => ({ settings: values }), settings: {
    defaults: DEFAULT_SETTINGS, get: () => values,
    set: (key, value) => { values[key] = value; }, setMany: patch => Object.assign(values, patch),
  } });
  t.after(server.close);
  const { data: session } = await server.post({ action: 'open', component: 'canvas', state });
  const attachmentId = randomUUID();
  await server.post({ action: 'attach', id: session.id, attachmentId, previousAttachmentId: null }, session.token);
  const query = new URLSearchParams({ id: session.id, attachmentId });
  async function request(kind, { patch, style = 'pixel-cassette', slot, file, method = patch || file ? 'POST' : 'GET', token = session.token, origin } = {}) {
    let body;
    const headers = { Authorization: `Bearer ${token}`, ...(origin ? { Origin: origin } : {}) };
    if (file) { body = new FormData(); body.append('file', new Blob([file.bytes]), file.name); }
    else if (patch) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(patch); }
    const params = new URLSearchParams(query);
    params.set('style', style);
    if (slot !== undefined) params.set('slot', slot);
    const response = await fetch(`${server.origin}/api/component-preview/opening/${kind}?${params}`, { method, headers, body });
    return { status: response.status, ...await response.json() };
  }
  return { ...server, dataDir, values, session, query, request };
}

test('clearing a slot in the canvas supersedes a desktop upload still reading its body', async t => {
  let onRequest;
  const f = await fixture(t, { run(work) {
    const result = work();
    onRequest?.();
    onRequest = null;
    return result;
  } });
  const music = { name: 'original.mp3', bytes: Buffer.from('fixture audio') };
  await f.request('music', { file: music, style: 'classic' });

  const entered = Promise.withResolvers();
  onRequest = entered.resolve;
  const body = new PassThrough();
  const uploading = fetch(`${f.origin}/api/opening/music`, {
    method: 'POST', body, duplex: 'half',
    headers: { Authorization: `Bearer ${f.token}`, 'Content-Type': 'multipart/form-data; boundary=test' },
  });
  body.write('--test\r\nContent-Disposition: form-data; name="file"; filename="late.mp3"\r\n\r\nfixture audio');
  try {
    await entered.promise;
    assert.equal((await f.request('music', { method: 'DELETE', style: 'classic' })).data.styles.classic.audioUrl, '');
    assert.equal((await f.request('music', { file: music })).status, 200);
  } finally {
    body.end('\r\n--test--\r\n');
  }
  const response = await uploading;
  const { styles } = (await f.request('config')).data;
  assert.equal(styles.classic.audioUrl, '');
  assert.equal(styles['pixel-cassette'].audioName, 'original.mp3');
  assert.equal(response.status, 409);
  assert.equal(fs.readdirSync(path.join(f.dataDir, 'opening-music')).length, 2);
});

for (const entry of ['canvas', 'desktop', 'shared appearance']) {
  test(`${entry} pet selection supersedes a desktop upload still reading its body`, async t => {
    let onRequest;
    const f = await fixture(t, { run(work) {
      const result = work();
      onRequest?.();
      onRequest = null;
      return result;
    } });
    const style = 'bunny-loading';
    const entered = Promise.withResolvers();
    onRequest = entered.resolve;
    const body = new PassThrough();
    const uploading = fetch(`${f.origin}/api/opening/character?style=${style}&slot=pet`, {
      method: 'POST', body, duplex: 'half',
      headers: { Authorization: `Bearer ${f.token}`, 'Content-Type': 'multipart/form-data; boundary=test' },
    });
    body.write('--test\r\nContent-Disposition: form-data; name="file"; filename="late.png"\r\nContent-Type: image/png\r\n\r\n');
    body.write(png);
    try {
      await entered.promise;
      let selected;
      if (entry === 'canvas') selected = await f.request('config', { style, patch: { bunnyPet: 'cat' } });
      else {
        const desktop = entry === 'desktop';
        selected = await fetch(`${f.origin}${desktop ? '/api/settings' : `/api/component-preview/appearance?${f.query}`}`, {
          method: 'POST', headers: { Authorization: `Bearer ${desktop ? f.token : f.session.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(desktop ? { openingBunnyPet: 'cat' }
            : { action: 'patch', type: 'opening', config: { style }, patch: { bunnyPet: 'cat' } }),
        });
        await selected.arrayBuffer();
      }
      assert.equal(selected.status, 200);
    } finally {
      body.end('\r\n--test--\r\n');
    }
    const response = await uploading;
    await response.arrayBuffer();
    const current = await fetch(`${f.origin}/api/opening/config`, { headers: { Authorization: `Bearer ${f.token}` } }).then(r => r.json());
    assert.equal(current.data.styles[style].bunnyPet, 'cat');
    assert.equal(current.data.styles[style].bunnyPetUrl, '');
    assert.equal(response.status, 409);
    assert.equal(fs.existsSync(path.join(f.dataDir, 'opening-character')), false);
    const next = await f.request('character', { style, slot: 'pet', file: { name: 'next.png', bytes: png } });
    assert.equal(next.status, 200);
    assert.equal(next.data.styles[style].bunnyPet, 'custom');
  });
}

test('canvas edits only the chosen opening profile and shares uploaded media with the desktop', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('config')).status, 200);
  const saved = await f.request('config', { patch: { quality: 'low', showNotes: false, volume: 0.21 } });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.styles['pixel-cassette'].quality, 'low');
  assert.equal(saved.data.styles['pixel-cassette'].volume, 0.21);
  assert.equal(saved.data.styles.classic.quality, 'high');
  assert.equal(f.values.openingStyle, DEFAULT_SETTINGS.openingStyle);
  assert.equal(f.values.openingEnabled, DEFAULT_SETTINGS.openingEnabled);
  const avatar = await f.request('character', { file: { name: 'avatar.png', bytes: png } });
  assert.equal(avatar.status, 200);
  assert.equal(avatar.data.pixelCharacterName, 'avatar.png');
  assert.equal(avatar.data.characterUrl, '');
  assert.equal((await fetch(`${f.origin}${avatar.data.pixelCharacterUrl}`)).status, 200);
  const desktop = await fetch(`${f.origin}/api/opening/config`, { headers: { Authorization: `Bearer ${f.token}` } }).then(r => r.json());
  assert.equal(desktop.data.pixelCharacterUrl, avatar.data.pixelCharacterUrl);
  assert.equal((await f.request('music', { file: { name: 'opening.mp3', bytes: Buffer.from('synthetic music') } })).status, 200);
  assert.equal((await f.request('music', { method: 'DELETE' })).data.styles['pixel-cassette'].audioUrl, '');
  assert.equal((await f.request('character', { method: 'DELETE' })).data.pixelCharacterUrl, '');
});

test('classic full character and pixel head portrait both start empty and never borrow each other\'s image', async t => {
  const f = await fixture(t);
  const initial = (await f.request('config')).data;
  assert.equal(initial.styles.classic.characterUrl, '');
  assert.equal(initial.styles['pixel-cassette'].pixelCharacterUrl, '');
  const classic = (await f.request('character', { style: 'classic', file: { name: 'full-character.png', bytes: png } })).data;
  assert.ok(classic.styles.classic.characterUrl);
  assert.equal(classic.styles['pixel-cassette'].pixelCharacterUrl, '');
  const portrait = (await f.request('character', { file: { name: 'head-portrait.png', bytes: png } })).data;
  assert.notEqual(portrait.styles.classic.characterUrl, portrait.styles['pixel-cassette'].pixelCharacterUrl);
  const cleared = (await f.request('character', { style: 'classic', method: 'DELETE' })).data;
  assert.equal(cleared.styles.classic.characterUrl, '');
  assert.equal(cleared.styles['pixel-cassette'].pixelCharacterName, 'head-portrait.png');
});

test('canvas opening rejects unrelated fields, bad uploads and unauthorized callers', async t => {
  const f = await fixture(t);
  for (const patch of [{ openingEnabled: 'true' }, { title: '卡带不支持文案' }, { quality: 'bad' }, { volume: 2 }, { constructor: 'x' }]) {
    assert.equal((await f.request('config', { patch })).status, 400);
  }
  assert.equal((await f.request('config', { patch: { title: '新标题' }, style: 'classic' })).status, 200);
  assert.equal(f.values.openingTitle, '新标题');
  assert.equal((await f.request('config', { patch: { quality: 'low' }, style: 'moonlit-fan' })).status, 400);
  assert.equal((await f.request('config', { style: 'bunny-loading', patch: { bunnyPetUrl: '/opening-character/other.png' } })).status, 400);
  assert.equal((await f.request('character', { file: { name: 'fake.png', bytes: Buffer.from('invalid') } })).status, 400);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'opening-character')), false);
  assert.equal((await f.request('config', { token: 'bad' })).status, 403);
  assert.equal((await f.request('config', { token: f.token })).status, 403);
  assert.equal((await f.request('config', { origin: 'https://example.com' })).status, 403);
  const { data: other } = await f.post({ action: 'open', component: 'clock', state: { ...state, draft: {}, saved: {} } });
  assert.equal((await f.request('config', { token: other.token })).status, 403);
  await f.post({ action: 'attach', id: f.session.id, attachmentId: randomUUID(), previousAttachmentId: f.query.get('attachmentId') }, f.session.token);
  assert.equal((await f.request('config')).status, 409);
});

test('canvas opening keeps unsupported methods and media styles outside the write path', async t => {
  const f = await fixture(t);
  for (const [kind, method] of [['config', 'DELETE'], ['music', 'GET'], ['character', 'PUT']]) {
    assert.equal((await f.request(kind, { method })).status, 405);
  }
  assert.equal((await f.request('unknown')).status, 404);
  for (const kind of ['music', 'character']) {
    assert.equal((await f.request(kind, { method: 'DELETE', style: 'unknown' })).status, 400);
  }
  assert.equal(f.values.openingAudioFile, '');
  assert.equal(f.values.openingCharacterFile, '');
});

test('desktop and canvas share independent bunny slots and serve only their current files', async t => {
  const f = await fixture(t);
  const style = 'bunny-loading';
  const body = new FormData();
  const webm = fs.readFileSync(path.resolve(__dirname, '../fixtures/gift-effect-alpha.webm'));
  body.append('file', new Blob([webm]), '名牌.WebM');
  const result = await fetch(`${f.origin}/api/opening/character?style=${style}&slot=logo`, { method: 'POST',
    headers: { Authorization: `Bearer ${f.token}` }, body });
  assert.equal(result.status, 200);
  const logo = (await result.json()).data.styles[style];
  assert.equal(logo.bunnyLogo, 'custom');
  assert.equal(logo.bunnyLogoName, '名牌.WebM');
  const direct = await fetch(`${f.origin}/api/settings`, { method: 'POST',
    headers: { Authorization: `Bearer ${f.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ openingBunnyLogoFile: 'other.webm' }) });
  assert.equal(direct.status, 400);
  const range = await fetch(f.origin + logo.bunnyLogoUrl, { headers: { Range: 'bytes=2-6' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('Content-Type'), 'video/webm');
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), webm.subarray(2, 7));

  const saved = await f.request('character', { style, slot: 'pet', file: { name: '进度头.APNG', bytes: png } });
  assert.equal(saved.status, 200, saved.error);
  assert.equal(saved.data.style, 'classic');
  const bunny = saved.data.styles[style];
  assert.equal(bunny.bunnyLogoUrl, logo.bunnyLogoUrl);
  assert.equal(bunny.bunnyPet, 'custom');
  assert.match(bunny.bunnyPetUrl, /^\/opening-character\/[^/]+\.png$/);
  assert.equal((await fetch(f.origin + bunny.bunnyPetUrl, { method: 'HEAD' })).headers.get('Content-Type'), 'image/png');
  await f.request('config', { style, patch: { bunnyPet: 'cat' } });
  f.values.openingStyle = style;
  const current = (await f.request('config')).data;
  assert.equal(current.bunnyPet, 'cat');
  assert.equal(current.bunnyPetUrl, bunny.bunnyPetUrl);
  assert.equal(current.audio, 'none');
  const cleared = (await f.request('character', { style, slot: 'logo', method: 'DELETE' })).data;
  assert.equal(cleared.bunnyLogoUrl, '');
  assert.equal(cleared.bunnyLogo, 'none');
  assert.equal((await fetch(f.origin + logo.bunnyLogoUrl)).status, 404);
  assert.equal((await fetch(f.origin + cleared.bunnyPetUrl)).status, 200);
});

test('bunny uploads match container and extension, enforce image size, and keep legacy character slots image-only', async t => {
  const f = await fixture(t);
  const style = 'bunny-loading';
  // Minimal file-type boxes for the shared ISO container, with AVIF in the compatible brands.
  const avif = Buffer.from('00000018667479706d696631000000006d69616661766966', 'hex');
  const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex');
  for (const [slot, name, bytes, mime] of [['pet', '宠物.M4V', mp4, 'video/mp4'], ['logo', '名牌.AVIF', avif, 'image/avif']]) {
    const result = await f.request('character', { style, slot, file: { name, bytes } });
    assert.equal(result.status, 200, result.error);
    const url = result.data.styles[style][slot === 'pet' ? 'bunnyPetUrl' : 'bunnyLogoUrl'];
    assert.equal((await fetch(f.origin + url, { method: 'HEAD' })).headers.get('Content-Type'), mime);
  }
  const before = fs.readdirSync(path.join(f.dataDir, 'opening-character'));
  for (const [profile, slot, name, bytes] of [[style, 'logo', '名牌.mp4', avif], [style, 'pet', '进度头.avif', mp4],
    ['classic', undefined, '名牌.mp4', mp4], [style, undefined, '头像.png', png], ['classic', 'pet', '头像.png', png]]) {
    assert.equal((await f.request('character', { style: profile, slot, file: { name, bytes } })).status, 400);
  }
  const oversized = new FormData();
  oversized.append('file', new Blob([Buffer.alloc(16 * 1024 * 1024 + 1)]), '大图.png');
  const rejected = await fetch(`${f.origin}/api/opening/character?style=${style}&slot=pet`, {
    method: 'POST', headers: { Authorization: `Bearer ${f.token}` }, body: oversized,
  });
  assert.equal(rejected.status, 413);
  assert.deepEqual(fs.readdirSync(path.join(f.dataDir, 'opening-character')), before);
});

for (const [kind, name, bytes, target] of [['character', 'avatar.png', png, 'style=pixel-cassette'],
  ['music', 'opening.mp3', Buffer.from('music'), 'style=pixel-cassette'], ['character', 'pet.apng', png, 'style=bunny-loading&slot=pet']]) {
  test(`revoking a canvas during ${name} upload prevents storage and settings changes`, async t => {
    const { handleCanvasOpening } = require('../../src/server/routes/opening-preview-routes');
    const dataDir = createScratchDirectory('opening-revoked-upload-', t);
    const sessions = createComponentPreviewSessions();
    const opened = sessions.open({ component: 'canvas', state });
    const attachmentId = randomUUID();
    sessions.browser({ action: 'attach', id: opened.id, attachmentId, previousAttachmentId: null }, opened.token);
    const req = new PassThrough(); req.method = 'POST';
    req.headers = { authorization: `Bearer ${opened.token}`, 'content-type': 'multipart/form-data; boundary=test' };
    const res = { setHeader() {}, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
    const pending = handleCanvasOpening({ componentPreviews: sessions, system: { dataDir }, settings: {
      setMany() { assert.fail('A revoked upload cannot change settings'); },
    } }, req, res, new URL(`http://localhost/api/component-preview/opening/${kind}?id=${opened.id}&attachmentId=${attachmentId}&${target}`));
    req.write(`--test\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    sessions.revoke(opened.id);
    req.end(Buffer.concat([bytes, Buffer.from('\r\n--test--\r\n')]));
    await pending;
    assert.equal(res.status, 410);
    assert.equal(fs.existsSync(path.join(dataDir, `opening-${kind}`)), false);
  });
}
