'use strict';

const { getInitial } = require('../shared/utils');

function applySongInitials(db, songs, onlyOldH) {
  const update = db.prepare('UPDATE main.songs SET name_pinyin = ?, name_initial = ? WHERE id = ?');
  let changed = 0;
  for (const song of songs) {
    const initial = getInitial(song.name);
    if (onlyOldH && (initial !== 'H' || (song.name_initial !== 'G' && song.name_pinyin !== 'G'))) continue;
    if (song.name_pinyin !== initial || song.name_initial !== initial) {
      changed += Number(update.run(initial, initial, song.id).changes);
    }
  }
  return changed;
}

function correctSongInitials(db, songs) {
  return applySongInitials(db, songs ?? db.prepare('SELECT id, name, name_pinyin, name_initial FROM main.songs').all(), false);
}

function correctHInitials(db, songs) {
  const candidates = songs ?? db.prepare(`SELECT id, name, name_pinyin, name_initial FROM main.songs
    WHERE name_initial = 'G' OR name_pinyin = 'G'`).all();
  return applySongInitials(db, candidates, true);
}

module.exports = { correctSongInitials, correctHInitials };
