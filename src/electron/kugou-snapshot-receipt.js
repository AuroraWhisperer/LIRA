'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');

// This origin exists only in this workspace's Chromium jar. It is never loaded or sent to KuGou.
const url = 'https://lira-music-session.invalid/';
const name = 'lira_kugou_snapshot';

function snapshotDigest(snapshotPath) {
  return createHash('sha256').update(fs.readFileSync(snapshotPath)).digest('hex');
}

async function revokeReceipt(session) {
  // A failed flush may leave the in-memory jar empty while the disk still holds the last receipt.
  await session.cookies.remove(url, name);
  await session.cookies.flushStore();
}

async function issueReceipt(session, snapshotPath) {
  await session.cookies.set({
    url, name, value: snapshotDigest(snapshotPath), path: '/', httpOnly: true, secure: true, sameSite: 'strict',
    expirationDate: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60,
  });
  await session.cookies.flushStore();
}

async function matchingReceiptDigest(session, snapshotPath) {
  const receipts = await session.cookies.get({ url, name });
  if (receipts.length !== 1 || receipts[0].name !== name) return null;
  const digest = snapshotDigest(snapshotPath);
  return receipts[0].value === digest ? digest : null;
}

module.exports = { revokeReceipt, issueReceipt, matchingReceiptDigest };
