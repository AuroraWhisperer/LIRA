import { previewElement } from './component-preview-elements.js';
import { createSceneItemController } from './scene-item-controller.js';
import { SCENE_COMPONENTS } from '../shared/scene-components.js';
import { getSceneItemPositionBounds } from '../shared/scene-geometry.js';
import { syncComponentFieldValue } from './component-preview-panel.js';
import { createBrowserSourcePreview } from './browser-source-preview.js';
import { createTextBoxPreview } from './text-box-preview.js';
import { mountComponentStyleInspector } from './component-style-inspector.js';
import { giftFrameLayoutKey } from '../shared/component-media-style.js';
import { componentSaveMessage } from './component-config-controller.js';
import { sharedControllerAppearance } from '../shared/scene-shared-appearance.js';

export function mountSceneEditorInspector(host, { model, components, getSelection, report, requestStyles, onImportTarget, sharedAppearance, isNewItem, rejectedTextEdits, onValidityChange }) {
  let key = '';
  let panel = null;
  let stylePanel = null;
  let fields = {};
  const invalidFields = new Set();
  let target;
  let parameters;
  let stopStatus;
  let hasSharedAppearance = false;
  let autoSavesAppearance = false;
  function edit(mutator) {
    try { model.edit(mutator); } catch (error) { report(error.message); render(true); }
  }
  function field(label, property, type = 'number') {
    const wrapper = previewElement('label');
    wrapper.append(previewElement('span', '', label));
    const input = previewElement('input');
    input.type = type;
    if (type === 'number') { input.min = ['width', 'height'].includes(property) ? '32' : '0'; input.step = 'any'; }
    else input.maxLength = 80;
    input.required = true;
    wrapper.append(input);
    fields[property] = input;
    input.addEventListener('change', () => {
      if (!input.reportValidity()) { invalidFields.add(property); return; }
      invalidFields.delete(property);
      edit((document) => {
        const item = document.items.find((entry) => entry.id === [...getSelection()][0]);
        if (item && !item.locked) item[property] = type === 'number' ? Number(input.value) : input.value;
      });
    });
    return wrapper;
  }
  function clear() {
    stopStatus?.(); stopStatus = null;
    stylePanel?.dispose(); stylePanel = null;
    panel?.dispose?.();
    panel = null;
    fields = {};
    invalidFields.clear();
    host.replaceChildren();
  }
  function render(force = false) {
    const document = model.getSnapshot();
    const selected = document.items.filter((item) => getSelection().has(item.id));
    const item = selected.length === 1 ? selected[0] : null;
    const config = item?.appearance.config;
    const nextKey = item ? `${document.id}:${item.id}:${item.type}:${item.appearance.mode}:${item.locked}:${config?.cssStyle?.id || config?.mediaStyle?.id || config?.resourceStyle?.id || ''}:${giftFrameLayoutKey(config?.mediaStyle)}` : `count:${selected.length}`;
    if (key !== nextKey) {
      key = nextKey;
      clear();
      host.append(previewElement('h3', '', item ? `${item.name}参数` : '选择组件'));
      if (!item) {
        host.append(previewElement('p', 'hint', '点击画布或图层选择组件。'));
        return;
      }
      const component = components.find((entry) => entry.id === item.type)
        || (item.type === 'browser' ? createBrowserSourcePreview() : item.type === 'text-box' ? createTextBoxPreview() : null);
      const geometry = previewElement('fieldset', 'scene-editor-geometry');
      geometry.disabled = item.locked;
      geometry.append(field('组件名称', 'name', 'text'));
      const layout = previewElement('details', 'desktop-lyric-settings-group scene-parameter-group scene-editor-layout');
      layout.open = true;
      const summary = previewElement('summary');
      summary.append(previewElement('strong', '', '位置与尺寸'));
      const grid = previewElement('div', 'component-preview-fields');
      for (const [label, property] of [['X', 'x'], ['Y', 'y'], ['宽度', 'width'], ['高度', 'height']]) {
        grid.append(field(SCENE_COMPONENTS[item.type].contentHeight && !item.appearance.config?.mediaStyle && property === 'height' ? '高度（自动）' : label, property));
      }
      fields.height.readOnly = SCENE_COMPONENTS[item.type].contentHeight && !item.appearance.config?.mediaStyle;
      layout.append(summary, grid);
      geometry.append(layout);
      target = previewElement('p', 'scene-editor-target');
      parameters = previewElement('fieldset', 'scene-editor-parameters');
      parameters.disabled = item.locked;
      parameters.classList.toggle('is-danmaku', item.type === 'danmaku');
      parameters.classList.toggle('has-media-style', Boolean(item.appearance.config?.mediaStyle));
      const controller = item.appearance.mode === 'shared' ? component.controller
        : createSceneItemController(model, item.id, component.controller, sharedAppearance, isNewItem);
      host.append(geometry, target, parameters);
      stylePanel = mountComponentStyleInspector(parameters, { item, model, component, controller, request: requestStyles, onImportTarget, report });
      panel = component.createPanel(parameters, controller, item.type === 'text-box'
        ? { rejectedEdits: rejectedTextEdits.forScene(document.id), itemId: item.id, onValidityChange } : report);
      autoSavesAppearance = Boolean(sharedAppearance?.getState(item));
      const shared = autoSavesAppearance || Object.keys(sharedControllerAppearance(item.type,
        item.appearance.config || {}, component.controller.getState().draft)).length;
      hasSharedAppearance = Boolean(shared);
      if (shared) {
        const status = previewElement('p', 'hint'); status.setAttribute('role', 'status');
        const retry = previewElement('button', 'secondary', '重试保存参数'); retry.type = 'button';
        retry.addEventListener('click', () => { void (controller.getState().dirty ? controller.save?.() : controller.reload?.()); });
        const discard = previewElement('button', 'secondary', '使用已保存的参数'); discard.type = 'button';
        discard.addEventListener('click', () => controller.discard?.());
        parameters.append(status, retry, discard);
        stopStatus = controller.subscribe(state => {
          status.textContent = state.error || state.saving || state.loading || !state.loaded || state.conflict
            ? `公共参数：${componentSaveMessage(state)}`
            : state.dirty ? autoSavesAppearance ? '公共参数等待自动保存。' : '公共参数有未保存修改。'
              : '公共参数无未保存修改。';
          retry.textContent = state.conflict ? '保留我的参数' : state.dirty ? '重试保存参数' : '重新读取参数';
          retry.hidden = !state.error && !state.conflict; retry.disabled = state.saving || state.loading;
          discard.hidden = !state.conflict; discard.disabled = state.saving || state.loading;
        });
      }
    }
    if (!item) return;
    stylePanel?.update?.(item, force);
    host.firstElementChild.textContent = `${item.name}参数`;
    for (const [property, input] of Object.entries(fields)) {
      if (force) invalidFields.delete(property);
      if (invalidFields.has(property)) continue;
      syncComponentFieldValue(input, item[property], force || input.readOnly);
    }
    const { canvas } = model.getSnapshot();
    const bounds = getSceneItemPositionBounds(item, canvas);
    fields.x.min = String(bounds.minX);
    fields.x.max = String(bounds.maxX);
    fields.y.min = String(bounds.minY);
    fields.y.max = String(bounds.maxY);
    fields.width.max = String(canvas.width);
    fields.height.max = String(canvas.height);
    target.textContent = item.appearance.mode === 'shared'
      ? '样式与尺寸和默认组件共用；保存并应用后，原单组件地址同步更新。'
      : item.appearance.config?.mediaStyle?.giftCaption ? '触发设置自动保存。题词与配色点“保存外观”，布局点“保存并应用”。'
        : autoSavesAppearance ? '公共参数自动保存并同步到客户端；布局需“保存并应用”。'
        : hasSharedAppearance ? '公共参数与客户端及同样式组件共用，随“保存并应用”生效；位置、尺寸和图层保存在当前场景。'
        : '参数和布局保存在当前场景中。';
    target.hidden = false;
  }
  const unsubscribe = model.subscribeSnapshot(() => render());
  return { render, discardPendingEdit: () => panel?.discardPendingEdit?.(), dispose() { unsubscribe(); clear(); } };
}
