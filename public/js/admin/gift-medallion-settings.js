import { FRAME_PALETTES, medallionAppearance } from '../shared/component-media-style.js';
import { createComponentConfigController } from './component-config-controller.js';
import { trackUnsavedItem } from '../shared/unsaved-changes.js';
import { previewElement as element } from './component-preview-elements.js';
import { subscribeComponentFields, syncComponentFieldValue } from './component-preview-panel.js';

export function mountMedallionAppearance(host, media, request, name) {
  const section = element('details', 'component-style-advanced gift-medallion-settings');
  section.append(element('summary', '', '题词与配色'));
  const grid = element('div', 'component-style-fields');
  const saveButton = element('button', 'secondary', '保存外观'); saveButton.type = 'button';
  const status = element('p', 'hint'); status.setAttribute('role', 'status');
  section.append(grid, saveButton, status); host.append(section);
  const requests = new AbortController();
  const controller = createComponentConfigController({
    initial: medallionAppearance(media),
    persist: async (_draft, patch) => {
      const style = await request('config', { id: media.id, patch, signal: requests.signal });
      return medallionAppearance(style.config.mediaStyle);
    },
    confirm: async () => {
      const packs = await request('list', { signal: requests.signal });
      const current = packs.flatMap(pack => pack.styles).find(style => style.id === media.id);
      if (!current) throw new Error('样式已移除，请重新选择。');
      return medallionAppearance(current.config.mediaStyle);
    },
  });
  trackUnsavedItem(section, `礼物题词与配色 · ${name}`, () => controller.getStatus().dirty);
  const inputs = new Map();
  for (const [key, title, type] of [
    ['inscription', '底部题词', 'text'], ['palette', '花边配色', 'select'],
    ['textColor', '昵称与礼物颜色', 'color'], ['amountColor', '金额颜色', 'color'],
    ['inscriptionColor', '题词颜色', 'color'], ['fontSize', '礼物信息字号', 'number'],
    ['showText', '显示送礼人头像和礼物信息', 'checkbox'],
  ]) {
    const label = element('label', '', title);
    const input = element(type === 'select' ? 'select' : 'input');
    input.dataset.medallionField = key;
    if (key === 'amountColor' || key === 'inscriptionColor') input.dataset.colorAlpha = 'false';
    if (type === 'select') {
      for (const [value, option] of Object.entries(FRAME_PALETTES)) input.add(new Option(option.label, value));
    } else input.type = type;
    if (type === 'text') { input.maxLength = 80; input.placeholder = '留空以隐藏题词'; }
    if (type === 'number') { input.min = '12'; input.max = '200'; input.step = '1'; input.required = true; }
    input.addEventListener(type === 'text' ? 'input' : 'change', () => {
      if (input.checkValidity()) controller.edit({ [key]: type === 'checkbox' ? input.checked
        : type === 'number' ? input.valueAsNumber : input.value });
    });
    label.append(input); grid.append(label); inputs.set(key, input);
  }
  const stop = subscribeComponentFields(section, controller, ({ draft, dirty, saving, error, applied }) => {
    for (const [key, input] of inputs) {
      if (input.type === 'checkbox') input.checked = draft[key];
      else syncComponentFieldValue(input, draft[key]);
    }
    saveButton.disabled = saving || !dirty;
    status.textContent = error || (saving ? '正在保存…' : dirty ? '外观有未保存修改。' : applied ? '外观已保存。' : '');
  });
  async function save() {
    for (const input of inputs.values()) if (!input.reportValidity()) return false;
    return !controller.getState().dirty || controller.save();
  }
  saveButton.addEventListener('click', () => { void save(); });
  return { save, update(value) { controller.receive(medallionAppearance(value)); },
    dispose() { stop(); requests.abort(); section.remove(); } };
}

export function mountMedallionCanvasTrigger(host, target) {
  const group = element('fieldset', 'component-style-fields');
  group.append(element('legend', '', '直播触发'));
  const enabled = element('input'); enabled.type = 'checkbox';
  const amount = element('input'); amount.type = 'number'; amount.min = '0'; amount.step = '0.01'; amount.required = true;
  for (const [title, input] of [['启用礼物特效', enabled], ['触发金额（元及以上）', amount]]) {
    const label = element('label', '', title); label.append(input); group.append(label);
  }
  group.append(element('p', 'hint', '画布循环播放示例。直播按已保存的开关和单笔结算总额触发。'));
  host.append(group);
  enabled.addEventListener('change', () => target.edit({ enabled: enabled.checked }));
  amount.addEventListener('change', () => {
    if (amount.reportValidity()) target.edit({ thresholdRmb: amount.value });
  });
  const stop = subscribeComponentFields(group, target, ({ draft, loaded }) => {
    group.disabled = !loaded || !Object.hasOwn(draft, 'thresholdRmb');
    enabled.checked = draft.enabled === true;
    syncComponentFieldValue(amount, draft.thresholdRmb ?? '');
  });
  return { dispose() { stop(); group.remove(); } };
}
