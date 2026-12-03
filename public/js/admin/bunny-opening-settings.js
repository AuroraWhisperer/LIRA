import { BUNNY_OPENING_FIELDS, BUNNY_OPENING_DEFAULTS } from '../shared/opening-appearance.js';
import { initParameterRanges, refreshParameterRange, disposeParameterRanges } from '../shared/parameter-range.js';
import { SCENE_COMPONENTS } from '../shared/scene-components.js';
import { createComponentConfigController } from './component-config-controller.js';
import { previewElement } from './component-preview-elements.js';
import { mountComponentPreview } from './component-preview-surface.js';
import { appendSceneParameterControl, groupSceneExtraParameters } from './scene-extra-parameter-layout.js';
import { bindComponentAutosave } from './settings-autosave.js';
import { draftSaveDecision } from '../shared/unsaved-changes.js';
import { observePanelVisibility } from './panel-visibility.js';

const STYLE = 'bunny-loading';
const TRANSFORM = ['bunnyLogoX', 'bunnyLogoY', 'bunnyLogoScale', 'bunnyLogoAngle'];
const MEDIA_ACCEPT = '.mp4,.webm,.m4v,.webp,.png,.apng,.jpg,.jpeg,.gif,.avif';
const MEDIA = {
  bunnyPet: { slot: 'pet', label: '进度头素材' },
  bunnyLogo: { slot: 'logo', label: '名牌素材' },
};

function profile(config) {
  return Object.fromEntries(Object.entries(BUNNY_OPENING_DEFAULTS).map(([key, fallback]) => [key, config[key] ?? fallback]));
}

export function mountBunnyOpeningSettings(host, { initial, request, onPreview, inlinePreview = false }) {
  const root = previewElement('div', 'opening-bunny-editor');
  const grid = previewElement('div', 'scene-extra-parameters');
  const fields = new Map();
  const uploads = new Map();
  const requests = new AbortController();
  const controller = createComponentConfigController({
    initial: profile(initial),
    async persist(draft, patch) {
      const config = await request('config', { style: STYLE, patch });
      return config ? profile(config.styles[STYLE]) : draft;
    },
    confirm: async () => profile((await request('config', { style: STYLE })).styles[STYLE]),
  });
  const status = previewElement('p', 'hint');
  status.setAttribute('role', 'status');
  const saveStatus = previewElement('p', 'hint');
  const retry = previewElement('button', 'secondary');
  retry.type = 'button';
  retry.addEventListener('click', () => { void controller.save(); });
  let uploadTask;
  let lastProfile = initial;
  async function saveParameters() {
    while (controller.getStatus().dirty) {
      const decision = draftSaveDecision(root.ownerDocument);
      if (decision && !await decision) return false;
      if (!await controller.save()) return false;
    }
    return true;
  }

  function addUpload(key, { slot, label }) {
    const row = previewElement('div');
    const file = previewElement('input');
    file.type = 'file'; file.accept = MEDIA_ACCEPT; file.hidden = true;
    file.dataset.openingMedia = slot;
    const button = previewElement('button', 'secondary');
    button.type = 'button';
    button.addEventListener('click', () => file.click());
    const entry = { row, button, label, awaitingFile: false };
    async function upload(selected) {
      status.textContent = `正在上传${label}…`;
      try {
        if (!await saveParameters()) throw new Error(controller.getStatus().error || '请先重试保存参数。');
        const data = await request('character', { style: STYLE, slot, file: selected, signal: requests.signal });
        if (requests.signal.aborted) return false;
        entry.awaitingFile = false;
        controller.receive(profile(data.styles[STYLE]));
        status.textContent = `已上传${label}。`;
        return true;
      } catch (error) {
        if (!requests.signal.aborted) status.textContent = error.message;
        return false;
      } finally {
        uploadTask = null;
        if (!requests.signal.aborted) render(controller.getState());
      }
    }
    file.addEventListener('change', () => {
      const selected = file.files?.[0];
      file.value = '';
      if (!selected || uploadTask) return;
      uploadTask = upload(selected);
      render(controller.getState());
    });
    const hint = slot === 'logo'
      ? '透明名牌可直接上传带透明通道的 WebM 或 WebP。也支持 MP4（H.264）等素材，仅使用绿幕素材时开启「名牌去绿幕」。'
      : '进度头素材推荐 MP4 或 WebM，也支持 WebP 等图片。';
    row.append(button, file, previewElement('p', 'hint', hint));
    uploads.set(key, entry);
    fields.set(`${key}Upload`, { label: row });
  }

  for (const [key, field] of Object.entries(BUNNY_OPENING_FIELDS)) {
    const label = previewElement('label');
    label.append(previewElement('span', 'desktop-lyric-control-copy', field.label));
    const input = previewElement(field.type === 'select' ? 'select' : 'input');
    input.setAttribute('aria-label', field.label);
    input.dataset.openingParameter = key;
    if (field.options) {
      for (const [value, text] of Object.entries(field.options)) {
        const option = previewElement('option', '', text); option.value = value; input.append(option);
      }
    } else input.type = field.type;
    const numeric = field.type === 'number';
    if (numeric) { input.min = field.min; input.max = field.max; input.step = field.step; input.required = true; }
    const slider = appendSceneParameterControl(label, input, { slider: numeric });
    const edit = () => {
      if (!input.validity.valid) return;
      const upload = uploads.get(key);
      if (upload) {
        upload.awaitingFile = input.value === 'custom' && !controller.getState().draft[`${key}Url`];
        status.textContent = '';
        if (upload.awaitingFile) { render(controller.getState()); return; }
      }
      controller.edit({ [key]: numeric ? input.valueAsNumber : field.type === 'checkbox' ? input.checked : input.value });
      if (upload) render(controller.getState());
    };
    input.addEventListener(numeric ? 'input' : 'change', edit);
    if (slider) slider.addEventListener('input', () => { input.value = slider.value; edit(); });
    fields.set(key, { label, input, slider });
    if (MEDIA[key]) addUpload(key, MEDIA[key]);
  }
  const reset = previewElement('button', 'secondary', '复位名牌位置、缩放和角度');
  reset.type = 'button';
  reset.addEventListener('click', () => controller.edit(Object.fromEntries(TRANSFORM.map(key => [key, BUNNY_OPENING_DEFAULTS[key]]))));
  fields.set('reset', { label: reset });
  groupSceneExtraParameters(grid, STYLE, fields);
  root.append(grid, status, retry, saveStatus); host.append(root);
  initParameterRanges(grid);

  function render({ draft }) {
    for (const [key, { input, slider }] of fields) {
      if (!input) continue;
      const upload = uploads.get(key);
      if (upload) {
        const url = draft[`${key}Url`];
        if (draft[key] === 'custom' && url) upload.awaitingFile = false;
        upload.row.hidden = !upload.awaitingFile && draft[key] !== 'custom';
        upload.button.textContent = `${url ? '替换' : '上传'}${upload.label}`;
        upload.button.disabled = Boolean(uploadTask);
      }
      const value = upload?.awaitingFile ? 'custom' : draft[key];
      if (input.type === 'checkbox') input.checked = value;
      else if (input.value !== String(value) && !(slider && input === document.activeElement && !input.validity.valid)) input.value = value;
      if (slider) {
        slider.value = value;
        slider.disabled = Boolean(uploadTask);
        refreshParameterRange(slider);
      }
      input.disabled = Boolean(uploadTask);
    }
    reset.disabled = Boolean(uploadTask);
    onPreview?.(draft);
  }
  const stop = controller.subscribe(render);
  const autosave = bindComponentAutosave(controller, { root, draftLabel: '兔耳开播', saveButton: retry, status: saveStatus });
  let preview;
  const stopVisibility = inlinePreview ? observePanelVisibility(root, visible => {
    if (!visible) { preview?.dispose(); preview = null; return; }
    preview = mountComponentPreview(root, { title: '兔耳开播', controller,
      url: SCENE_COMPONENTS.opening.rendererUrl, size: () => [1920, 1080],
      projectConfig: () => ({ style: STYLE }), dataLabel: '开播画面预览',
      startData: ({ emit }) => controller.subscribe(({ draft }) => emit({ enabled: true, preview: true, style: STYLE, styles: { [STYLE]: draft } })) });
  }) : undefined;
  return {
    async flush() { return (!uploadTask || await uploadTask) && saveParameters(); },
    receive(value) { if (value !== lastProfile) { lastProfile = value; controller.receive(profile(value)); } },
    dispose() {
      requests.abort(); stopVisibility?.(); preview?.dispose(); stop(); autosave.dispose();
      disposeParameterRanges(grid); void saveParameters(); root.remove();
    },
  };
}
