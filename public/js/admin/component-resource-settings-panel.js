import { COMPONENT_PREVIEW_DEFINITIONS } from './component-preview-definitions.js';
import { componentSaveMessage } from './component-config-controller.js';
import { createResourceStyleSettings } from './resource-style-settings.js';
import { mountComponentPreview } from './component-preview-surface.js';
import { previewElement, previewToolbarIcon } from './component-preview-elements.js';
import { COMPONENT_RESOURCE_PRESETS } from '../shared/component-resource-style.js';
import { mountNauticalGuardToggle } from './gift-guard-thanks.js';
import { bindComponentAutosave } from './settings-autosave.js';

function appendGuardStyleHelp(title, description) {
  const help = previewElement('lira-help', '', description);
  help.setAttribute('label', `${title.textContent}说明`);
  title.append(' ', help);
}

function guardCanvasControls(label, fields) {
  const controls = previewElement('div', 'guard-thanks-controls');
  const row = previewElement('section', 'guard-thanks-preview');
  row.setAttribute('aria-label', label);
  row.append(previewElement('h4', '', label), fields);
  controls.append(row);
  return controls;
}

export function renderGuardThanksStyleCard({ style, card, editors, request, onUse }) {
  const select = card.querySelector('.component-style-select');
  const remove = card.querySelector('.component-style-delete');
  if (remove) {
    remove.className = 'secondary guard-thanks-remove';
    remove.textContent = '移除';
    remove.setAttribute('aria-label', `移除样式：${style.name}`);
  }

  if (style.config.resourceStyle) {
    select.remove();
    let editor = editors.get(style.id);
    if (editor) {
      card.append(editor.element);
      editor.update(style);
    } else {
      editor = mountResourceStyleSettings(card, { style, request, onUse, compactGuardThanks: true });
      editors.set(style.id, editor);
    }
    const toolbar = editor.element.querySelector('.component-toolbar-group');
    toolbar.querySelector('.guard-thanks-remove')?.remove();
    if (remove) toolbar.append(remove);
    return;
  }

  card.classList.add('guard-thanks-card', 'guard-thanks-media-card');
  card.setAttribute('role', 'region');
  card.setAttribute('aria-label', style.name);
  const heading = previewElement('header', 'guard-thanks-heading component-toolbar');
  const title = previewElement('h3', 'ui-section-title', style.name);
  appendGuardStyleHelp(title, `${select.title}。打开画布会选中同款图层，当前草稿中没有时会新建图层。`);
  heading.append(title);
  if (remove) {
    const toolbar = previewElement('div', 'component-toolbar-group');
    toolbar.append(remove);
    heading.append(toolbar);
  }
  const sample = select.firstElementChild;
  sample.classList.add('guard-thanks-media-sample');
  const fields = previewElement('div', 'guard-thanks-preview-grid');
  select.className = 'secondary';
  select.textContent = '打开画布';
  select.removeAttribute('title');
  fields.append(sample, select);
  card.replaceChildren(heading, guardCanvasControls('画布', fields));
}

// The installed style owns parameters shared by the feature page and its scenes.
export function mountResourceStyleSettings(host, { style, request, onUse, onPreview, compactGuardThanks = false }) {
  const root = previewElement('section', 'resource-style-settings');
  root.dataset.resourceStyleSettings = style.id;
  root.setAttribute('aria-label', `${style.name}设置`);
  const title = previewElement('h3', 'ui-section-title', style.name);
  const heading = previewElement('header', compactGuardThanks ? 'guard-thanks-heading component-toolbar' : 'resource-style-heading');
  heading.append(title);
  const parameters = previewElement('div', 'resource-style-parameters');
  const actions = previewElement('div', 'resource-style-actions');
  const save = previewElement('button', 'primary', '保存设置');
  const previewButton = previewElement('button', 'secondary', '预览');
  const use = previewElement('button', 'secondary', '在画布中使用');
  const discard = previewElement('button', 'secondary', '放弃修改');
  for (const button of [save, previewButton, use, discard]) button.type = 'button';
  actions.append(save, ...(onPreview ? [] : [previewButton, use]), discard);
  const status = previewElement('p', 'hint'); status.setAttribute('role', 'status');
  const hint = previewElement('p', 'hint', '修改后自动保存，同步到画布中的所有同样式组件；位置和尺寸由各画布单独设置。');
  const surface = previewElement('div', 'resource-style-preview'); surface.hidden = true;
  root.append(heading, hint, parameters, actions, status, surface); host.append(root);
  const requests = new AbortController();
  const { controller, savedStyle, observeReturn } = createResourceStyleSettings(style, { request, signal: requests.signal });
  const preset = COMPONENT_RESOURCE_PRESETS[style.config.resourceStyle.preset];
  const component = COMPONENT_PREVIEW_DEFINITIONS[style.type].createPreview({ controller, embedded: true, restrictResourceStyle: true, panelPrefix: `resource-${style.id}`,
    previewHint: onPreview ? '上方预览展示正在编辑的这条许愿；显示条数和间距用于画布及直播画面。' : undefined });
  const panel = component.createPanel(parameters, controller);
  const toolbar = compactGuardThanks ? previewElement('div', 'component-toolbar-group') : heading;
  const toggle = preset === COMPONENT_RESOURCE_PRESETS['nautical-guard-thanks'] ? mountNauticalGuardToggle(toolbar) : null;
  if (toggle) hint.textContent += ' 旗帜中文固定在素材中，不随语言切换。';
  let previewData;
  const stopPreviewData = compactGuardThanks ? component.startData({ emit: value => { previewData = value; } }) : null;
  if (compactGuardThanks) {
    root.classList.add('guard-thanks-card');
    appendGuardStyleHelp(title, hint.textContent);
    hint.remove();
    save.classList.add('guard-thanks-save'); save.prepend(previewToolbarIcon('save'));
    discard.classList.add('guard-thanks-discard');
    toolbar.append(save, discard); heading.append(toolbar);
    const fields = parameters.querySelector('[data-parameter-group="preview"]');
    fields.classList.add('guard-thanks-preview-fields');
    for (const label of fields.querySelectorAll('.desktop-lyric-control-copy')) label.textContent = label.textContent.replace('预览', '');
    const previewGrid = fields.querySelector('.desktop-lyric-group-body');
    previewGrid.classList.add('guard-thanks-preview-grid');
    use.textContent = '在画布中预览';
    previewGrid.append(use);
    const controls = guardCanvasControls('画布预览', fields);
    controls.append(parameters);
    heading.after(controls);
    const appearance = parameters.querySelector('[data-parameter-group="appearance"]');
    appearance.open = false; appearance.querySelector('strong').textContent = '外观设置';
    appearance.querySelector('summary').prepend(previewToolbarIcon('settings'));
    status.classList.add('guard-thanks-status');
    actions.remove();
  }
  let previewedConfig;
  function updatePagePreview(draft) {
    if (!onPreview || root.hidden) return;
    const serialized = JSON.stringify(draft);
    if (serialized === previewedConfig) return;
    previewedConfig = serialized;
    onPreview({ ...style, config: draft });
  }
  const stop = controller.subscribe(state => {
    save.disabled = !state.dirty || state.saving;
    discard.disabled = !state.dirty || state.saving;
    if (compactGuardThanks) discard.hidden = !state.dirty;
    status.textContent = compactGuardThanks && !state.dirty && !state.saving && !state.error && !state.applied ? ''
      : state.applied && !state.dirty && !state.error ? '已保存并同步到画布。' : componentSaveMessage(state);
    updatePagePreview(state.draft);
  });
  save.addEventListener('click', () => { void controller.save(); });
  const autosave = bindComponentAutosave(controller, { root, draftLabel: `组件样式 · ${style.name}`, saveButton: save, discardButton: discard, status });
  const stopReturn = observeReturn(root);
  discard.addEventListener('click', () => controller.discard());
  use.addEventListener('click', async () => {
    use.disabled = true;
    try {
      await onUse(await savedStyle(), { previewData, reuseExisting: true });
    }
    catch (error) { status.textContent = error.message; }
    finally { use.disabled = false; }
  });
  let preview;
  function closePreview() {
    preview?.dispose(); preview = null;
    surface.hidden = true; previewButton.textContent = '预览'; previewButton.setAttribute('aria-expanded', 'false');
  }
  previewButton.setAttribute('aria-expanded', 'false');
  previewButton.addEventListener('click', () => {
    if (preview) { closePreview(); return; }
    surface.hidden = false; previewButton.textContent = '收起预览'; previewButton.setAttribute('aria-expanded', 'true');
    let { width, height } = style.config.resourceStyle;
    preview = mountComponentPreview(surface, { ...component, controller, title: style.name, size: () => [width, height],
      onResize(value) { width = value.width; height = value.height; preview?.fit(); } });
  });
  return {
    element: root,
    update(value) { style = value; title.firstChild.textContent = style.name; controller.receive(style.config); },
    show(visible) {
      root.hidden = !visible;
      if (visible) updatePagePreview(controller.getState().draft);
      else { closePreview(); previewedConfig = undefined; }
    },
    dispose() { stopReturn(); autosave.dispose(); requests.abort(); closePreview(); stopPreviewData?.(); stop(); panel.dispose(); toggle?.dispose(); root.remove(); },
  };
}
