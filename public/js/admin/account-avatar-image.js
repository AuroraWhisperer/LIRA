'use strict';

import { ACCOUNT_AVATAR_EDGE, isAccountAvatar, readAvatarWebpSize } from '../shared/account-avatar.js';

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_SOURCE_PIXELS = 16 * 1024 * 1024;
const FORMAT_ERROR = '图片无法读取，请选择有效的 PNG、JPEG 或 WebP 文件。';

function readSourceSize(view) {
  if (view.byteLength >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(12) === 0x49484452) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return readAvatarWebpSize(view);
  // Walk JPEG segments up to the first frame header, without decoding scan data.
  let offset = 2;
  while (offset + 4 <= view.byteLength && view.getUint8(offset++) === 0xff) {
    while (offset < view.byteLength && view.getUint8(offset) === 0xff) offset++;
    if (offset + 3 > view.byteLength) break;
    const marker = view.getUint8(offset++);
    if (marker === 0xda || marker === 0xd9) break;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > view.byteLength) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
      return { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) };
    }
    offset += length;
  }
  return null;
}

function checkSize(size) {
  if (!size?.width || !size.height) throw new Error(FORMAT_ERROR);
  if (Math.max(size.width, size.height) > 8192 || size.width * size.height > MAX_SOURCE_PIXELS) {
    throw new Error('请先缩小图片：长边最多 8192 像素，总像素最多 1677 万。');
  }
}

export async function prepareAccountAvatar(file) {
  if (!file.size || file.size > MAX_SOURCE_BYTES) throw new Error('请选择 8 MB 以内的非空图片。');
  const bytes = await file.arrayBuffer().catch(() => { throw new Error('图片读取失败，请重新选择文件。'); });
  checkSize(readSourceSize(new DataView(bytes)));
  let bitmap;
  try {
    bitmap = await window.createImageBitmap(file);
  } catch {
    throw new Error(FORMAT_ERROR);
  }
  try {
    checkSize(bitmap);
    const side = Math.min(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = ACCOUNT_AVATAR_EDGE;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法生成头像预览，请重新打开设置后重试。');
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side,
      0, 0, canvas.width, canvas.height);
    for (const quality of [0.84, 0.6]) {
      const thumbnail = canvas.toDataURL('image/webp', quality);
      if (isAccountAvatar(thumbnail)) return thumbnail;
    }
    throw new Error('头像压缩后仍然过大，请换一张图片。');
  } finally {
    bitmap.close();
  }
}
