import { createGiftWishFeed, requestGiftWish } from '../../shared/gift-wish-client.js';
import { renderHeartBoxCollection } from '../../shared/heart-box-collection.js';
import { SCENE_EXTRA_COMPONENTS } from '../../shared/scene-extra-components.js';
import { hasInstalledAppearance } from '../../shared/scene-shared-appearance.js';
import { bindCopyUrl } from '../../shared/copy-url.js';
import { localOverlayOrigin, showError, toast } from '../../shared/utils.js';
import { eventBus, Events } from '../../shared/event-bus.js';
import { stateService } from '../state.js';
import { openOrCreateCanvasItem } from '../canvas-item-entry.js';
import { createInitialPreviewItem } from '../component-preview-definitions.js';
import { createSharedSceneSettingsController } from '../shared-scene-settings-controller.js';
import { trackUnsavedItem } from '../../shared/unsaved-changes.js';

export function createHeartBoxCollection() {
  const get = (id) => document.getElementById(id);
  const preview = get('heartBoxCollectionPreviewCard');
  const status = get('heartBoxCollectionStatus');
  const error = get('heartBoxCollectionError');
  const style = get('heartBoxCollectionDisplayStyle');
  const rewards = get('heartBoxCollectionShowRewards');
  const background = get('heartBoxCollectionBackgroundStyle');
  const countInput = get('heartBoxCollectionCount');
  const adjustButton = get('heartBoxCollectionAdjust');
  const adjustError = get('heartBoxCollectionAdjustError');
  const { displayStyle, backgroundStyle } = SCENE_EXTRA_COMPONENTS['heart-box-collection'].fields;
  style.replaceChildren(...Object.entries(displayStyle.options)
    .map(([value, label]) => new Option(label, value)));
  style.value = displayStyle.default;
  background.replaceChildren(...Object.entries(backgroundStyle.options)
    .map(([value, label]) => new Option(label, value)));
  const settings = createSharedSceneSettingsController('heart-box-collection');
  let currentData;
  let editingData;
  let savingProgress = false;
  trackUnsavedItem(countInput, '心动盲盒收集进度', () => editingData && countInput.value !== String(currentData?.count));
  trackUnsavedItem(background, '心动盲盒收集外观', () => settings.controller.getStatus().dirty);
  const updateProgressInput = () => {
    countInput.disabled = savingProgress || !currentData;
    adjustButton.disabled = countInput.disabled;
    if (!editingData) countInput.value = currentData ? String(currentData.count) : '';
  };
  const render = () => renderHeartBoxCollection(preview, currentData, {
    displayStyle: style.value, showRewards: rewards.checked, backgroundStyle: background.value,
  });
  function clearProgress(discardDraft = true) {
    currentData = null;
    if (discardDraft) editingData = null;
    render();
    updateProgressInput();
    get('heartBoxCollectionPeriod').textContent = '本期收集';
    status.hidden = true;
  }
  const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric' });
  const feed = createGiftWishFeed({
    path: '/api/gifts/heart-box-collection',
    onData(data) {
      const expected = stateService.getAppState()?.gifts?.viewRevision;
      if (expected !== undefined && data.viewRevision !== expected) { clearProgress(); return; }
      if (editingData && (editingData.viewRevision !== data.viewRevision || editingData.startsAt !== data.startsAt)) editingData = null;
      currentData = data;
      render();
      updateProgressInput();
      get('heartBoxCollectionPeriod').textContent = `本期收集 · ${date.format(new Date(data.startsAt))}—${date.format(new Date(Date.parse(data.endsAt) - 1))}`;
      status.textContent = data.partial ? '礼物记录仍在同步，当前进度可能尚未完整。'
        : '';
      status.hidden = !status.textContent;
      error.hidden = true;
    },
    onError(value) {
      clearProgress(['GIFT_SOURCE_UNAVAILABLE', 'GIFT_VIEW_STALE'].includes(value.code));
      status.textContent = '';
      status.hidden = true;
      error.textContent = value.message;
      error.hidden = false;
    },
  });
  const address = get('heartBoxCollectionUrl');
  function syncStyle() {
    const url = new URL('/heart-box-collection', localOverlayOrigin(location));
    if (style.value !== displayStyle.default) url.searchParams.set('displayStyle', style.value);
    address.textContent = url.href;
    background.parentElement.hidden = style.value === 'compact';
    render();
  }
  syncStyle();
  style.addEventListener('change', syncStyle);
  const saveState = get('heartBoxCollectionSaveState');
  const retry = get('heartBoxCollectionSaveRetry');
  const stopSettings = settings.controller.subscribe(state => {
    rewards.checked = state.draft.showRewards;
    rewards.disabled = !state.loaded;
    background.value = state.draft.backgroundStyle;
    background.disabled = !state.loaded;
    saveState.textContent = state.error ? '显示设置未保存，修改已保留，请重试。'
      : state.saving ? '正在保存…' : state.dirty ? '等待保存…' : '';
    saveState.hidden = !saveState.textContent;
    retry.hidden = !state.error;
    render();
  });
  rewards.addEventListener('change', () => {
    settings.controller.edit({ showRewards: rewards.checked });
    void settings.save();
  });
  background.addEventListener('change', () => {
    settings.controller.edit({ backgroundStyle: background.value });
    void settings.save();
  });
  retry.addEventListener('click', () => { void settings.save(); });
  countInput.addEventListener('input', () => {
    editingData ??= currentData;
    adjustError.hidden = true;
  });
  get('heartBoxCollectionProgressForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (savingProgress || !currentData) return;
    const basis = editingData || currentData;
    savingProgress = true;
    adjustError.hidden = true;
    updateProgressInput();
    try {
      await requestGiftWish('/api/gifts/heart-box-collection/adjust', {
        count: countInput.valueAsNumber,
        expectedCount: basis.count,
        startsAt: basis.startsAt,
        viewRevision: basis.viewRevision,
      });
      editingData = null;
      await feed.refresh();
      toast('本期进度已校准');
    } catch (value) {
      if (['GIFT_SOURCE_UNAVAILABLE', 'GIFT_VIEW_STALE'].includes(value.code)) {
        editingData = null;
        await feed.refresh();
      }
      adjustError.textContent = value.message;
      adjustError.hidden = false;
    } finally {
      savingProgress = false;
      updateProgressInput();
    }
  });
  bindCopyUrl(address, { onCopied: () => toast('心动盲盒收集任务地址已复制') });
  get('heartBoxCollectionRefresh').addEventListener('click', () => feed.refresh());
  get('heartBoxCollectionPreview').addEventListener('click', () => {
    const selected = style.value;
    void openOrCreateCanvasItem({
      type: 'heart-box-collection',
      findItem: items => items.find(({ type, appearance }) => type === 'heart-box-collection'
        && !hasInstalledAppearance(appearance.config) && (appearance.config?.displayStyle ?? displayStyle.default) === selected),
      createItem: (scene, component) => createInitialPreviewItem(component, scene, {
        id: crypto.randomUUID(), name: displayStyle.options[selected],
        config: { ...settings.controller.getState().saved, displayStyle: selected },
      }),
    }).catch(showError);
  });
  let stopSource;
  let sourceRevision;
  function syncSource() {
    const expected = stateService.getAppState()?.gifts?.viewRevision;
    const basis = editingData || currentData;
    if (basis && expected !== undefined && basis.viewRevision !== expected) clearProgress();
    if (expected === sourceRevision) return;
    const wasUnavailable = sourceRevision === null;
    sourceRevision = expected;
    if (expected === null) feed.stop();
    else if (wasUnavailable) void feed.start();
  }
  function close() { stopSource?.(); stopSource = null; feed.stop(); }
  const stopShutdown = eventBus.on('app:shutdown', () => { close(); clearProgress(); });
  window.addEventListener('pagehide', () => { close(); stopShutdown(); stopSettings(); settings.dispose(); }, { once: true });
  return { open() {
    if (stopSource || stateService.shuttingDown) return;
    sourceRevision = stateService.getAppState()?.gifts?.viewRevision;
    syncSource();
    stopSource = eventBus.on(Events.STATE_LOADED, syncSource);
    if (sourceRevision !== null) return feed.start();
  }, close };
}
