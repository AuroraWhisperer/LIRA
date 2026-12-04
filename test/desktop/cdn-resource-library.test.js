'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { createResourceLibrary } = require('../../src/resources/resource-library');
const { createResourcePackages, packagePath } = require('../../src/resources/resource-packages');
const { createStoredStyleZip } = require('../../scripts/component-style-zip');

test('a resource restart reclaims abandoned download files offline while retaining old versioned assets', async t => {
  const f = await fixture(t, { 'fonts/one.woff2': Buffer.from('current font') });
  const first = f.create(); await first.initialize(); await first.close();
  const directory = path.join(f.dataDir, 'cache/resources');
  const expired = `${'1'.repeat(64)}.woff2.00000000-0000-4000-8000-000000000001.tmp`;
  const zip = `${'2'.repeat(64)}.zip`;
  const recent = `${'3'.repeat(64)}.zip`;
  const previous = `${'4'.repeat(64)}.woff2`;
  for (const name of [expired, zip, recent, previous, 'unrelated.tmp']) await fs.writeFile(path.join(directory, name), 'fixture');
  const old = new Date(Date.now() - 2 * 86400000);
  for (const name of [expired, zip, previous, 'unrelated.tmp']) await fs.utimes(path.join(directory, name), old, old);
  const candidate = path.join(directory, `${'5'.repeat(64)}.woff2.pending`);
  await fs.writeFile(candidate, 'abandoned private bytes');
  await fs.utimes(candidate, old, old);
  f.offline(); const before = f.requests.length;
  const reopened = f.create();
  assert.equal((await reopened.initialize()).status, 'ready');
  await assert.rejects(fs.access(candidate), { code: 'ENOENT' });
  for (const name of [expired, zip]) await assert.rejects(fs.access(path.join(directory, name)), { code: 'ENOENT' });
  for (const name of [recent, previous, 'unrelated.tmp']) await fs.access(path.join(directory, name));
  assert.equal((await fs.readFile(reopened.resolveAsset('fonts/one.woff2'))).toString(), 'current font');
  assert.equal(f.requests.length - before, 1, 'Only the manifest check is attempted offline.');
});

const origin = 'https://assets.lirahub.cn';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const file = (name, bytes) => ({ path: name, size: bytes.length, sha256: digest(bytes), label: name });

function packageFixture(files, readBytes, { corruptMember, extraEntry } = {}) {
  const packages = [];
  const responses = new Map();
  for (const resource of createResourcePackages(files)) {
    const members = new Map(resource.files.map(file => [file.path,
      file.path === corruptMember ? Buffer.alloc(file.size, 0xff) : readBytes(file)]));
    if (resource.archive && extraEntry) members.set(extraEntry, Buffer.from('unexpected'));
    const bytes = resource.archive ? createStoredStyleZip(members) : members.values().next().value;
    const sha256 = digest(bytes);
    packages.push({ id: resource.id, size: bytes.length, sha256, files: resource.files.map(file => file.path) });
    const source = packagePath({ ...resource, sha256 }).split('/').map(encodeURIComponent).join('/');
    responses.set(`${origin}/client/resources/${source}`, bytes);
  }
  return { manifest: { version: 2, files, packages }, responses };
}

async function fixture(t, contents) {
  const scratch = path.resolve(__dirname, '../../tmp/cdn-resource-tests');
  await fs.mkdir(scratch, { recursive: true });
  const dataDir = await fs.mkdtemp(path.join(scratch, 'cache-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  let files = Object.entries(contents).map(([name, bytes]) => file(name, bytes));
  const objects = new Map(Object.entries(contents).map(([name, bytes]) => [file(name, bytes).sha256, bytes]));
  const requests = [];
  const diagnostics = [];
  let offline = false;
  let corrupt = false;
  let gate = null;
  let active = 0;
  let peak = 0;
  let packaged = null;
  const fetch = async (url, options) => {
    requests.push({ url, options, startedAt: Date.now() });
    if (offline) throw new Error('offline');
    if (url === `${origin}/client/resources/manifest.json`) return Response.json(packaged?.manifest || { version: 1, files });
    active++;
    peak = Math.max(peak, active);
    try {
      if (gate && url.includes(gate.match)) await gate.promise;
      else await new Promise(resolve => setImmediate(resolve));
      const hash = new URL(url).pathname.split('/').at(-1).split('.')[0];
      const bytes = packaged?.responses.get(url) || objects.get(hash);
      return new Response(corrupt ? Buffer.alloc(bytes.length, 0xff) : bytes);
    } finally { active--; }
  };
  const options = { dataDir, publicDir: path.join(dataDir, 'public'), files, fetch,
    logger: { warn: (_message, diagnostic) => diagnostics.push(diagnostic) } };
  const create = (overrides = {}) => {
    const library = createResourceLibrary({ ...options, ...overrides });
    t.after(() => library.close());
    return library;
  };
  return { dataDir, requests, diagnostics, create, fetch, get peak() { return peak; },
    offline(value = true) { offline = value; }, corrupt(value = true) { corrupt = value; },
    block(match = '') { gate = { ...Promise.withResolvers(), match }; return gate; },
    update(name, bytes) {
      files = files.map(entry => entry.path === name ? file(name, bytes) : entry);
      objects.set(digest(bytes), bytes);
    },
    manifest(value) { files = value; },
    add(name, bytes) { files = [...files, file(name, bytes)]; objects.set(digest(bytes), bytes); },
    publishPackages(options) { packaged = packageFixture(files, file => objects.get(file.sha256), options); },
  };
}

test('first run downloads two files concurrently; a warm run checks once and downloads nothing', async t => {
  const contents = { 'fonts/one.woff2': Buffer.from('font one'), 'img/map.png': Buffer.from('map image') };
  const f = await fixture(t, contents);
  const library = f.create();
  const states = [];
  library.onStateChanged(state => states.push(state));
  const first = library.initialize();
  assert.equal(library.initialize(), first);
  const ready = await first;
  assert.equal(ready.status, 'ready');
  assert.equal(ready.completed, 2);
  assert.equal(ready.failed, 0);
  assert.equal(ready.downloadedBytes, ready.totalBytes);
  assert.equal(f.peak, 2);
  assert.ok(states.some(state => state.status === 'downloading' && state.downloadedBytes > 0));
  for (const [name, bytes] of Object.entries(contents))
    assert.deepEqual(await fs.readFile(library.resolveAsset(name)), bytes);
  await library.initialize();
  assert.equal(f.requests.length, 3, 'Repeated authorization events do not recheck during the same run.');
  const restored = f.create();
  const unchanged = await restored.initialize();
  assert.equal(unchanged.status, 'ready');
  assert.equal(unchanged.total, 0);
  assert.equal(f.requests.length, 4, 'A new run checks the manifest exactly once.');
  assert.equal(f.requests.every(request => request.options.credentials === 'omit'), true);
  assert.equal(f.requests.every(request => request.options.redirect === 'error'), true);
});

test('a slow CDN font with forward progress finishes in one download and remains available offline', async t => {
  const bytes = Buffer.from('complete font');
  const f = await fixture(t, { 'fonts/one.woff2': bytes });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  let downloads = 0;
  const library = f.create({ fetch: async (url, options) => {
    if (url.endsWith('/manifest.json')) return f.fetch(url, options);
    downloads++;
    return { ok: true, headers: new Headers(), body: (async function* () {
      t.mock.timers.tick(200_000); yield bytes.subarray(0, 4);
      t.mock.timers.tick(200_000); yield bytes.subarray(4);
    })() };
  } });
  assert.equal((await library.initialize()).status, 'ready');
  assert.equal(downloads, 1);
  f.offline();
  const reopened = f.create();
  await reopened.initialize();
  assert.deepEqual(await fs.readFile(reopened.resolveAsset('fonts/one.woff2')), bytes);
});

test('an empty CDN chunk cannot postpone a stalled font download or trigger an automatic retry', async t => {
  const bytes = Buffer.from('complete font');
  const f = await fixture(t, { 'fonts/one.woff2': bytes });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let downloads = 0;
  const library = f.create({ fetch: async (url, options) => {
    if (url.endsWith('/manifest.json') || ++downloads > 1) return f.fetch(url, options);
    return { ok: true, headers: new Headers(), body: (async function* () {
      yield bytes.subarray(0, 4);
      t.mock.timers.tick(200_000); yield Buffer.alloc(0);
      t.mock.timers.tick(100_000); yield bytes.subarray(4);
    })() };
  } });
  assert.equal((await library.initialize()).status, 'error');
  assert.equal(f.diagnostics.at(-1).code, 'RESOURCE_TIMEOUT');
  await library.initialize();
  assert.equal(downloads, 1);
  assert.equal((await library.initialize({ force: true })).status, 'ready');
  assert.equal(downloads, 2);
});

test('named font packages merge downloads, stay quiet unchanged, and update only the affected package', async t => {
  const contents = { 'fonts/one.woff2': Buffer.from('font one'), 'fonts/two.woff2': Buffer.from('font two'),
    'img/map.png': Buffer.from('map image') };
  const f = await fixture(t, contents);
  f.publishPackages();
  const library = f.create();
  const first = await library.initialize();
  assert.equal(first.status, 'ready');
  assert.equal(first.total, 2, 'Two fonts share one download and the image is independent.');
  assert.equal(first.downloadedBytes, first.totalBytes);
  assert.equal(f.requests.length, 3);
  assert.ok(f.requests.some(request => decodeURIComponent(request.url).includes('/fonts/直播组件专用字体-')));
  for (const [name, bytes] of Object.entries(contents)) assert.deepEqual(await fs.readFile(library.resolveAsset(name)), bytes);
  const unchanged = await f.create().initialize();
  assert.equal(unchanged.total, 0);
  assert.equal(f.requests.length, 4);
  const replacement = Buffer.from('new font one');
  f.update('fonts/one.woff2', replacement);
  f.add('fonts/for-newer-client.woff2', Buffer.from('new optional resource'));
  f.publishPackages();
  const restored = f.create();
  assert.equal((await restored.initialize()).total, 1);
  assert.equal(f.requests.length, 6);
  assert.deepEqual(await fs.readFile(restored.resolveAsset('fonts/one.woff2')), replacement);
  assert.deepEqual(await fs.readFile(restored.resolveAsset('fonts/two.woff2')), contents['fonts/two.woff2']);
  assert.equal(restored.resolveAsset('fonts/for-newer-client.woff2'), null);
  assert.equal((await fs.readdir(path.join(f.dataDir, 'cache/resources'))).some(name => /\.(tmp|zip)$/.test(name)), false);
});

test('startup skips imported nautical artwork while shared resources still download, repair and reopen offline', async t => {
  const font = 'fonts/one.woff2';
  const map = 'img/admin/world-clock/earth-day-8k.png';
  const flags = ['captain', 'admiral', 'governor'].map(tier => `img/overlays/guard-nautical/${tier}.webp`);
  const contents = { [font]: Buffer.from('font'), [map]: Buffer.from('map'),
    ...Object.fromEntries(flags.map(name => [name, Buffer.from(name)])) };
  const f = await fixture(t, contents);
  f.publishPackages();
  const library = f.create();
  const first = await library.initialize();
  assert.equal(first.status, 'ready');
  assert.equal(first.total, 2);
  assert.equal(f.requests.length, 3, 'Only the manifest, shared font and map are requested.');
  assert.equal(f.requests.some(request => decodeURIComponent(request.url).includes('航海旗帜')), false);
  for (const name of [font, map]) assert.deepEqual(await fs.readFile(library.resolveAsset(name)), contents[name]);
  for (const name of flags) assert.equal(library.resolveAsset(name), null);

  await fs.writeFile(library.resolveAsset(font), Buffer.alloc(contents[font].length));
  const repaired = await library.initialize({ force: true });
  assert.equal(repaired.total, 1, 'A damaged shared font is still repaired without fetching optional artwork.');
  assert.equal(f.requests.length, 5);
  assert.deepEqual(await fs.readFile(library.resolveAsset(font)), contents[font]);
  f.offline();
  const restored = f.create();
  const cached = await restored.initialize();
  assert.equal(cached.status, 'ready', 'Absent legacy artwork is not a missing current resource.');
  assert.equal(cached.total, 0);
  assert.equal(f.requests.length, 6);
  for (const name of [font, map]) assert.deepEqual(await fs.readFile(restored.resolveAsset(name)), contents[name]);
});

test('previously cached nautical URLs remain readable without redownloading legacy updates', async t => {
  const name = 'img/overlays/guard-nautical/captain.webp';
  const original = Buffer.from('previously cached animation');
  const f = await fixture(t, { [name]: original });
  const directory = path.join(f.dataDir, 'cache/resources');
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, `${digest(original)}.webp`), original);
  await fs.writeFile(path.join(directory, 'index.json'), JSON.stringify({ version: 1,
    files: { [name]: { size: original.length, sha256: digest(original) } } }));
  f.update(name, Buffer.from('a newer legacy animation'));
  f.publishPackages();
  const library = f.create();
  assert.equal((await library.initialize()).status, 'ready');
  assert.equal(f.requests.length, 1, 'Checking the shared manifest must not refresh package-owned artwork.');
  assert.deepEqual(await fs.readFile(library.resolveAsset(name)), original);
  assert.deepEqual(await fs.readFile(library.resolveAsset(name, digest(original))), original);
});

test('a bad ZIP member preserves the old font versions and a retry repairs the package', async t => {
  const contents = { 'fonts/one.woff2': Buffer.from('old first'), 'fonts/two.woff2': Buffer.from('old second') };
  const f = await fixture(t, contents);
  await f.create().initialize();
  const first = 'fonts/one.woff2';
  const newHash = digest(Buffer.from('new first'));
  f.update(first, Buffer.from('new first'));
  f.update('fonts/two.woff2', Buffer.from('new second'));
  f.publishPackages({ corruptMember: 'fonts/two.woff2' });
  const library = f.create();
  const checking = library.initialize();
  const waiting = library.waitForAsset(first, newHash);
  assert.equal((await checking).status, 'error');
  assert.equal(await waiting, null, 'A verified member of a rejected ZIP was never published.');
  f.offline();
  const reopened = f.create();
  await reopened.initialize();
  assert.equal(await reopened.waitForAsset(first, newHash), null);
  f.offline(false);
  for (const [name, bytes] of Object.entries(contents)) assert.deepEqual(await fs.readFile(library.resolveAsset(name)), bytes);
  assert.equal((await library.initialize({ force: true })).status, 'error');
  for (const [name, bytes] of Object.entries(contents)) assert.deepEqual(await fs.readFile(library.resolveAsset(name)), bytes);
  f.publishPackages();
  assert.equal((await library.initialize({ force: true })).status, 'ready');
  assert.equal(await fs.readFile(library.resolveAsset('fonts/two.woff2'), 'utf8'), 'new second');
});

test('unexpected ZIP paths never become local resources', async t => {
  const f = await fixture(t, { 'fonts/one.woff2': Buffer.from('font one') });
  f.publishPackages({ extraEntry: '../escape.woff2' });
  const library = f.create();
  assert.equal((await library.initialize()).status, 'error');
  assert.equal(library.resolveAsset('fonts/one.woff2'), null);
  assert.equal((await library.initialize({ force: true })).status, 'error', 'Cached members cannot approve a rejected ZIP on retry.');
  await assert.rejects(fs.access(path.join(f.dataDir, 'cache/escape.woff2')), { code: 'ENOENT' });
  assert.equal((await fs.readdir(path.join(f.dataDir, 'cache/resources'))).some(name => /\.(tmp|zip)$/.test(name)), false);
});

test('changed files replace atomically; failed hash checks keep the previous version and explicit retry repairs it', async t => {
  const name = 'fonts/one.woff2';
  const old = Buffer.from('old font');
  const next = Buffer.from('new font revision');
  const f = await fixture(t, { [name]: old });
  await f.create().initialize();
  f.update(name, next);
  f.corrupt();
  const library = f.create();
  const updating = library.initialize();
  const replacementRequest = library.waitForAsset(name, digest(next));
  const failed = await updating;
  assert.equal(await replacementRequest, null, 'The previous cached version cannot satisfy the new hash.');
  assert.equal(failed.status, 'error');
  assert.equal(failed.failed, 1);
  assert.equal(f.diagnostics.length, 1);
  assert.equal(f.diagnostics[0].resourceId, name);
  assert.equal(f.diagnostics[0].phase, 'download');
  assert.equal(f.diagnostics[0].code, 'RESOURCE_HASH_INVALID');
  f.offline();
  const requestsBeforeRetry = f.requests.length;
  const offlineRetry = await library.initialize({ force: true });
  assert.equal(offlineRetry.status, 'error');
  assert.equal(offlineRetry.failed, 1);
  assert.equal(f.requests.length - requestsBeforeRetry, 1, 'offline retry only asks for the manifest');
  assert.deepEqual(await fs.readFile(library.resolveAsset(name)), old);
  assert.equal((await fs.readdir(path.join(f.dataDir, 'cache/resources'))).some(name => name.endsWith('.tmp')), false);
  f.offline(false);
  f.corrupt(false);
  assert.equal((await library.initialize({ force: true })).status, 'ready');
  assert.deepEqual(await fs.readFile(library.resolveAsset(name)), next);
});

test('brief sharing violations publish verified resource updates without downloading again', async t => {
  const name = 'fonts/one.woff2';
  const previous = Buffer.from('previous font');
  const next = Buffer.from('updated font');
  const f = await fixture(t, { [name]: previous });
  const library = f.create();
  await library.initialize();
  f.update(name, next);
  const cache = path.join(f.dataDir, 'cache/resources');
  const target = path.join(cache, `${digest(next)}.woff2`);
  const locked = new Map([[`${target}.pending`, 'EBUSY'], [path.join(cache, 'index.json'), 'EPERM'], [target, 'EPERM']]);
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    const code = locked.get(to);
    if (!code) return rename(from, to);
    locked.delete(to);
    assert.deepEqual(await fs.readFile(await library.waitForAsset(name)), previous);
    throw Object.assign(new Error('temporary sharing violation'), { code });
  });
  const requests = f.requests.length;
  assert.equal((await library.initialize({ force: true })).status, 'ready', JSON.stringify(f.diagnostics));
  assert.equal(locked.size, 0);
  assert.deepEqual(await fs.readFile(await library.waitForAsset(name)), next);
  assert.equal(f.requests.length - requests, 2, 'Only the manifest and changed object are requested.');
  f.offline();
  const reopened = f.create();
  assert.equal((await reopened.initialize()).status, 'ready');
  assert.deepEqual(await fs.readFile(await reopened.waitForAsset(name)), next);
});

test('versioned reads keep serving published revisions while an index replacement is blocked or fails', async t => {
  const name = 'fonts/one.woff2';
  const old = Buffer.from('first revision');
  const current = Buffer.from('second revision');
  const next = Buffer.from('third revision');
  const f = await fixture(t, { [name]: old });
  const library = f.create();
  await library.initialize();
  f.update(name, current);
  await library.initialize({ force: true });
  f.update(name, next);
  const index = path.join(f.dataDir, 'cache/resources/index.json');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rename = fs.rename;
  const gate = t.mock.method(fs, 'rename', async (from, to) => {
    if (to !== index) return rename(from, to);
    entered.resolve();
    await release.promise;
    throw Object.assign(new Error('fixture'), { code: 'ENOSPC' });
  });
  const checking = library.initialize({ force: true });
  const before = library.waitForAsset(name, digest(next));
  await entered.promise;
  const during = library.waitForAsset(name, digest(next));
  let early;
  try {
    early = await Promise.race([during, new Promise(resolve => setImmediate(() => resolve('waiting')))]);
    assert.deepEqual(await fs.readFile(await library.waitForAsset(name, digest(old))), old);
    assert.deepEqual(await fs.readFile(await library.waitForAsset(name)), current);
  } finally { release.resolve(); }
  assert.equal((await checking).status, 'error');
  assert.equal(early, 'waiting');
  assert.deepEqual(await Promise.all([before, during]), [null, null]);
  assert.equal((await library.initialize({ force: true })).status, 'error', 'Failure to publish a verified cache still needs a retry.');
  gate.mock.restore();
  f.offline();
  const reopened = f.create();
  await reopened.initialize();
  assert.equal(await reopened.waitForAsset(name, digest(next)), null);
  assert.deepEqual(await fs.readFile(await reopened.waitForAsset(name, digest(old))), old);
  f.offline(false);
  const requests = f.requests.length;
  assert.equal((await reopened.initialize({ force: true })).status, 'ready');
  assert.equal(f.requests.length - requests, 1, 'Verified objects can retry the index without another download.');
  assert.deepEqual(await fs.readFile(await reopened.waitForAsset(name, digest(next))), next);
});

test('a locked promotion can resume offline without blocking other cached assets', async t => {
  const name = 'img/map.png';
  const other = 'fonts/other.woff2';
  const previous = Buffer.from('previous map');
  const next = Buffer.from('new map');
  const font = Buffer.from('unaffected font');
  const f = await fixture(t, { [name]: Buffer.from('bundled map'), [other]: font });
  f.update(name, previous);
  const library = f.create();
  await library.initialize();
  f.update(name, next);
  const target = path.join(f.dataDir, 'cache/resources', `${digest(next)}.png`);
  const rename = fs.rename;
  const lock = t.mock.method(fs, 'rename', (from, to) => from === `${target}.pending` && to === target
    ? Promise.reject(Object.assign(new Error('fixture'), { code: 'EBUSY' })) : rename(from, to));
  assert.equal((await library.initialize({ force: true })).status, 'error');
  f.offline();
  const reopened = f.create();
  assert.equal((await reopened.initialize()).status, 'error');
  assert.deepEqual(await fs.readFile(await reopened.waitForAsset(other)), font);
  assert.deepEqual(await fs.readFile(await reopened.waitForAsset(name)), previous);
  assert.equal(reopened.assetHash(name), digest(previous));
  assert.deepEqual(await fs.readFile(await reopened.waitForAsset(name, digest(previous))), previous);
  lock.mock.restore();
  const requests = f.requests.length;
  assert.equal((await reopened.initialize({ force: true })).status, 'ready');
  assert.deepEqual(await fs.readFile(await reopened.waitForAsset(name)), next);
  assert.equal(f.requests.length - requests, 1);
});

for (const catalogCached of [false, true]) {
  test(`a pre-fix index never guesses an unrecorded previous digest (catalog cached: ${catalogCached})`, async t => {
    const name = 'fonts/one.woff2';
    const catalog = Buffer.from('bundled version');
    const previous = Buffer.from('unmapped CDN version');
    const next = Buffer.from('pending CDN version');
    const f = await fixture(t, { [name]: catalog });
    const library = f.create();
    if (catalogCached) await library.initialize();
    f.update(name, previous);
    await library.initialize({ force: true });
    f.update(name, next);
    const cache = path.join(f.dataDir, 'cache/resources');
    const target = path.join(cache, `${digest(next)}.woff2`);
    const rename = fs.rename;
    const lock = t.mock.method(fs, 'rename', (from, to) => from === `${target}.pending` && to === target
      ? Promise.reject(Object.assign(new Error('fixture'), { code: 'EBUSY' })) : rename(from, to));
    assert.equal((await library.initialize({ force: true })).status, 'error');
    await library.close();
    const indexPath = path.join(cache, 'index.json');
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    delete index.files[name].previous; // Exactly the pre-fix publisher's interrupted index.
    await fs.writeFile(indexPath, JSON.stringify(index));
    f.offline();
    const reopened = f.create();
    assert.equal((await reopened.initialize()).status, 'error');
    const defaultAsset = await reopened.waitForAsset(name);
    if (catalogCached) assert.deepEqual(await fs.readFile(defaultAsset), catalog);
    else assert.equal(defaultAsset, null, 'the path-to-old-digest association cannot be reconstructed');
    const explicit = await reopened.waitForAsset(name, digest(previous));
    assert.deepEqual(await fs.readFile(explicit), previous, 'a caller-supplied digest remains verifiable');
    await fs.writeFile(explicit, 'damaged fixture');
    assert.equal(await reopened.waitForAsset(name, digest(previous)), null, 'a matching filename alone is not proof');
    lock.mock.restore();
    const requests = f.requests.length;
    assert.equal((await reopened.initialize({ force: true })).status, 'ready');
    assert.deepEqual(await fs.readFile(await reopened.waitForAsset(name)), next);
    assert.equal(f.requests.length - requests, 1, 'promotion repairs the default without an object download');
  });
}

test('one busy pending image leaves its font package downloadable and retries locally after unlock', async t => {
  const image = 'img/admin/world-clock/earth-day-8k.png';
  const font = 'fonts/example.woff2';
  const imageBytes = Buffer.from('map image');
  const fontBytes = Buffer.from('font bytes');
  const f = await fixture(t, { [image]: imageBytes, [font]: fontBytes });
  f.publishPackages();
  const cache = path.join(f.dataDir, 'cache/resources');
  await fs.mkdir(cache, { recursive: true });
  const filename = path.join(cache, `${digest(imageBytes)}.png`);
  await fs.writeFile(`${filename}.pending`, imageBytes);
  await fs.writeFile(path.join(cache, 'index.json'), JSON.stringify({ version: 1, files: { [image]: file(image, imageBytes) } }));
  const rename = fs.rename;
  const lock = t.mock.method(fs, 'rename', (from, to) => from === `${filename}.pending` && to === filename
    ? Promise.reject(Object.assign(new Error('busy fixture'), { code: 'EBUSY' })) : rename(from, to));
  const manifest = Promise.withResolvers();
  const checkingManifest = Promise.withResolvers();
  const lib = f.create({ fetch: async (url, options) => {
    if (url.endsWith('/manifest.json')) {
      checkingManifest.resolve();
      await manifest.promise;
    }
    return f.fetch(url, options);
  } });
  const preparing = lib.initialize();
  const waiting = lib.waitForAsset(image);
  let locked;
  try {
    await checkingManifest.promise;
    const readers = Promise.all([waiting, lib.waitForAsset(image)]);
    assert.deepEqual(await Promise.race([readers, new Promise(resolve => setImmediate(() => resolve('pending')))]),
      [null, null], 'a known publication failure does not wait for the remote manifest');
  } finally {
    manifest.resolve();
    locked = await preparing;
  }
  assert.deepEqual([f.requests.length, locked.status, locked.failed], [2, 'error', 1], JSON.stringify(f.diagnostics));
  assert.deepEqual(await fs.readFile(lib.resolveAsset(font)), fontBytes);
  assert.equal(lib.resolveAsset(image), null);
  lock.mock.restore();
  f.offline();
  assert.equal((await lib.initialize({ force: true })).status, 'ready');
  assert.deepEqual(await fs.readFile(lib.resolveAsset(image)), imageBytes);
});

for (const corrupt of [false, true]) {
  test(`a locked temporary ZIP preserves ${corrupt ? 'the font verification error' : 'the published font and its progress'}`, async t => {
    const font = 'fonts/example.woff2';
    const bytes = Buffer.from('font bytes');
    const f = await fixture(t, { [font]: bytes });
    f.publishPackages(corrupt ? { corruptMember: font } : {});
    const cache = path.join(f.dataDir, 'cache/resources');
    const rm = fs.rm;
    t.mock.method(fs, 'rm', async (target, options) => {
      if (path.dirname(target) === cache && path.basename(target).includes('.zip.'))
        throw Object.assign(new Error('busy temporary archive'), { code: 'EBUSY' });
      return rm(target, options);
    });
    const library = f.create();
    const state = await library.initialize();
    if (corrupt) {
      assert.equal(state.failed, 1);
      assert.equal(library.resolveAsset(font), null);
      assert.ok(f.diagnostics.some(d => d.phase === 'extract' && d.code === 'RESOURCE_HASH_INVALID'), JSON.stringify(f.diagnostics));
    } else {
      assert.equal(state.status, 'ready', JSON.stringify(f.diagnostics));
      assert.equal(state.downloadedBytes, state.totalBytes);
      assert.deepEqual(await fs.readFile(library.resolveAsset(font)), bytes);
    }
    assert.ok(f.diagnostics.some(d => d.phase === 'cleanup' && d.code === 'EBUSY'));
  });
}

test('matching cached bytes repair a corrupt index before an offline catalog change', async t => {
  const name = 'fonts/example.woff2';
  const bytes = Buffer.from('old font');
  const f = await fixture(t, { [name]: bytes });
  await f.create().initialize();
  const index = path.join(f.dataDir, 'cache/resources/index.json');
  await fs.writeFile(index, '{');
  const requests = f.requests.length;
  assert.equal((await f.create().initialize()).status, 'ready');
  assert.equal(f.requests.length - requests, 1);
  const repaired = await fs.readFile(index, 'utf8');
  f.offline();
  const upgraded = f.create({ files: [file(name, Buffer.from('new baseline'))] });
  await upgraded.initialize();
  const old = await upgraded.waitForAsset(name, digest(bytes));
  assert.deepEqual(await fs.readFile(old), bytes);
  assert.deepEqual([upgraded.resolveAsset(name), repaired.startsWith('{"version":1')], [old, true]);
  assert.deepEqual(JSON.parse(repaired).files[name], { sha256: digest(bytes), size: bytes.length });
});

test('a busy index repair leaves an independent package downloadable', async t => {
  const font = 'fonts/example.woff2';
  const map = 'img/admin/world-clock/earth-day-8k.png';
  const fontBytes = Buffer.from('cached font');
  const mapBytes = Buffer.from('missing map');
  const f = await fixture(t, { [font]: fontBytes, [map]: mapBytes });
  f.publishPackages();
  const cache = path.join(f.dataDir, 'cache/resources');
  const index = path.join(cache, 'index.json');
  await fs.mkdir(cache, { recursive: true });
  await fs.writeFile(index, '{');
  await fs.writeFile(path.join(cache, `${digest(fontBytes)}.woff2`), fontBytes);
  const rename = fs.rename;
  let lockedTemporary;
  const lock = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === index && (!lockedTemporary || from === lockedTemporary)) {
      lockedTemporary = from;
      throw Object.assign(new Error('busy fixture'), { code: 'EBUSY' });
    }
    return rename(from, to);
  });
  const lib = f.create();
  const state = await lib.initialize();
  assert.equal(state.failed, 1);
  assert.deepEqual(await fs.readFile(await lib.waitForAsset(map)), mapBytes);
  assert.deepEqual(await fs.readFile(await lib.waitForAsset(font)), fontBytes);
  lock.mock.restore();
  const requests = f.requests.length;
  assert.equal((await lib.initialize({ force: true })).status, 'ready');
  assert.equal(f.requests.length - requests, 1);
  assert.equal(JSON.parse(await fs.readFile(index, 'utf8')).files[font].sha256, digest(fontBytes));
});

for (const fault of ['first index write busy', 'index busy until retry', 'bad ZIP member']) {
  test(`recovering a package with one cached and one missing member (${fault})`, async t => {
    const regular = 'fonts/library/yozai-regular.woff2';
    const medium = 'fonts/library/yozai-medium.woff2';
    const regularBytes = Buffer.from('regular');
    const mediumBytes = Buffer.from('medium');
    const f = await fixture(t, { [regular]: regularBytes, [medium]: mediumBytes });
    f.publishPackages({ corruptMember: fault === 'bad ZIP member' ? medium : undefined });
    const cache = path.join(f.dataDir, 'cache/resources');
    const index = path.join(cache, 'index.json');
    await fs.mkdir(cache, { recursive: true });
    await fs.writeFile(path.join(cache, `${digest(regularBytes)}.woff2`), regularBytes);
    const rename = fs.rename;
    let lockedTemporary;
    const lock = t.mock.method(fs, 'rename', async (from, to) => {
      if (to !== index || fault === 'bad ZIP member') return rename(from, to);
      if (fault === 'first index write busy') {
        if (lockedTemporary && from !== lockedTemporary) return rename(from, to);
        lockedTemporary = from;
      }
      throw Object.assign(new Error('busy index'), { code: 'EBUSY' });
    });
    const lib = f.create();
    const state = await lib.initialize();
    assert.equal(f.requests.length, 2, 'request the manifest and the shared ZIP');
    assert.deepEqual(await fs.readFile(await lib.waitForAsset(regular)), regularBytes);
    if (fault === 'bad ZIP member') {
      assert.equal(state.failed, 1);
      assert.equal(await lib.waitForAsset(medium, digest(mediumBytes)), null);
      const indexed = JSON.parse(await fs.readFile(index, 'utf8')).files;
      assert.deepEqual(Object.keys(indexed), [regular]);
      assert.equal(indexed[regular].sha256, digest(regularBytes));
      return;
    }
    if (fault === 'index busy until retry') {
      assert.equal(state.failed, 1);
      assert.equal(await lib.waitForAsset(medium, digest(mediumBytes)), null);
      assert.deepEqual(await fs.readFile(path.join(cache, `${digest(mediumBytes)}.woff2.pending`)), mediumBytes);
      lock.mock.restore();
      assert.equal((await lib.initialize({ force: true })).status, 'ready');
      assert.equal(f.requests.length, 3, 'retry needs only the manifest');
    } else assert.equal(state.status, 'ready');
    assert.deepEqual(await fs.readFile(await lib.waitForAsset(medium)), mediumBytes);
    const indexed = JSON.parse(await fs.readFile(index, 'utf8')).files;
    assert.deepEqual([indexed[regular].sha256, indexed[medium].sha256], [digest(regularBytes), digest(mediumBytes)]);
  });
}

test('when the second worker finishes first the panel names the still-active font', async t => {
  const map = 'img/admin/world-clock/earth-day-8k.png';
  const font = 'fonts/example.woff2';
  const f = await fixture(t, { [font]: Buffer.from('slow font'), [map]: Buffer.from('fast map') });
  f.publishPackages();
  const gate = f.block('/fonts/');
  const lib = f.create();
  const oneFinished = Promise.withResolvers();
  lib.onStateChanged(state => { if (state.completed === 1) oneFinished.resolve(state); });
  const done = lib.initialize();
  try {
    const state = await oneFinished.promise;
    assert.ok(lib.resolveAsset(map));
    assert.equal(lib.resolveAsset(font), null);
    assert.deepEqual([state.status, state.total, state.currentFont], ['downloading', 2, '直播组件专用字体']);
  } finally { gate.resolve(); await done; }
  assert.equal(lib.getState().currentFont, '');
});

test('a failed map releases current and subsequent readers while its sibling font is still downloading', async t => {
  const map = 'img/admin/world-clock/earth-day-8k.png';
  const bytes = Buffer.from('map');
  const f = await fixture(t, { 'fonts/example.woff2': Buffer.from('font'), [map]: bytes });
  f.publishPackages();
  f.corrupt();
  const font = f.block('/fonts/');
  const library = f.create();
  const failed = Promise.withResolvers();
  library.onStateChanged(state => { if (state.failed) failed.resolve(); });
  const task = library.initialize();
  const waiting = library.waitForAsset(map);
  const version = library.waitForAsset(map, digest(bytes));
  try {
    await failed.promise;
    const reads = Promise.all([waiting, version, library.waitForAsset(map)]);
    assert.deepEqual(await Promise.race([reads, new Promise(resolve => setImmediate(() => resolve('pending')))]),
      [null, null, null]);
  } finally {
    f.corrupt(false);
    font.resolve();
    await task;
  }
  assert.equal(f.requests.length, 3, 'only the manifest, map and font were requested');
  assert.equal((await library.initialize({ force: true })).status, 'ready');
  assert.equal(f.requests.length, 5, 'only the manifest and failed map need retrying');
  assert.deepEqual(await fs.readFile(await library.waitForAsset(map)), bytes);
});

test('old-digest readers arriving before and after a sibling publishes get its verified bytes', async t => {
  const name = 'fonts/other.woff2';
  const sibling = 'fonts/player/smiley.woff2';
  const old = Buffer.from('shared old version');
  const f = await fixture(t, { [name]: old, [sibling]: old });
  f.update(name, Buffer.from('new version'));
  f.publishPackages();
  const gate = f.block(encodeURIComponent('直播组件专用字体'));
  const lib = f.create();
  const published = Promise.withResolvers();
  lib.onStateChanged(state => { if (state.completed === 1) published.resolve(); });
  const task = lib.initialize();
  const before = lib.waitForAsset(name, digest(old));
  let timer;
  try {
    await published.promise;
    const reads = Promise.all([before, lib.waitForAsset(name, digest(old)), lib.waitForAsset(name, digest('absent'))]);
    const paths = await Promise.race([reads, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('reads waited for an unrelated download')), 5000);
    })]);
    const object = lib.resolveAsset(sibling);
    assert.deepEqual(paths, [object, object, null]);
    assert.deepEqual(await fs.readFile(object), old);
    assert.equal(lib.resolveAsset(name), null, 'an old digest does not install the current path');
  } finally { clearTimeout(timer); gate.resolve(); await task; }
});

test('a published digest stays readable across matching extensions even if the other package fails', async t => {
  const a = 'fonts/player/smiley.woff2';
  const b = 'fonts/other.woff2';
  const sibling = 'fonts/last.woff2';
  const shared = Buffer.from('shared revision');
  const contents = { [a]: Buffer.from('first a'), [b]: Buffer.from('first b'), [sibling]: Buffer.from('first sibling') };
  const f = await fixture(t, contents);
  const library = f.create();
  await library.initialize();
  for (const name of [a, b]) f.update(name, shared);
  f.update(sibling, Buffer.from('updated sibling'));
  f.publishPackages({ corruptMember: sibling });
  const checking = library.initialize({ force: true });
  const accepted = library.waitForAsset(a, digest(shared));
  const sameObject = library.waitForAsset(b, digest(shared));
  assert.equal((await checking).status, 'error');
  assert.deepEqual(await fs.readFile(await accepted), shared);
  assert.deepEqual(await fs.readFile(await sameObject), shared);
  assert.deepEqual(await fs.readFile(await library.waitForAsset(b)), contents[b]);
  f.offline();
  const reopened = f.create();
  await reopened.initialize();
  assert.deepEqual(await fs.readFile(await reopened.waitForAsset(b, digest(shared))), shared);
  f.offline(false);
  f.publishPackages();
  await reopened.initialize({ force: true });
  assert.deepEqual(await fs.readFile(await reopened.waitForAsset(b, digest(shared))), shared);
  f.update(b, contents[b]);
  f.publishPackages();
  const requests = f.requests.length;
  assert.equal((await reopened.initialize({ force: true })).status, 'ready');
  assert.equal(f.requests.length - requests, 1);
  assert.deepEqual(await fs.readFile(await reopened.waitForAsset(b)), contents[b]);
  assert.deepEqual(await fs.readFile(await reopened.waitForAsset(b, digest(shared))), shared);
});

test('an offline check retains a complete cache without a download notification', async t => {
  const f = await fixture(t, { 'fonts/one.woff2': Buffer.from('cached font') });
  await f.create().initialize();
  f.offline();
  const library = f.create();
  const states = [];
  library.onStateChanged(state => states.push(state));
  const state = await library.initialize();
  assert.equal(state.status, 'ready');
  assert.equal(state.total, 0);
  assert.equal(states.some(state => state.status === 'downloading'), false);
  assert.ok(library.resolveAsset('fonts/one.woff2'));
  assert.equal(f.diagnostics.length, 0, 'A usable offline cache needs no failure warning.');
});

test('a digest request during offline startup cannot read a damaged current object', async t => {
  const name = 'img/map.png';
  const bytes = Buffer.from('valid map');
  const f = await fixture(t, { [name]: bytes });
  const first = f.create();
  await first.initialize();
  await fs.writeFile(first.resolveAsset(name), Buffer.alloc(bytes.length));
  f.offline();
  const retry = first.initialize({ force: true });
  const duringRetry = first.waitForAsset(name, digest(bytes));
  await retry;
  assert.equal(await duringRetry, null);
  const reopened = f.create();
  const checking = reopened.initialize();
  const request = reopened.waitForAsset(name, digest(bytes));
  assert.equal((await checking).status, 'error');
  assert.equal(await request, null);
  assert.equal(reopened.resolveAsset(name, digest(bytes)), null);
});

test('a historical digest URL checks legacy bytes even when the current revision is healthy', async t => {
  const name = 'fonts/one.woff2';
  const current = Buffer.from('current font');
  const old = Buffer.from('previous font');
  const f = await fixture(t, { [name]: current });
  const library = f.create();
  await library.initialize();
  const filename = path.join(f.dataDir, 'cache/resources', `${digest(old)}.woff2`);
  await fs.writeFile(filename, Buffer.alloc(old.length));
  assert.equal(await library.waitForAsset(name, digest(old)), null);
  await fs.writeFile(filename, old);
  assert.deepEqual(await fs.readFile(await library.waitForAsset(name, digest(old))), old);
});

test('an unavailable manifest records a bounded cause without the raw network error', async t => {
  const name = 'fonts/one.woff2';
  const bytes = Buffer.from('font');
  const f = await fixture(t, { [name]: bytes });
  const diagnostics = [];
  const library = createResourceLibrary({ dataDir: f.dataDir, files: [file(name, bytes)],
    fetch: async () => { throw new Error('request https://private.example/?token=secret failed'); },
    logger: { warn: (_message, diagnostic) => diagnostics.push(diagnostic) } });
  t.after(() => library.close());
  assert.equal((await library.initialize()).status, 'error');
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].phase, 'manifest');
  assert.equal(diagnostics[0].code, 'RESOURCE_OPERATION_FAILED');
  assert.equal(JSON.stringify(diagnostics).includes('secret'), false);
  assert.equal(JSON.stringify(diagnostics).includes('private.example'), false);
});

test('invalid manifest paths and excessive sizes cannot introduce filesystem or network targets', async t => {
  const f = await fixture(t, { 'fonts/one.woff2': Buffer.from('font') });
  const original = file('fonts/one.woff2', Buffer.from('font'));
  f.manifest([{ ...original, path: '../private.key' }]);
  const library = f.create();
  assert.equal((await library.initialize()).status, 'error');
  assert.equal(f.requests.length, 1);
  f.manifest([{ ...original, size: 1024 * 1024 * 1024 }]);
  assert.equal((await library.initialize({ force: true })).status, 'error');
  assert.equal(f.requests.length, 2);
  assert.equal(library.resolveAsset('../private.key'), null);
});

test('a cold image request can await the current download without starting another check', async t => {
  const name = 'img/map.png';
  const f = await fixture(t, { [name]: Buffer.from('map') });
  const gate = f.block();
  const library = f.create();
  const initializing = library.initialize();
  const available = library.waitForAsset(name);
  gate.resolve();
  const resolved = await available;
  await initializing;
  assert.equal(resolved, library.resolveAsset(name));
  assert.equal(f.requests.length, 2);
});

test('small resource downloads stay below the configured CDN request rate', async t => {
  const contents = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`fonts/${index}.woff2`, Buffer.from(`font ${index}`)]));
  const f = await fixture(t, contents);
  assert.equal((await f.create().initialize()).status, 'ready');
  for (const request of f.requests)
    assert.ok(f.requests.filter(other => other.startedAt >= request.startedAt && other.startedAt - request.startedAt < 1000).length <= 8);
});

test('a wall-clock rollback after eight requests still permits a fresh manifest check', async t => {
  const contents = Object.fromEntries(Array.from({ length: 7 }, (_, index) => [`fonts/${index}.woff2`, Buffer.from(`font ${index}`)]));
  const f = await fixture(t, contents);
  const lib = f.create({ manifestTimeoutMs: 3000 });
  const wall = Date.now;
  const clock = t.mock.method(Date, 'now', () => wall() + 3600000);
  await lib.initialize();
  assert.equal(f.requests.length, 8);
  clock.mock.restore();
  await lib.initialize({ force: true });
  assert.equal(f.requests.length, 9);
  assert.ok(f.requests.at(-1).url.endsWith('/manifest.json'));
});

test('closing aborts a slow cached-object hash before checking the remote manifest', async t => {
  const name = 'fonts/slow.woff2';
  const f = await fixture(t, { [name]: Buffer.from('cached') });
  const lib = f.create();
  await lib.initialize();
  const before = f.requests.length;
  const entered = Promise.withResolvers();
  const { Readable } = require('node:stream');
  const openStream = require('node:fs').createReadStream;
  let slow;
  t.mock.method(require('node:fs'), 'createReadStream', (filename, options) => {
    if (filename !== lib.resolveAsset(name)) return openStream(filename, options);
    slow = new Readable({ read() { entered.resolve(); }, signal: options?.signal });
    return slow;
  });
  const checking = lib.initialize({ force: true });
  await entered.promise;
  const closing = lib.close();
  try {
    assert.equal(slow.destroyed, true);
    assert.equal((await checking).status, 'idle');
    assert.equal(f.requests.length, before);
  } finally { slow.destroy(); await closing; }
});

test('a complete downloaded object recovers an interrupted index without another object request', async t => {
  const name = 'fonts/one.woff2';
  const f = await fixture(t, { [name]: Buffer.from('old') });
  await f.create().initialize();
  const next = Buffer.from('newer complete object');
  f.update(name, next);
  await fs.writeFile(path.join(f.dataDir, 'cache/resources', `${digest(next)}.woff2`), next);
  const previousRequests = f.requests.length;
  const library = f.create();
  const state = await library.initialize();
  assert.equal(state.status, 'ready');
  assert.equal(state.total, 0);
  assert.equal(f.requests.length, previousRequests + 1);
  assert.deepEqual(await fs.readFile(library.resolveAsset(name)), next);
});

test('closing removes partial files while keeping committed resources for the next run', async t => {
  const first = Buffer.from('complete font');
  const second = Buffer.from('a larger map fixture');
  const contents = { 'fonts/one.woff2': first, 'img/map.png': second };
  const f = await fixture(t, contents);
  const files = Object.entries(contents).map(([name, bytes]) => file(name, bytes));
  const packaged = packageFixture(files, file => contents[file.path]);
  const fontPackage = [...packaged.responses].find(([url]) => url.endsWith('.zip'))[1];
  const diagnostics = [];
  const resources = createResourceLibrary({ dataDir: f.dataDir, files,
    logger: { warn: (_message, diagnostic) => diagnostics.push(diagnostic) }, fetch: async (url, options) => {
    if (url.endsWith('/manifest.json')) return Response.json(packaged.manifest);
    if (url.endsWith('.zip')) return new Response(fontPackage);
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(second.subarray(0, 4));
      options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true });
    } }));
  } });
  t.after(() => resources.close());
  const partial = Promise.withResolvers();
  resources.onStateChanged(state => {
    if (state.completed === 1 && state.downloadedBytes > fontPackage.length) partial.resolve();
  });
  const pending = resources.initialize();
  const fontRequest = resources.waitForAsset('fonts/one.woff2');
  const mapRequest = resources.waitForAsset('img/map.png');
  await partial.promise;
  // The font package has committed while the unrelated map stream is still open.
  const readyFont = await Promise.race([fontRequest, new Promise(resolve => setImmediate(() => resolve(null)))]);
  await resources.close();
  await pending;
  assert.ok(readyFont, 'The waiting request must receive its committed font before shutdown.');
  assert.deepEqual(await fs.readFile(readyFont), first);
  assert.equal(await mapRequest, null);
  assert.equal(diagnostics.length, 0, 'Closing the library is not a failed download.');
  assert.equal((await fs.readdir(path.join(f.dataDir, 'cache/resources'))).some(name => name.endsWith('.tmp')), false);
  const restored = f.create();
  assert.equal((await restored.initialize()).total, 1);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(await fs.readFile(restored.resolveAsset('fonts/one.woff2')), first);
});
