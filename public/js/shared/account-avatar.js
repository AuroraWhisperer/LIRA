'use strict';

export const DEFAULT_ACCOUNT_AVATAR = 'fox';
export const ACCOUNT_AVATAR_PRESETS = Object.freeze({
  fox: '狐狸', cat: '猫咪', panda: '熊猫', otter: '水獭', rabbit: '兔子',
  penguin: '企鹅', bear: '小熊', dog: '小狗', owl: '猫头鹰', koala: '考拉',
});
export const ACCOUNT_AVATAR_EDGE = 128;
const MAX_STORED_LENGTH = 32 * 1024; // Includes the data URL prefix and base64 overhead.
const WEBP_PREFIX = 'data:image/webp;base64,';

// The file picker reads this header before allocating a bitmap. The settings
// service also checks it before admitting a thumbnail into the account store.
export function readAvatarWebpSize(view) {
  if (view.byteLength < 20 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57454250 ||
    view.getUint32(4, true) + 8 !== view.byteLength) return null;
  let canvas;
  for (let offset = 12; offset + 8 <= view.byteLength;) {
    const kind = view.getUint32(offset);
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    offset = start + length + (length % 2);
    if (offset > view.byteLength) return null;
    let frame;
    if (kind === 0x56503858 && length === 10) { // VP8X canvas
      const uint24 = i => view.getUint16(i, true) + view.getUint8(i + 2) * 65536;
      canvas = { width: uint24(start + 4) + 1, height: uint24(start + 7) + 1 };
      if (view.getUint8(start) & 2) return { ...canvas, animated: true };
    } else if (kind === 0x5650384c && length > 5 && view.getUint8(start) === 0x2f) { // VP8L
      const bits = view.getUint32(start + 1, true);
      frame = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    } else if (kind === 0x56503820 && length > 10 && (view.getUint32(start + 2) & 0xffffff) === 0x9d012a) { // VP8
      frame = { width: view.getUint16(start + 6, true) & 0x3fff, height: view.getUint16(start + 8, true) & 0x3fff };
    }
    if (frame) return !canvas || (canvas.width === frame.width && canvas.height === frame.height) ? frame : null;
  }
  return null;
}

export function isAccountAvatar(value) {
  if (typeof value !== 'string' || value.length > MAX_STORED_LENGTH) return false;
  if (Object.hasOwn(ACCOUNT_AVATAR_PRESETS, value)) return true;
  if (!value.startsWith(WEBP_PREFIX)) return false;
  const base64 = value.slice(WEBP_PREFIX.length);
  if (base64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return false;
  const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  const size = readAvatarWebpSize(new DataView(bytes.buffer));
  return size?.width === ACCOUNT_AVATAR_EDGE && size.height === ACCOUNT_AVATAR_EDGE && !size.animated;
}
