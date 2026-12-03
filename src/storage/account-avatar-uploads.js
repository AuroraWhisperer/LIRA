'use strict';

const { isAccountAvatarUpload } = require('../shared/account-avatar');

function rememberAccountAvatarUpload(db, avatar) {
  if (!isAccountAvatarUpload(avatar)) return;
  db.prepare('INSERT INTO account_avatar_uploads (thumbnail) VALUES (?) ON CONFLICT(thumbnail) DO NOTHING').run(avatar);
}

function migrateAccountAvatarUploads(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS account_avatar_uploads (
    id INTEGER PRIMARY KEY,
    thumbnail TEXT NOT NULL UNIQUE
  )`);
  const current = db.prepare("SELECT value FROM settings WHERE key = 'accountAvatar'").get();
  rememberAccountAvatarUpload(db, current?.value);
}

function listAccountAvatarUploads(db) {
  return db.prepare('SELECT id, thumbnail FROM account_avatar_uploads ORDER BY id DESC').all();
}

module.exports = { listAccountAvatarUploads, migrateAccountAvatarUploads, rememberAccountAvatarUpload };
