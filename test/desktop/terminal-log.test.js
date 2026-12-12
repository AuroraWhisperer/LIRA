'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const util = require('node:util');
const { createScratchDirectory } = require('../helpers/scratch-directory');
const { installTerminalLog } = require('../../src/electron/terminal-log');

test('console and file receive the same redacted formatted message', (t) => {
  const directory = createScratchDirectory('lira-console-redact-', t);
  const output = [];
  for (const method of ['info', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => output.push(util.format(...args)));
  }
  const restore = installTerminalLog(path.join(directory, 'terminal.log'));
  t.after(restore);
  console.warn('Authorization: %s', 'Bearer fake-format-secret');
  const details = { accessToken: 'fake-object-secret', reason: 'useful diagnosis' };
  console.error('Request failed %o', details);
  console.info('[Bilibili][Diagnostic] /api/test?token=fake-info-secret');
  console.info('ordinary /api/test?token=fake-unpersisted-secret');
  const error = new Error('/api/test?token=fake-stack-secret');
  console.error(error);
  const persisted = fs.readFileSync(path.join(directory, 'terminal.log'), 'utf8') +
    fs.readFileSync(path.join(directory, 'errors', 'terminal.log'), 'utf8');
  for (const channel of [output.join('\n'), persisted]) {
    assert.doesNotMatch(channel, /fake-(?:format|object|info|unpersisted|stack)-secret/);
    assert.match(channel, /\[REDACTED\]/);
    assert.match(channel, /useful diagnosis/);
  }
  assert.doesNotMatch(persisted, /ordinary/);
  assert.equal(details.accessToken, 'fake-object-secret', 'logging must not mutate caller data');
});

test('redaction or disk failures never fall back to raw console arguments', (t) => {
  const directory = createScratchDirectory('lira-log-fallback-', t);
  const output = [];
  t.mock.method(console, 'error', (...args) => output.push(util.format(...args)));
  fs.mkdirSync(path.join(directory, 'errors', 'terminal.log'), { recursive: true });
  const restore = installTerminalLog(path.join(directory, 'terminal.log')); // Cannot append over a directory.
  t.after(restore);
  console.error('Authorization: Bearer fake-disk-secret');
  const cyclic = { token: 'fake-cycle-secret' };
  cyclic.self = cyclic;
  assert.doesNotThrow(() => console.error(cyclic));
  assert.doesNotMatch(output.join('\n'), /fake-(?:disk|cycle)-secret/);
  assert.match(output.join('\n'), /\[REDACTED\]/);
});

test('preserves prior content and excludes ordinary info/debug output', (t) => {
  const directory = createScratchDirectory('song-plugin-terminal-log-', t);
  for (const method of ['log', 'info', 'debug', 'warn', 'error']) t.mock.method(console, method, () => {});
  const filePath = path.join(directory, 'terminal.log');
  fs.writeFileSync(filePath, 'old session\n', 'utf8');
  t.after(installTerminalLog(filePath, { runId: 'run-test' }));
  console.log('hello %s', 'world');
  console.info({ ready: true });
  console.debug('debug line');
  console.warn('warning line');
  console.error('error line');
  const content = fs.readFileSync(filePath, 'utf8') + fs.readFileSync(path.join(directory, 'errors', 'terminal.log'), 'utf8');
  assert.ok(content.startsWith('old session\n'));
  assert.match(content, /warning line[^]*error line/);
  assert.doesNotMatch(content, /hello world|ready|debug line/);
});

test('persists selected Bilibili diagnostics and restores the info console', (t) => {
  const directory = createScratchDirectory('lira-diagnostics-', t);
  const filePath = path.join(directory, 'terminal.log');
  t.mock.method(console, 'info', () => {});
  const originalInfo = console.info;
  const restore = installTerminalLog(filePath, { runId: 'diagnostic-test' });
  t.after(restore);
  console.info('ordinary info');
  console.info('[Bilibili][Diagnostic] auth-result code=0');
  console.info('[Bilibili][Diagnostic] Authorization: Bearer synthetic-secret');
  const content = fs.readFileSync(filePath, 'utf8');
  assert.match(content, /terminal:info.*auth-result code=0/);
  assert.match(content, /\[REDACTED\]/);
  assert.doesNotMatch(content, /ordinary info|synthetic-secret/);
  restore();
  assert.equal(console.info, originalInfo);
});

test('bounds multibyte terminal errors after final UTF-8 encoding', (t) => {
  const directory = createScratchDirectory('song-plugin-terminal-log-', t);
  const filePath = path.join(directory, 'terminal.log');
  t.mock.method(console, 'error', () => {});
  t.after(installTerminalLog(filePath, { runId: 'run-test' }));
  console.error('错'.repeat(10000));
  const content = fs.readFileSync(path.join(directory, 'errors', 'terminal.log'), 'utf8');
  assert.ok(Buffer.byteLength(content, 'utf8') <= 16 * 1024);
  assert.match(content, /\[truncated\]/);
});
