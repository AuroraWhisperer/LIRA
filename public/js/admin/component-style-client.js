import { openCanvasStyle } from './canvas-item-entry.js';
import { previewElement } from './component-preview-elements.js';
import { mountComponentStyleLibrary, observeComponentStyleChanges, openComponentStyleLibrary } from './component-style-library.js';
import { openComponentLibraryManager } from './component-library-manager.js';
import { loadComponentStyleCss, requestComponentStyles } from './component-style-api.js';
import { mountResourceStyleSettings, renderGuardThanksStyleCard } from './component-resource-settings-panel.js';
import { renderGiftFrameStyleState } from './gift-frame.js';
import { giftFrameStylePreview, renderGiftFrameStyles } from './gift-frame-styles.js';
import { isPanelVisible } from './panel-visibility.js';
import { toast } from '../shared/utils.js';

export async function addStyleToCanvas(style, { previewData, reuseExisting = false } = {}) {
  if (!previewData && style.giftPreview) previewData = giftFrameStylePreview(style);
  return openCanvasStyle(style, { previewData, reuseExisting });
}

export function openImportedStyle(style) {
  // Gift layers use sample events only when the user asks for a preview.
  const previewData = ['gift-frame', 'guard-thanks'].includes(style.type) ? { preview: true, events: [] } : undefined;
  return openCanvasStyle(style, { previewData });
}

let initialized = false;

function renderPickerOption(type, button, style) {
  const sample = button.firstElementChild;
  if (type === 'clock') {
    button.className = 'clock-style-option';
    sample.classList.add('clock-style-swatch');
    button.replaceChildren(sample, previewElement('strong', '', style.name));
  } else if (type === 'queue') {
    button.className = 'style-option';
    const action = style.config.resourceStyle ? '调整样式' : '打开画布';
    button.replaceChildren(previewElement('strong', '', style.name), previewElement('span', '', action));
  } else if (type === 'danmaku') {
    button.className = 'danmaku-style-option';
    sample.classList.add('danmaku-style-sample');
    const caption = previewElement('span', 'danmaku-style-caption');
    caption.append(previewElement('span', 'danmaku-style-name', style.name));
    button.replaceChildren(sample, caption);
  }
}

export function initComponentStyleLibraries() {
  if (initialized) return;
  initialized = true;
  loadComponentStyleCss();
  const requests = new AbortController();
  const libraries = [];
  const settingsViews = [];
  let manager; let updateEditor;
  document.getElementById('componentLibraryManage')?.addEventListener('click', () => {
    manager = openComponentLibraryManager({ request: requestComponentStyles,
      async onRestored() {
        const { refreshComponentPreviewPresets } = await import('./component-preview-canvas-controller.js');
        await refreshComponentPreviewPresets();
      },
      onUpdate(pack, file) {
        updateEditor = openComponentStyleLibrary({ type: pack.importTarget === 'suite' ? undefined : pack.importTarget,
          suitesOnly: pack.importTarget === 'suite', initialFile: file, updatePack: pack, onUse: addStyleToCanvas });
      } });
  }, { signal: requests.signal });
  let pendingList;
  function request(action, options) {
    if (action !== 'list') return requestComponentStyles(action, options);
    if (!pendingList) {
      const next = requestComponentStyles('list', { signal: requests.signal }).then(packs => {
        if (pendingList === next) renderGiftFrameStyleState(packs);
        return packs;
      }, error => {
        if (pendingList === next) renderGiftFrameStyleState(null);
        throw error;
      }).finally(() => {
        if (pendingList === next) pendingList = null;
      });
      pendingList = next;
    }
    return pendingList;
  }
  const locations = [
    ['#otherClockFeature .clock-style-options', 'clock'],
    ['#danmakuImportedStyles', 'danmaku'],
    ['#giftWishDisplayStyle', 'gift-wishes'],
    ['#giftFrameStyleLibrary', 'gift-frame'], ['#guardThanksStyleLibrary', 'guard-thanks'],
    ['#themeForm .style-picker', 'queue'],
  ];
  for (const [selector, type] of locations) {
    const host = document.querySelector(selector);
    if (!host || host.querySelector('[data-local-styles]')) continue;
    const list = previewElement('div', type === 'guard-thanks' ? 'component-style-list' : 'component-style-inline-host');
    list.dataset.localStyles = type;
    const wishes = type === 'gift-wishes';
    const guardThanks = type === 'guard-thanks';
    const hasResourceSettings = style => type !== 'gift-frame' && Boolean(style?.config.resourceStyle);
    (wishes ? host.querySelector('.gift-wish-styles') : host).append(list);
    const feature = host.closest('#otherClockFeature, #liveDanmakuFeature, #themeForm') || host;
    const previewWish = style => host.dispatchEvent(new CustomEvent('gift-wish:style', { detail: style }));
    const settings = previewElement('div', 'resource-style-settings-host');
    settings.dataset.resourceStyleSettings = type;
    if (!guardThanks) (host.closest('form, .danmaku-style-picker') || host).after(settings);
    const editors = new Map();
    let selectedId = '';
    let nativeSelection = [];
    function syncOption(button) {
      const selected = button.dataset.styleSettingsId === selectedId;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
    function select(style) {
      const nextId = hasResourceSettings(style) ? style.id : '';
      if (!selectedId && nextId) {
        nativeSelection = [...feature.querySelectorAll('[data-clock-style-option], [data-danmaku-style], [data-recent-danmaku-style], [data-overlay-style]')]
          .filter(button => !button.closest('.resource-style-settings'))
          .map(button => ({ button, active: button.classList.contains('active'), pressed: button.getAttribute('aria-pressed') }));
      }
      selectedId = nextId;
      for (const { button, active, pressed } of nativeSelection) {
        button.classList.toggle('active', !selectedId && active);
        if (pressed !== null) button.setAttribute('aria-pressed', selectedId ? 'false' : pressed);
      }
      if (!selectedId) nativeSelection = [];
      if (selectedId && !editors.has(selectedId)) editors.set(selectedId,
        mountResourceStyleSettings(settings, { style, request, onUse: addStyleToCanvas, onPreview: wishes ? previewWish : undefined }));
      for (const [id, editor] of editors) editor.show(id === selectedId);
      feature.classList.toggle('has-resource-style', Boolean(selectedId));
      for (const button of list.querySelectorAll('[data-style-settings-id]')) syncOption(button);
    }
    settingsViews.push({ dispose() { for (const editor of editors.values()) editor.dispose(); settings.remove(); } });
    feature.addEventListener('click', event => {
      if (event.target.closest('[data-clock-style-option], [data-danmaku-style], [data-overlay-style]')) select(null);
    }, { signal: requests.signal, capture: true });
    host.addEventListener('change', event => {
      if (wishes && event.target.matches('input[type="radio"]')) select(null);
    }, { signal: requests.signal });
    const library = mountComponentStyleLibrary(list, { type, request, inline: true, refreshAfterRemoval: false, onImported: openImportedStyle,
      onImportNotice: type === 'gift-frame' ? (message, result) => {
        if (result.alreadyInstalled || result.replaced) toast(message);
      } : undefined,
      onImportTarget(target, file, pack) {
        updateEditor = openComponentStyleLibrary({ type: target === 'suite' ? undefined : target, suitesOnly: target === 'suite',
          initialFile: file, updatePack: pack, request, onUse: addStyleToCanvas, onImported: openImportedStyle });
      },
      actionLabel: wishes ? '预览样式' : '打开画布',
      onUse: style => {
        if (guardThanks) return openImportedStyle(style);
        select(style);
        if (wishes && !style.config.resourceStyle) previewWish(style);
        else if (!hasResourceSettings(style)) return openImportedStyle(style);
      },
      renderList({ cards, add, loaded }) {
        // 全屏礼物感谢：每个导入样式一张效果卡片，与内置效果同列。
        if (type === 'gift-frame') return renderGiftFrameStyles({ cards, add, loaded, use: addStyleToCanvas });
        if (type === 'danmaku') {
          add.className = 'secondary';
          add.textContent = '添加样式';
          host.closest('dialog').querySelector('.danmaku-library-actions').append(add);
        }
        for (const { style, card } of cards) {
          if (guardThanks) {
            renderGuardThanksStyleCard({ style, card, editors, request, onUse: addStyleToCanvas });
            continue;
          }
          const button = card.querySelector('.component-style-select');
          if (wishes) {
            button.firstElementChild.remove();
            button.setAttribute('aria-pressed', String(style.id === host.dataset.previewStyleId));
          } else {
            renderPickerOption(type, button, style);
            if (hasResourceSettings(style)) {
              button.dataset.styleSettingsId = style.id;
              button.setAttribute('aria-label', `调整样式：${style.name}`);
              syncOption(button);
            }
          }
          editors.get(style.id)?.update(style);
        }
        for (const [id, editor] of editors) if (!cards.some(({ style }) => style.id === id)) {
          editor.dispose(); editors.delete(id);
          if (id === selectedId) select(null);
        }
        if (wishes && host.dataset.previewStyleId && !cards.some(({ style }) => style.id === host.dataset.previewStyleId)) {
          host.dispatchEvent(new CustomEvent('gift-wish:style', { detail: null }));
        }
      },
    });
    libraries.push({ library, visible: () => isPanelVisible(list) || (selectedId && isPanelVisible(settings)) });
  }
  const stopChanges = observeComponentStyleChanges(libraries, () => { pendingList = null; });
  window.addEventListener('pagehide', () => {
    requests.abort();
    manager?.dispose(); updateEditor?.dispose();
    stopChanges();
    for (const { library } of libraries) library.dispose();
    for (const view of settingsViews) view.dispose();
  }, { once: true });
}
