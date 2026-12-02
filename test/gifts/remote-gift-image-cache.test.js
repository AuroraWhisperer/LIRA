'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRemoteGiftImageCache, MAX_IMAGE_BYTES } = require('../../src/bilibili/gift/remote-gift-image-cache');
const { QUIET_LOGGER, webpBytes } = require('../helpers/remote-catalog-fixture');
const { createScratchDirectory } = require('../helpers/scratch-directory');

test('image maintenance reclaims old redundant files while preserving current, offline fallback and recently used artwork', async t => {
  const dataDir = createScratchDirectory('gift-image-retention-', t);
  const savedImage = '4-0123456789abcdef.webp';
  const options = { dataDir, imageBaseUrl: 'https://api.example.test', logger: QUIET_LOGGER,
    visitAssetReferences: visit => visit({ text: `/overtime-gift-images/${savedImage}` }),
    fetch: async () => new Response(webpBytes()) };
  let cache = createRemoteGiftImageCache(options);
  const gift = { id: '1', name: 'gift', coinType: 'gold', priceRaw: 100, bagGift: false,
    sourceUrl: 'https://i0.hdslb.com/original.webp' };
  const original = await cache.cacheGiftImage(gift);
  await cache.dispose();
  cache = createRemoteGiftImageCache({ ...options, fetch: async () => { throw new Error('offline'); } });
  t.after(() => cache.dispose());
  const old = new Date(Date.now() - 60 * 86400000);
  const orphan = '2-0123456789abcdef.webp';
  const recent = '3-0123456789abcdef.webp';
  const used = cache.getSourceImagePath('https://i0.hdslb.com/used.webp');
  for (const name of [orphan, recent, savedImage, path.posix.basename(used)]) fs.writeFileSync(path.join(cache.cacheDir, name), webpBytes());
  for (const name of [orphan, savedImage, path.posix.basename(original), path.posix.basename(used)]) fs.utimesSync(path.join(cache.cacheDir, name), old, old);
  const revised = { ...gift, sourceUrl: 'https://i0.hdslb.com/revised.webp' };
  cache.prune([revised]);
  assert.equal(fs.existsSync(path.join(cache.cacheDir, orphan)), false);
  for (const name of [recent, savedImage, path.posix.basename(original), path.posix.basename(used)]) assert.equal(fs.existsSync(path.join(cache.cacheDir, name)), true);
  assert.equal(await cache.cacheGiftImage(revised), original);
});

test('image maintenance preserves files when the last-good index is unreadable and removes only expired owned temporary files', async t => {
  const dataDir = createScratchDirectory('gift-image-retention-index-', t);
  const directory = path.join(dataDir, 'cache/overtime-gift-images'); fs.mkdirSync(directory, { recursive: true });
  const orphan = '2-0123456789abcdef.webp';
  const temporary = '.index.json.tmp-123-0123456789ab';
  const old = new Date(Date.now() - 60 * 86400000);
  for (const name of [orphan, temporary, 'unrelated.tmp']) {
    fs.writeFileSync(path.join(directory, name), webpBytes()); fs.utimesSync(path.join(directory, name), old, old);
  }
  fs.writeFileSync(path.join(directory, 'index.json'), '{broken');
  const cache = createRemoteGiftImageCache({ dataDir, imageBaseUrl: 'https://api.example.test', logger: QUIET_LOGGER });
  t.after(() => cache.dispose());
  cache.prune([]);
  assert.equal(fs.existsSync(path.join(directory, orphan)), true);
  assert.equal(fs.existsSync(path.join(directory, temporary)), false);
  assert.equal(fs.existsSync(path.join(directory, 'unrelated.tmp')), true);
});

test('catalog image revisions invalidate on downloads and recheck external file changes within one second', async (t) => {
  const { createHybridGiftSaleCatalogService } = require('../../src/bilibili/gift/hybrid-catalog');
  const scratch = path.join(__dirname, '../../tmp');
  fs.mkdirSync(scratch, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(scratch, 'gift-image-revision-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let clock = 1000;
  const cache = createRemoteGiftImageCache({ dataDir, imageBaseUrl: 'https://api.example.test',
    now: () => clock, fetch: async () => new Response(webpBytes()), logger: QUIET_LOGGER });
  const gift = { id: '1', imagePath: 'https://api.example.test/gift-media/images/image.webp' };
  const catalog = createHybridGiftSaleCatalogService({
    local: { getRevision: () => 0, getSnapshot: () => ({ gifts: [] }), refresh: async () => null },
    remoteCatalog: { getRevision: () => 0, getSnapshot: () => ({ gifts: [gift] }), refresh: async () => null },
    remoteImageCache: cache,
  });
  assert.equal(catalog.getArtworkResolver()('1'), '');
  assert.equal(catalog.getGlobalSnapshot().gifts[0].imagePath, '');
  const downloaded = await cache.cacheGiftImage(gift);
  assert.equal(catalog.getArtworkResolver()('1'), downloaded);
  assert.equal(catalog.getGlobalSnapshot().gifts[0].imagePath, downloaded);
  fs.writeFileSync(path.join(cache.cacheDir, 'image.webp'), 'invalid');
  clock += 1000;
  assert.equal(catalog.getArtworkResolver()('1'), '');
  assert.equal(catalog.getGlobalSnapshot().gifts[0].imagePath, '');
  await cache.cacheGiftImage(gift);
  assert.equal(catalog.getArtworkResolver()('1'), downloaded);
  assert.equal(catalog.getGlobalSnapshot().gifts[0].imagePath, downloaded);
  fs.unlinkSync(path.join(cache.cacheDir, 'image.webp'));
  clock += 1000;
  assert.equal(catalog.getArtworkResolver()('1'), '');
  assert.equal(catalog.getGlobalSnapshot().gifts[0].imagePath, '');
});

test('unversioned snapshot lookups see externally repaired, corrupt and removed images', t => {
  const { createHybridGiftSaleCatalogService } = require('../../src/bilibili/gift/hybrid-catalog');
  const dataDir = createScratchDirectory('gift-image-unversioned-', t);
  const cache = createRemoteGiftImageCache({ dataDir, imageBaseUrl: 'https://api.example.test', logger: QUIET_LOGGER });
  const gift = { id: '1', imagePath: 'https://api.example.test/gift-media/images/image.webp' };
  const file = path.join(cache.cacheDir, 'image.webp');
  const catalog = createHybridGiftSaleCatalogService({
    local: { getRevision: () => 0, getSnapshot: () => ({ gifts: [] }), refresh: async () => null },
    remoteCatalog: { getRevision: () => 0, getSnapshot: () => ({ gifts: [gift] }), refresh: async () => null },
    remoteImageCache: { getRevision: () => undefined, getSnapshotGiftImagePath: cache.getSnapshotGiftImagePath },
  });
  const lookup = () => catalog.getArtworkResolver()('1');
  assert.equal(lookup(), '');
  fs.writeFileSync(file, webpBytes());
  assert.equal(lookup(), '/overtime-gift-images/image.webp');
  fs.writeFileSync(file, 'corrupt');
  assert.equal(lookup(), '');
  fs.writeFileSync(file, webpBytes());
  assert.equal(lookup(), '/overtime-gift-images/image.webp');
  fs.unlinkSync(file);
  assert.equal(lookup(), '');
});

test('repairs corrupt images after transient atomic replacement failures', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(__dirname, '../../tmp/gift-image-replacement-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let downloads = 0;
  const cache = createRemoteGiftImageCache({ dataDir, imageBaseUrl: 'https://api.example.test',
    fetch: async () => { downloads += 1; return new Response(webpBytes()); }, logger: QUIET_LOGGER });
  const imagePath = path.join(cache.cacheDir, 'image.webp');
  fs.writeFileSync(imagePath, 'invalid');
  const revision = cache.getRevision();
  const rename = fs.promises.rename;
  let attempts = 0;
  let retryYielded = false;
  t.mock.method(fs.promises, 'rename', async (source, destination) => {
    if (destination === imagePath && ++attempts <= 2) {
      if (attempts === 1) setImmediate(() => { retryYielded = true; });
      assert.equal(fs.readFileSync(imagePath, 'utf8'), 'invalid');
      throw Object.assign(new Error('Replacement temporarily locked'), { code: attempts === 1 ? 'EPERM' : 'EBUSY' });
    }
    return rename(source, destination);
  });

  assert.equal(await cache.cacheGiftImage({ id: '1', imagePath: 'https://api.example.test/gift-media/images/image.webp' }),
    '/overtime-gift-images/image.webp');
  assert.equal(attempts, 3);
  assert.equal(retryYielded, true, 'atomic replacement retries let the event loop continue');
  assert.equal(downloads, 1);
  assert.deepEqual(fs.readFileSync(imagePath), webpBytes());
  assert.notEqual(cache.getRevision(), revision);
  assert.deepEqual(fs.readdirSync(cache.cacheDir), ['image.webp']);
});

test('preserves the last image index when atomic replacement remains unavailable', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(__dirname, '../../tmp/gift-image-index-replacement-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const cache = createRemoteGiftImageCache({ dataDir, imageBaseUrl: 'https://api.example.test',
    fetch: async () => new Response(webpBytes()), logger: QUIET_LOGGER });
  const first = { id: '1', name: 'First gift', priceRaw: 100, coinType: 'gold', bagGift: false,
    sourceUrl: 'https://i0.hdslb.com/bfs/live/first.webp' };
  await cache.cacheGiftImage(first);
  const indexPath = path.join(cache.cacheDir, 'index.json');
  const previousIndex = fs.readFileSync(indexPath);
  const rename = fs.promises.rename;
  let attempts = 0;
  t.mock.method(fs.promises, 'rename', async (source, destination) => {
    if (destination === indexPath) {
      attempts += 1;
      throw Object.assign(new Error('Replacement remains locked'), { code: 'EPERM' });
    }
    return rename(source, destination);
  });

  await assert.rejects(cache.cacheGiftImage({ ...first, id: '2', sourceUrl: 'https://i0.hdslb.com/bfs/live/second.webp' }),
    { code: 'EPERM' });
  assert.equal(attempts, 5);
  assert.deepEqual(fs.readFileSync(indexPath), previousIndex);
  assert.ok(cache.getCachedGiftImagePath(first));
  assert.equal(fs.readdirSync(cache.cacheDir).some(name => name.includes('.tmp-')), false);
});

test('serializes image index commits while a concurrent image finishes during a retry', async (t) => {
  const { createScratchDirectory } = require('../helpers/scratch-directory');
  const dataDir = createScratchDirectory('gift-image-index-concurrent-', t);
  const cache = createRemoteGiftImageCache({ dataDir, imageBaseUrl: 'https://api.example.test',
    fetch: async () => new Response(webpBytes()), logger: QUIET_LOGGER });
  const first = { id: '1', name: 'First', priceRaw: 100, coinType: 'gold', bagGift: false,
    sourceUrl: 'https://i0.hdslb.com/bfs/live/first.webp' };
  const second = { ...first, id: '2', sourceUrl: 'https://i0.hdslb.com/bfs/live/second.webp' };
  const indexPath = path.join(cache.cacheDir, 'index.json');
  let onLocked;
  const locked = new Promise(resolve => { onLocked = resolve; });
  const rename = fs.promises.rename;
  let attempts = 0;
  t.mock.method(fs.promises, 'rename', async (source, destination) => {
    if (destination === indexPath && ++attempts === 1) {
      onLocked();
      throw Object.assign(new Error('Index temporarily locked'), { code: 'EBUSY' });
    }
    return rename(source, destination);
  });
  const firstWrite = cache.cacheGiftImage(first);
  await locked;
  const [firstPath, secondPath] = await Promise.all([firstWrite, cache.cacheGiftImage(second)]);
  const images = Object.values(JSON.parse(fs.readFileSync(indexPath, 'utf8')).images);
  assert.ok(images.includes(path.posix.basename(firstPath)));
  assert.ok(images.includes(path.posix.basename(secondPath)));
  assert.equal(fs.readdirSync(cache.cacheDir).some(name => name.includes('.tmp-')), false);
});

test('downloads configured server images into a reusable local cache', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-remote-gift-images-'));
  try {
    let calls = 0;
    const cache = createRemoteGiftImageCache({
      dataDir,
      imageBaseUrl: 'https://api.example.test',
      fetch: async (url, options) => {
        calls += 1;
        assert.equal(url, 'https://api.example.test/gift-media/images/a.webp');
        assert.equal(options.redirect, 'error');
        return new Response(webpBytes());
      },
      logger: QUIET_LOGGER,
    });

    const first = await cache.cacheGifts([
      {
        id: '1',
        name: '示例礼物',
        imagePath: 'https://api.example.test/gift-media/images/a.webp',
      },
    ]);
    assert.deepEqual(first[0], {
      id: '1',
      name: '示例礼物',
      imagePath: '/overtime-gift-images/a.webp',
    });
    assert.equal(
      fs.readFileSync(path.join(dataDir, 'cache', 'overtime-gift-images', 'a.webp')).equals(webpBytes()),
      true,
    );

    const second = await cache.cacheGifts([
      {
        id: '1',
        name: '示例礼物',
        imagePath: 'https://api.example.test/gift-media/images/a.webp',
      },
    ]);
    assert.equal(second[0].imagePath, '/overtime-gift-images/a.webp');
    assert.equal(calls, 1);

    fs.writeFileSync(path.join(dataDir, 'cache', 'overtime-gift-images', 'a.webp'), 'not an image');
    assert.equal(cache.getCachedGiftImagePath({ id: '1', imagePath: 'https://api.example.test/gift-media/images/a.webp' }), '');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('downloads trusted Bilibili images with stable id-specific cache names', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-remote-gift-images-bilibili-'));
  try {
    const sourceUrl = 'https://i0.hdslb.com/bfs/live/shared.webp';
    const calls = [];
    const progress = [];
    const cache = createRemoteGiftImageCache({
      dataDir,
      imageBaseUrl: 'https://api.example.test',
      fetch: async (url, options) => {
        calls.push({ url, options });
        return new Response(webpBytes());
      },
      logger: QUIET_LOGGER,
    });

    const result = await cache.cacheGifts(
      [
        { id: '101', name: '同名礼物', sourceUrl },
        { id: '102', name: '同名礼物', sourceUrl },
      ],
      { onProgress: (value) => progress.push(value) },
    );

    assert.deepEqual(
      result.map((gift) => gift.imagePath),
      ['/overtime-gift-images/101-aa0c9beac01c7884.webp', '/overtime-gift-images/102-aa0c9beac01c7884.webp'],
    );
    assert.deepEqual(calls.map((call) => call.url).sort(), [sourceUrl, sourceUrl]);
    assert.equal(calls[0].options.headers.Referer, 'https://live.bilibili.com/');
    assert.equal(calls[0].options.headers['User-Agent'], 'Mozilla/5.0 LIRA/4');
    assert.equal(fs.existsSync(path.join(dataDir, 'cache', 'overtime-gift-images', '101-aa0c9beac01c7884.webp')), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'cache', 'overtime-gift-images', '102-aa0c9beac01c7884.webp')), true);
    assert.deepEqual(
      progress.map((value) => value.completed).sort((a, b) => a - b),
      [1, 2],
    );
    assert.equal(
      progress.every((value) => value.total === 2 && value.available > 0),
      true,
    );

    const reused = await cache.cacheGifts([{ id: '101', name: '同名礼物', sourceUrl }]);
    assert.equal(reused[0].imagePath, result[0].imagePath);
    assert.equal(calls.length, 2);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('stores Bilibili APNG artwork with a locally served PNG extension', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-remote-gift-images-apng-'));
  try {
    const sourceUrl = 'https://s1.hdslb.com/bfs/live/source.vnd.mozilla.apng';
    const calls = [];
    const cache = createRemoteGiftImageCache({
      dataDir,
      imageBaseUrl: 'https://api.example.test',
      fetch: async (url) => {
        calls.push(url);
        return new Response(pngBytes());
      },
      logger: QUIET_LOGGER,
    });

    const result = await cache.cacheGifts([{ id: '34929', name: '整蛊盲盒(test)', sourceUrl }]);

    assert.deepEqual(calls, [sourceUrl]);
    assert.match(result[0].imagePath, /^\/overtime-gift-images\/34929-[a-f0-9]{16}\.png$/);
    assert.equal(
      fs.existsSync(path.join(dataDir, 'cache', 'overtime-gift-images', path.posix.basename(result[0].imagePath))),
      true,
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('does not request images from an untrusted Bilibili host', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-remote-gift-images-untrusted-bilibili-'));
  try {
    let calls = 0;
    const cache = createRemoteGiftImageCache({
      dataDir,
      imageBaseUrl: 'https://api.example.test',
      fetch: async () => {
        calls += 1;
        return new Response(webpBytes());
      },
      logger: QUIET_LOGGER,
    });
    const result = await cache.cacheGifts([
      {
        id: '103',
        name: '非法来源图片',
        sourceUrl: 'https://evil.example/bfs/live/blocked.webp',
      },
    ]);
    assert.equal(result[0].imagePath, '');
    assert.equal(calls, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('does not transfer Bilibili failures to the server image endpoint', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-remote-gift-images-fallback-'));
  try {
    const calls = [];
    const cache = createRemoteGiftImageCache({
      dataDir,
      imageBaseUrl: 'https://api.example.test',
      fetch: async (url) => {
        calls.push(url);
        if (url.startsWith('https://i0.hdslb.com/')) return new Response('unavailable', { status: 503 });
        return new Response(webpBytes());
      },
      logger: QUIET_LOGGER,
    });
    const result = await cache.cacheGifts([
      {
        id: '104',
        name: '回退礼物',
        sourceUrl: 'https://i0.hdslb.com/bfs/live/missing.webp',
        imagePath: 'https://api.example.test/gift-media/images/fallback.webp',
      },
    ]);
    assert.equal(result[0].imagePath, '');
    assert.deepEqual(calls, ['https://i0.hdslb.com/bfs/live/missing.webp']);
    assert.equal(
      cache.getCachedGiftImagePath({
        id: '104',
        name: '回退礼物',
        sourceUrl: 'https://i0.hdslb.com/bfs/live/missing.webp',
        imagePath: 'https://api.example.test/gift-media/images/fallback.webp',
      }),
      '',
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('revisions replace only changed images and keep previous artwork across offline restarts', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-gift-image-revision-'));
  try {
    const calls = [];
    let offline = false;
    const options = {
      dataDir,
      imageBaseUrl: 'https://api.example.test',
      logger: QUIET_LOGGER,
      fetch: async (url) => {
        calls.push(url);
        if (offline) throw new Error('offline');
        return new Response(webpBytes());
      },
    };
    const original = {
      id: '105',
      name: '礼物',
      priceRaw: 100,
      coinType: 'gold',
      bagGift: false,
      sourceUrl: 'https://i0.hdslb.com/bfs/live/same.webp',
      imagePath: 'https://api.example.test/gift-media/images/revision-1.webp',
    };
    const unchanged = { ...original, id: '106' };
    const revised = {
      ...original,
      imagePath: 'https://api.example.test/gift-media/images/revision-2.webp',
    };
    let cache = createRemoteGiftImageCache(options);
    const before = await cache.cacheGifts([original, unchanged]);
    assert.equal(cache.isGiftImageCurrent(original), true);
    assert.equal(cache.isGiftImageCurrent(revised), false);

    offline = true;
    cache = createRemoteGiftImageCache(options);
    assert.equal(cache.getCachedGiftImagePath(revised), before[0].imagePath);
    const failed = await cache.cacheGifts([revised, unchanged]);
    assert.equal(failed[0].imagePath, before[0].imagePath);
    assert.equal(cache.isGiftImageCurrent(revised), false);
    assert.equal(calls.length, 3);

    offline = false;
    const updated = await cache.cacheGifts([revised, unchanged]);
    assert.notEqual(updated[0].imagePath, before[0].imagePath);
    assert.equal(updated[1].imagePath, before[1].imagePath);
    assert.equal(cache.isGiftImageCurrent(revised), true);
    assert.equal(calls.length, 4);
    assert.equal(
      calls.every((url) => url.startsWith('https://i0.hdslb.com/')),
      true,
    );

    cache = createRemoteGiftImageCache(options);
    assert.equal(cache.getCachedGiftImagePath(revised), updated[0].imagePath);
    await cache.cacheGifts([revised, unchanged]);
    assert.equal(calls.length, 4);
    fs.unlinkSync(path.join(cache.cacheDir, path.posix.basename(updated[0].imagePath)));
    assert.equal(cache.isGiftImageCurrent(revised), false);
    await cache.cacheGifts([revised]);
    assert.equal(calls.length, 5);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('ignores unsafe persisted last-good image mappings', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-gift-image-index-'));
  try {
    const cacheDir = path.join(dataDir, 'cache', 'overtime-gift-images');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'outside.webp'), webpBytes());
    fs.writeFileSync(
      path.join(cacheDir, 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        images: { 107: '../outside.webp', 108: 'bad.svg' },
      }),
    );
    const cache = createRemoteGiftImageCache({
      dataDir,
      imageBaseUrl: 'https://api.example.test',
      logger: QUIET_LOGGER,
    });
    assert.equal(cache.getCachedGiftImagePath({ id: '107' }), '');
    assert.equal(cache.getCachedGiftImagePath({ id: '108' }), '');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('rejects untrusted paths and invalid image bytes per gift', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-remote-gift-images-invalid-'));
  try {
    let insecureCalls = 0;
    for (const origin of ['http://127.0.0.1:13000', 'https://127.0.0.1', 'https://localhost', 'https://[::1]']) {
      const insecureCache = createRemoteGiftImageCache({
        dataDir,
        imageBaseUrl: origin,
        fetch: async () => {
          insecureCalls += 1;
          return new Response(webpBytes());
        },
      });
      const insecureResult = await insecureCache.cacheGifts([
        {
          id: 'untrusted-origin',
          name: '非法来源图片',
          imagePath: `${origin}/gift-media/images/insecure.webp`,
        },
      ]);
      assert.equal(insecureResult[0].imagePath, '');
    }
    assert.equal(insecureCalls, 0);
    let calls = 0;
    const cache = createRemoteGiftImageCache({
      dataDir,
      imageBaseUrl: 'https://api.example.test',
      fetch: async () => {
        calls += 1;
        return new Response(Buffer.from('not an image'));
      },
      logger: QUIET_LOGGER,
    });
    const result = await cache.cacheGifts([
      {
        id: '1',
        name: '外站',
        imagePath: 'https://evil.example/gift-media/images/a.webp',
      },
      {
        id: '2',
        name: '路径',
        imagePath: 'https://api.example.test/gift-media/images/../a.webp',
      },
      {
        id: '3',
        name: '错误签名',
        imagePath: 'https://api.example.test/gift-media/images/b.webp',
      },
    ]);
    assert.deepEqual(
      result.map((gift) => gift.imagePath),
      ['', '', ''],
    );
    assert.equal(calls, 1);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('limits concurrent image downloads and enforces the size ceiling', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-remote-gift-images-limit-'));
  try {
    let active = 0;
    let peak = 0;
    const cache = createRemoteGiftImageCache({
      dataDir,
      imageBaseUrl: 'https://api.example.test',
      concurrency: 2,
      fetch: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active -= 1;
        return new Response(webpBytes());
      },
      logger: QUIET_LOGGER,
    });
    const gifts = Array.from({ length: 5 }, (_, index) => ({
      id: String(index + 1),
      name: `礼物${index + 1}`,
      imagePath: `https://api.example.test/gift-media/images/${index + 1}.webp`,
    }));
    const result = await cache.cacheGifts(gifts);
    assert.equal(peak <= 2, true);
    assert.equal(
      result.every((gift) => gift.imagePath),
      true,
    );
    assert.equal(MAX_IMAGE_BYTES, 5 * 1024 * 1024);

    const oversizedCache = createRemoteGiftImageCache({
      dataDir,
      imageBaseUrl: 'https://api.example.test',
      fetch: async () => new Response(Buffer.alloc(MAX_IMAGE_BYTES + 1)),
      logger: QUIET_LOGGER,
    });
    const oversized = await oversizedCache.cacheGifts([
      {
        id: 'oversized',
        name: '超限礼物',
        imagePath: 'https://api.example.test/gift-media/images/oversized.webp',
      },
    ]);
    assert.equal(oversized[0].imagePath, '');
    assert.equal(fs.existsSync(path.join(dataDir, 'cache', 'overtime-gift-images', 'oversized.webp')), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('same-ID image failures reuse only that identity across restart', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-variant-images-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let fail = false;
  const options = {
    dataDir,
    imageBaseUrl: 'https://api.example.test',
    logger: QUIET_LOGGER,
    fetch: async () => (fail ? new Response('', { status: 503 }) : new Response(webpBytes())),
  };
  let cache = createRemoteGiftImageCache(options);
  const old = {
    id: '34832',
    name: '旧礼物',
    variantId: `gv_${'a'.repeat(64)}`,
    sourceUrl: 'https://i0.hdslb.com/bfs/live/old.webp',
  };
  const oldImage = (await cache.cacheGifts([old]))[0].imagePath;
  assert.ok(oldImage);
  fail = true;
  cache = createRemoteGiftImageCache(options);
  const update = {
    ...old,
    sourceUrl: 'https://i0.hdslb.com/bfs/live/updated.webp',
  };
  const reused = {
    ...update,
    name: '新礼物',
    variantId: `gv_${'b'.repeat(64)}`,
  };
  const results = await cache.cacheGifts([update, reused]);
  assert.equal(results[0].imagePath, oldImage);
  assert.equal(results[1].imagePath, '');
  assert.equal(
    cache.getCachedGiftImagePath({
      ...old,
      ...reused,
      sourceUrl: old.sourceUrl,
    }),
    '',
  );
});

function pngBytes() {
  return Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
}

test('partial image bytes cannot replace the last good gift artwork or suppress a later download', async t => {
  let requests = 0;
  const bytes = Buffer.concat([webpBytes(), Buffer.alloc(64)]);
  const cache = createRemoteGiftImageCache({
    dataDir: createScratchDirectory('gift-image-partial-', t), logger: QUIET_LOGGER,
    fetch: async () => ++requests === 2
      ? new Response(bytes.subarray(0, 12), { status: 206, headers: { 'content-range': `bytes 0-11/${bytes.length}` } })
      : new Response(bytes),
  });
  t.after(() => cache.dispose());
  const gift = { id: '1', name: 'gift', variantId: `gv_${'a'.repeat(64)}`, sourceUrl: 'https://i0.hdslb.com/old.webp' };
  const updated = { ...gift, sourceUrl: 'https://i0.hdslb.com/new.webp' };
  const previous = await cache.cacheGiftImage(gift);
  assert.ok(previous);
  assert.equal(await cache.cacheGiftImage(updated), previous);
  assert.equal(cache.isGiftImageCurrent(updated), false);
  const repaired = await cache.cacheGiftImage(updated);
  assert.notEqual(repaired, previous);
  assert.deepEqual(await fs.promises.readFile(path.join(cache.cacheDir, path.posix.basename(repaired))), bytes);
  assert.equal(requests, 3);
});

test('disposing the image cache aborts active downloads and does not start queued requests', async t => {
  const { createScratchDirectory } = require('../helpers/scratch-directory');
  const dataDir = createScratchDirectory('gift-image-stop-', t);
  let calls = 0, started;
  const active = new Promise(resolve => { started = resolve; });
  const cache = createRemoteGiftImageCache({ dataDir, concurrency: 1, logger: QUIET_LOGGER,
    fetch: async (_url, { signal }) => { calls++; started(); return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }); } });
  const downloads = ['first', 'second'].map(name => cache.cacheSourceImage(`https://i0.hdslb.com/bfs/live/${name}.png`));
  await active;
  await cache.dispose();
  assert.deepEqual(await Promise.all(downloads), ['', '']);
  assert.equal(calls, 1);
  assert.deepEqual(fs.readdirSync(cache.cacheDir), []);
});
