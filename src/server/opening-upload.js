// 两个开播 HTTP 入口共享的 multipart 解析与上传格式校验。
'use strict';

const path = require('node:path');
const { readRawBody, sendJson } = require('./http-utils');
const { beginOpeningMediaUpload, saveOpeningMedia } = require('./opening-service');
const { AUDIO_EXTENSIONS, CHARACTER_EXTENSIONS, BUNNY_MEDIA_EXTENSIONS, MAX_UPLOAD_BYTES,
  MAX_CHARACTER_UPLOAD_BYTES, cleanOpeningText } = require('./opening-contract');

const MULTIPART_OVERHEAD = 64 * 1024;
const BUNNY_UPLOAD_EXTENSIONS = new Set([...BUNNY_MEDIA_EXTENSIONS, '.apng', '.m4v']);
const EXTENSION_ALIASES = { '.jpeg': '.jpg', '.apng': '.png', '.m4v': '.mp4' };
const OPENING_UPLOAD_ERRORS = {
  music: '请选择 MP3、OGG、WAV 等音频文件。',
  character: '请选择有效的 PNG、JPG 或 WebP 图片（最大 16 MB）。',
  bunny: '请选择 PNG、APNG、JPEG、GIF、WebP、AVIF 图片或 MP4、WebM 视频。',
};

async function handleOpeningUpload(context, req, res, slot, authorize) {
  const revision = beginOpeningMediaUpload(context, slot);
  const upload = slot.kind === 'music' ? await readMultipartAudio(req) : await readMultipartCharacter(req, slot.kind === 'bunny');
  authorize?.();
  if (!upload) return sendJson(res, 400, { ok: false, error: OPENING_UPLOAD_ERRORS[slot.kind] });
  const data = saveOpeningMedia(context, slot, upload, revision);
  if (!data) return sendJson(res, 409, { ok: false, error: '此上传已被同一素材位的后续操作取代。' });
  sendJson(res, 200, { ok: true, data });
}

async function readMultipartAudio(req) {
  return readMultipartFile(req, MAX_UPLOAD_BYTES, AUDIO_EXTENSIONS, '上传音乐');
}

async function readMultipartCharacter(req, bunny) {
  const upload = await readMultipartFile(req, (bunny ? MAX_UPLOAD_BYTES : MAX_CHARACTER_UPLOAD_BYTES) + MULTIPART_OVERHEAD,
    bunny ? BUNNY_UPLOAD_EXTENSIONS : CHARACTER_EXTENSIONS, '上传素材');
  if (!upload) return null;
  const expectedExtension = EXTENSION_ALIASES[upload.extension] || upload.extension;
  const video = expectedExtension === '.mp4' || expectedExtension === '.webm';
  if (upload.content.length > (video ? MAX_UPLOAD_BYTES : MAX_CHARACTER_UPLOAD_BYTES)) {
    if (!bunny) return null;
    throw Object.assign(new Error('图片最大 16 MiB，视频最大 64 MiB。'), { statusCode: 413, code: 'REQUEST_BODY_TOO_LARGE' });
  }
  const detectedExtension = detectCharacterExtension(upload.content) || (bunny && detectBunnyExtension(upload.content));
  if (!detectedExtension || detectedExtension !== expectedExtension) return null;
  return { ...upload, extension: detectedExtension };
}

function detectBunnyExtension(content) {
  if (['GIF87a', 'GIF89a'].includes(content.toString('latin1', 0, 6))) return '.gif';
  if (content.length >= 4 && content.readUInt32BE(0) === 0x1a45dfa3
    && content.subarray(4, 4096).includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]))) return '.webm';
  if (content.length < 16 || content.toString('latin1', 4, 8) !== 'ftyp') return '';
  const size = content.readUInt32BE(0);
  if (size < 16 || size > content.length || size % 4 !== 0) return '';
  const major = content.toString('latin1', 8, 12);
  let mp4 = false;
  for (let offset = 8; offset + 4 <= Math.min(size, 4096); offset += 4) {
    if (offset === 12) continue; // Minor version between the major and compatible brands.
    const brand = content.toString('latin1', offset, offset + 4);
    if (brand === 'avif' || brand === 'avis') return '.avif';
    if (/^(?:mp4[12]|iso[m2-9]|avc1|M4V[ HP])$/.test(brand)) mp4 = true;
  }
  return mp4 && !/^(?:M4A |qt  |hei.|mif.|msf.)$/.test(major) ? '.mp4' : '';
}

function detectCharacterExtension(content) {
  if (
    content.length >= 8 &&
    content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return '.png';
  if (content.length >= 3 && content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff) return '.jpg';
  if (
    content.length >= 12 &&
    content.subarray(0, 4).toString('ascii') === 'RIFF' &&
    content.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return '.webp';
  return '';
}

async function readMultipartFile(req, maxBytes, extensions, fallbackName) {
  const header = String(req.headers['content-type'] || '');
  const boundaryMatch = header.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!boundaryMatch) return null;
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const body = await readRawBody(req, maxBytes);
  const marker = Buffer.from(`--${boundary}`);
  const firstBoundary = body.indexOf(marker);
  if (firstBoundary < 0) return null;
  const headerStart = firstBoundary + marker.length + 2;
  const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), headerStart);
  if (headerEnd < 0) return null;
  const headers = body.subarray(headerStart, headerEnd).toString('latin1');
  const disposition = headers.match(/content-disposition:[^\r\n]*/i)?.[0] || '';
  const fieldName = disposition.match(/name="([^"]*)"/i)?.[1] || '';
  const rawName = disposition.match(/filename="([^"]*)"/i)?.[1] || '';
  if (fieldName !== 'file' || !rawName) return null;
  const decodedName = Buffer.from(rawName, 'latin1').toString('utf8');
  const name = path
    .basename(decodedName)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  const extension = path.extname(name).toLowerCase();
  if (!name || !extensions.has(extension)) return null;
  const contentStart = headerEnd + 4;
  const contentEnd = body.indexOf(Buffer.from(`\r\n--${boundary}`), contentStart);
  if (contentEnd < 0) return null;
  const content = body.subarray(contentStart, contentEnd);
  if (content.length === 0) return null;
  return {
    content,
    extension,
    name: cleanOpeningText(name, 160) || `${fallbackName}${extension}`,
  };
}

module.exports = { handleOpeningUpload };
