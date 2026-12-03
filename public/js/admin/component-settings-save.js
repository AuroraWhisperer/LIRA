import { api } from '../shared/utils.js';
import { stateService } from './state.js';

export async function confirmComponentSettings() {
  const state = await stateService.reloadState();
  if (!state.settings || typeof state.settings !== 'object' || Array.isArray(state.settings)) {
    throw new Error('配置确认失败：数据格式错误。');
  }
  return state.settings;
}

export async function saveComponentSettings(patch, { readSettings, onConflict } = {}) {
  const base = readSettings?.();
  const body = base === undefined ? patch : { ...patch,
    base: Object.fromEntries(Object.keys(patch).map(key => [key, base[key] ?? null])) };
  let response;
  try {
    response = await api('/api/settings', body, { notifyError: false });
  } catch (error) {
    if (error.code === 'SETTINGS_CONFLICT' && error.payload?.data?.settings && base) {
      // A broadcast and a 409 have no common revision. If both arrived, ask the settings owner.
      const settings = readSettings() === base ? error.payload.data.settings : await confirmComponentSettings();
      onConflict?.(settings);
    }
    throw error;
  }
  const settings = response.data?.settings;
  if (!settings || Object.keys(patch).some((key) => !Object.hasOwn(settings, key))) {
    throw new Error('服务端未确认全部展示参数，请更新服务后重试。');
  }
  return settings;
}
