'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createRemoteLicenseClient } = require('../../src/electron/license/remote-license-client');

const MIB = 1024 * 1024;
const MAX_SONG_BYTES = 8 * MIB;

function oversizedStream(status = 200) {
  const chunk = new Uint8Array(64 * 1024);
  const reader = {
    reads: 0,
    async read() { this.reads++; return { done: false, value: chunk }; },
    async cancel() { this.cancelled = true; },
    releaseLock() { this.released = true; },
  };
  const client = createRemoteLicenseClient({
    baseUrl: 'https://api.example.test',
    fetchImpl: async () => ({
      status, ok: status === 200, headers: new Headers({ 'retry-after': '21' }),
      body: { getReader: () => reader },
      text: () => assert.fail('must not use the unbounded text reader'),
    }),
  });
  function assertStopped(maxBytes) {
    assert.equal(reader.reads, maxBytes / chunk.byteLength + 1);
    assert.equal(reader.cancelled, true);
    assert.equal(reader.released, true);
  }
  return { client, assertStopped };
}

for (const { label, request, maxBytes, retryable } of [
  { label: 'activation', request: client => client.activate({}), maxBytes: MIB, retryable: true },
  { label: 'gift recovery', request: client => client.getGiftEvents(0, 200, 'fixture'), maxBytes: 512 * 1024, retryable: true },
  { label: 'song snapshot', request: client => client.getCloudSongs('fixture'), maxBytes: MAX_SONG_BYTES, retryable: false },
]) {
  test(`${label} cancels over-budget reads and applies its retry policy`, async () => {
    const { client, assertStopped } = oversizedStream();
    await assert.rejects(request(client), { code: 'RESPONSE_TOO_LARGE', status: 200, retryable });
    assertStopped(maxBytes);
  });
}

test('ordinary JSON accepts the exact 1 MiB UTF-8 boundary', async () => {
  const payload = { title: '歌曲😀', padding: '' };
  payload.padding = 'x'.repeat(MIB - Buffer.byteLength(JSON.stringify(payload)));
  const client = createRemoteLicenseClient({
    baseUrl: 'https://api.example.test',
    fetchImpl: async () => Response.json(payload),
  });
  assert.deepEqual(await client.activate({}), payload);
});

test('oversized error responses preserve status, retry policy and retry-after metadata', async () => {
  for (const status of [401, 429, 503]) {
    let cancelled = false;
    let chunks = 0;
    const client = createRemoteLicenseClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              if (chunks++ === 3) controller.close();
              else controller.enqueue(new Uint8Array(1024 * 1024 + 1));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status, headers: { 'retry-after': '12' } },
        ),
    });
    await assert.rejects(client.profile('fixture'), {
      code: 'RESPONSE_TOO_LARGE',
      status,
      retryable: status !== 401,
      retryAfterMs: 12000,
    });
    assert.equal(cancelled, true);
  }
});

test('SSE error responses cancel at their existing 64 KiB budget and retain the HTTP fallback', async () => {
  const { client, assertStopped } = oversizedStream(503);
  await assert.rejects(client.watchCloudStateChanges('fixture'), {
    code: 'HTTP_503',
    status: 503,
    retryable: true,
    retryAfterMs: 21000,
  });
  assertStopped(64 * 1024);
});

test('song snapshots accept the exact 8 MiB UTF-8 boundary but not one byte more', async () => {
  const payload = { songs: [{ title: '歌曲\u0000"\\', note: '' }], initialized: true, revision: 1, updatedAt: null };
  payload.songs[0].note = 'x'.repeat(MAX_SONG_BYTES - Buffer.byteLength(JSON.stringify(payload)));
  let body = JSON.stringify(payload);
  assert.equal(Buffer.byteLength(body), MAX_SONG_BYTES);
  const client = createRemoteLicenseClient({
    baseUrl: 'https://api.example.test',
    fetchImpl: async () => new Response(body),
  });
  assert.deepEqual(await client.getCloudSongs('synthetic-token'), payload);
  body += ' ';
  await assert.rejects(client.getCloudSongs('synthetic-token'), {
    code: 'RESPONSE_TOO_LARGE',
    retryable: false,
  });
});

test('song transport checks UTF-8 byte length for text-only injected responses', async () => {
  const body = JSON.stringify({ songs: [{ title: '曲'.repeat(3 * 1024 * 1024) }] });
  assert.ok(body.length < MAX_SONG_BYTES);
  assert.ok(Buffer.byteLength(body) > MAX_SONG_BYTES);
  const client = createRemoteLicenseClient({
    baseUrl: 'https://api.example.test',
    fetchImpl: async () => ({ status: 200, ok: true, text: async () => body }),
  });
  await assert.rejects(client.getCloudSongs('synthetic-token'), {
    code: 'RESPONSE_TOO_LARGE',
    retryable: false,
  });
});
