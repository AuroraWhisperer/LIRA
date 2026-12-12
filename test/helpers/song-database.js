'use strict';

const { getMigrationPlan } = require('../../src/storage/database-migrations');
const schema = require('../../src/storage/schema');

function createTestSongStore(t) {
  const { DatabaseSync } = require('node:sqlite');
  const { createSongStore } = require('../../src/storage/song-store');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(schema.SONG_SCHEMA);
  return createSongStore(db);
}

function migrateTestSongDb(db) {
  const { key, steps } = getMigrationPlan().find(plan => plan.name === 'songDb');
  db.exec(schema.SONG_TABLE_SCHEMA);
  // Historical fixtures replace this runner while building a pre-upgrade database.
  schema.runMigrations(db, key, steps);
  db.exec(schema.SONG_INDEX_SCHEMA);
}

module.exports = { createTestSongStore, migrateTestSongDb };
