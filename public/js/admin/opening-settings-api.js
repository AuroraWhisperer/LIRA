import { readApiResponse } from '../shared/json-response.js';
import { openingStyleSettingsPatch } from '../shared/opening-settings.js';

export async function requestOpeningSettings(kind, { style, slot, patch, file, remove = false, signal } = {}, access) {
  const desktopPatch = !access && patch;
  const url = new URL(desktopPatch ? '/api/settings?return=minimal' : `${access ? '/api/component-preview' : '/api'}/opening/${kind}`, location.origin);
  const headers = {};
  if (access) {
    url.searchParams.set('id', access.id);
    url.searchParams.set('attachmentId', access.attachmentId);
    headers.Authorization = `Bearer ${access.token}`;
  }
  if (style && !desktopPatch) url.searchParams.set('style', style);
  if (slot) url.searchParams.set('slot', slot);
  let body;
  if (file) { body = new FormData(); body.append('file', file, file.name); }
  else if (patch) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(desktopPatch ? openingStyleSettingsPatch(style, patch) : patch);
  }
  const response = await fetch(url, { method: remove ? 'DELETE' : body ? 'POST' : 'GET',
    headers, body, signal, credentials: 'omit', cache: 'no-store' });
  const payload = await readApiResponse(response, '开播设置保存失败，请重试。');
  return desktopPatch ? undefined : payload.data;
}
