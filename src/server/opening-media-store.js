// 本地开播媒体的文件存取；不负责 HTTP 或设置提交。
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AUDIO_EXTENSIONS, CHARACTER_EXTENSIONS, BUNNY_MEDIA_EXTENSIONS } = require('./opening-contract');
const { isOwnedDirectory } = require('../shared/file-retention');

const OPENING_MUSIC_DIR_NAME = 'opening-music';
const OPENING_CHARACTER_DIR_NAME = 'opening-character';

function getMusicDir(dataDir) {
  return path.join(path.resolve(String(dataDir || '')), OPENING_MUSIC_DIR_NAME);
}

function getCharacterDir(dataDir) {
  return path.join(path.resolve(String(dataDir || '')), OPENING_CHARACTER_DIR_NAME);
}

function normalizeStoredFileName(value) {
  const fileName = path.basename(String(value || ''));
  if (fileName !== String(value || '') || !AUDIO_EXTENSIONS.has(path.extname(fileName).toLowerCase())) return '';
  return fileName;
}

function normalizeStoredCharacterFileName(value, kind = 'character') {
  const fileName = path.basename(String(value || ''));
  const extensions = kind === 'bunny' ? BUNNY_MEDIA_EXTENSIONS : CHARACTER_EXTENSIONS;
  if (fileName !== String(value || '') || /[:/\\\x00-\x1f]/.test(fileName) || !extensions.has(path.extname(fileName).toLowerCase())) return '';
  return fileName;
}

function musicFileExists(dataDir, fileName) {
  return Boolean(dataDir && fileName && fs.existsSync(path.join(getMusicDir(dataDir), fileName)));
}

function characterFileExists(dataDir, fileName) {
  if (!dataDir || !fileName) return false;
  const directory = getCharacterDir(dataDir);
  return Boolean(isOwnedDirectory(dataDir, directory)
    && fs.lstatSync(path.join(directory, fileName), { throwIfNoEntry: false })?.isFile());
}

function saveOpeningMediaFile(dataDir, kind, upload) {
  const directory = kind === 'music' ? getMusicDir(dataDir) : getCharacterDir(dataDir);
  if (kind === 'bunny' && (!dataDir || !isOwnedDirectory(dataDir, dataDir))) {
    const message = '素材目录尚未准备完成。';
    throw Object.assign(new Error(message), { statusCode: 503, publicMessage: message });
  }
  fs.mkdirSync(directory, { recursive: true });
  if (kind === 'bunny' && !isOwnedDirectory(dataDir, directory)) throw Object.assign(new Error('开播素材目录无效。'), { statusCode: 400 });
  const prefix = kind === 'music' ? 'opening' : 'opening-character';
  const fileName = `${prefix}-${Date.now()}-${crypto.randomUUID()}${upload.extension}`;
  const filePath = path.join(directory, fileName);
  const tempPath = `${filePath}.tmp`;
  try {
    fs.writeFileSync(tempPath, upload.content, { flag: 'wx' });
    fs.renameSync(tempPath, filePath);
    return fileName;
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch (cleanupError) {
      void cleanupError;
    }
    throw error;
  }
}

function removeOpeningMediaFile(dataDir, kind, fileName) {
  const directory = kind === 'music' ? getMusicDir(dataDir) : getCharacterDir(dataDir);
  const normalized = kind === 'music' ? normalizeStoredFileName(fileName) : normalizeStoredCharacterFileName(fileName, kind);
  if (normalized) fs.rmSync(path.join(directory, normalized), { force: true });
}

module.exports = {
  getMusicDir,
  getCharacterDir,
  normalizeStoredFileName,
  normalizeStoredCharacterFileName,
  musicFileExists,
  characterFileExists,
  saveOpeningMediaFile,
  removeOpeningMediaFile,
};
