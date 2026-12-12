const mapUrl = file => new URL(`../../../img/admin/world-clock/${file}`, import.meta.url).href;
const HIGH_RESOLUTION = 'earth-day-8k.png';
let preview;

async function loadMap(file) {
  const image = new Image();
  image.src = mapUrl(file);
  try { await image.decode(); }
  catch { return null; }
  return image;
}

export function preloadGlobeMaps() {
  return preview ||= Promise.all([loadMap('earth-day.jpg'), loadMap('earth-night.jpg')]);
}

export async function loadGlobeMaps(gl) {
  const [day, night] = await preloadGlobeMaps();
  preview = null;
  const supports8k = gl.getParameter(gl.MAX_TEXTURE_SIZE) >= 8192;
  let initialDay = day;
  if (!day && night && supports8k) initialDay = await loadMap(HIGH_RESOLUTION);
  if (!initialDay || !night) throw new Error('地球影像加载失败，请刷新重试');
  return { images: [initialDay, night], upgrade: supports8k && !!day };
}

export function configureMap(gl, day) {
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, day ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  if (!day) return;
  const anisotropy = gl.getExtension('EXT_texture_filter_anisotropic');
  if (anisotropy) gl.texParameterf(gl.TEXTURE_2D, anisotropy.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(anisotropy.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
  gl.generateMipmap(gl.TEXTURE_2D);
}

export async function uploadDayMap(gl, signal, nextFrame) {
  const response = await fetch(mapUrl(HIGH_RESOLUTION), { signal });
  if (!response.ok) return null;
  const blob = await response.blob();
  await nextFrame();
  const map = await window.createImageBitmap(blob);
  const { width, height } = map;
  let texture;
  try {
    await nextFrame();
    // Keep both live samplers intact until every strip and mip level is ready.
    gl.activeTexture(gl.TEXTURE2);
    texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    // ImageBitmap ignores UNPACK_FLIP_Y_WEBGL. Flip each strip to avoid a full 8K copy.
    const rows = 128;
    for (let y = 0; y < height; y += rows) {
      const count = Math.min(rows, height - y);
      const strip = await window.createImageBitmap(map, 0, height - y - count, width, count, { imageOrientation: 'flipY' });
      try {
        signal.throwIfAborted();
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y, gl.RGBA, gl.UNSIGNED_BYTE, strip);
      } finally { strip.close(); }
      await nextFrame();
    }
    configureMap(gl, true);
    await nextFrame();
    if (gl.getError() !== gl.NO_ERROR) throw new Error('高清地球影像上传失败');
    return texture;
  } catch (error) {
    if (texture) gl.deleteTexture(texture);
    throw error;
  } finally { map.close(); }
}
