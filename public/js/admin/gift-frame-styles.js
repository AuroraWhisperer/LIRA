// 组件 → 礼物姬 → 全屏礼物感谢：导入的样式各占一张卡片，排在内置效果之后。
// 图片/视频样式各自保存开关与触发金额；林间花信沿用 gift-frame.js 的设置卡片。
import { toast } from '../shared/utils.js';
import { requestComponentStyles } from './component-style-api.js';
import { previewElement as element } from './component-preview-elements.js';
import { mountMedallionAppearance } from './gift-medallion-settings.js';
import { createComponentConfigController } from './component-config-controller.js';
import { trackUnsavedItem } from '../shared/unsaved-changes.js';
import { confirmComponentSettings } from './component-settings-save.js';
import { giftFrameLayoutKey } from '../shared/component-media-style.js';
import { componentStyleMedia } from '../shared/component-resource-style.js';
import {
  isGiftFrameTriggerStyle,
  readGiftFrameStyleTrigger,
} from '../shared/gift-frame-style-triggers.js';
import { sceneExtraPreviewData } from './scene-extra-preview-data.js';

const views = new Map();
let settings = {};
let initialized = false;

export function initGiftFrameStyles() {
  if (initialized) return;
  initialized = true;
  window.addEventListener('app:settings-state', (event) => {
    settings = event.detail || {};
    for (const view of views.values()) view.trigger?.controller.receive(triggerValues(readGiftFrameStyleTrigger(settings, view.style.id)));
  });
}

// Reuse the library controls so removal and canvas navigation keep their original handlers.
export function renderGiftFrameStyles({ cards, add, loaded, use }) {
  const list = document.getElementById('giftEffectList');
  const addCard = document.getElementById('giftFrameAddStyle');
  if (!list || !addCard) return;
  if (add) {
    if (!add.firstElementChild) {
      add.replaceChildren(addCard.querySelector('template').content.cloneNode(true));
      add.setAttribute('aria-labelledby', 'giftFrameAddTitle');
    }
    add.querySelector('.gift-effect-add-hint').hidden = !loaded || cards.length > 0;
    addCard.prepend(add);
  }
  const woodlandActions = document.getElementById('giftFrameStyleActions');
  woodlandActions?.replaceChildren();
  const listed = new Set();
  for (const { style, card } of cards) {
    if (style.id === woodlandActions?.dataset.styleId) {
      woodlandActions.append(...libraryActions(style, card));
      continue;
    }
    listed.add(style.id);
    let view = views.get(style.id);
    if (view && giftFrameLayoutKey(view.style.config.mediaStyle) !== giftFrameLayoutKey(style.config.mediaStyle)) {
      view.appearance?.dispose();
      view.root.remove();
      view = null;
    }
    if (!view) { view = createView(style, card); views.set(style.id, view); }
    view.style = style;
    view.appearance?.update(style.config.mediaStyle);
    view.libraryActions.replaceChildren(...libraryActions(style, card, !view.trigger));
    view.use = use;
    addCard.before(view.root);
  }
  for (const [id, view] of views) {
    if (listed.has(id)) continue;
    view.appearance?.dispose(); view.root.remove(); views.delete(id);
  }
}

function libraryActions(style, card, showCanvasButton = false) {
  const actions = [];
  const remove = card.querySelector('.component-style-delete');
  if (remove) {
    remove.className = 'button-quiet gift-effect-remove'; remove.textContent = '移除';
    remove.setAttribute('aria-label', `移除样式：${style.name}`);
    actions.push(remove);
  }
  const select = card.querySelector('.component-style-select');
  select.remove();
  if (showCanvasButton) {
    select.className = 'secondary'; select.replaceChildren('打开画布');
    select.title = '在当前画布中选中同款图层，没有时新建图层';
    actions.push(select);
  }
  return actions;
}

function createView(style, card) {
  const media = componentStyleMedia(style.config);
  const titleId = `giftFrameStyle-${style.id}-title`;
  const root = element('section', 'gift-effect-card');
  root.dataset.giftFrameStyleId = style.id;
  root.setAttribute('aria-labelledby', titleId);
  const head = element('header', 'gift-effect-card-head');
  const thumb = card.querySelector('.component-style-select').firstElementChild;
  thumb.className = ['css', 'html'].includes(media.kind) ? 'gift-effect-thumb gift-effect-thumb-text' : 'gift-effect-thumb';
  thumb.setAttribute('aria-hidden', 'true');
  const title = element('div', 'gift-effect-card-title');
  const heading = element('h3'); heading.id = titleId;
  heading.append(style.name, element('span', 'gift-effect-tag', tagFor(style, media)), element('lira-help', '', describe(style)));
  title.append(heading);
  const headActions = element('div', 'gift-effect-head-actions');
  head.append(thumb, title, headActions);
  root.append(head);
  const view = { root, style, libraryActions: headActions };
  if (!isGiftFrameTriggerStyle(style)) return view;

  const fields = element('div', 'gift-effect-fields');
  const foot = element('footer', 'gift-effect-card-foot');
  const status = element('p', 'hint gift-frame-status'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  const actions = element('div', 'gift-effect-actions');
  view.status = status;
  view.libraryActions = element('span', 'gift-effect-style-actions');
  actions.append(view.libraryActions);
  foot.append(status, actions);
  root.append(fields, foot);
  mountTrigger(view, headActions, fields, actions);
  if (style.config.mediaStyle.giftCaption) {
    const host = element('div', 'gift-effect-appearance'); fields.append(host);
    view.appearance = mountMedallionAppearance(host, style.config.mediaStyle, requestComponentStyles, style.name);
  }
  return view;
}

function tagFor(style, media) {
  if (style.config.resourceStyle) return '样式包';
  if (style.type === 'browser') return '网页';
  if (media?.kind === 'css') return 'CSS 外观';
  return media?.kind === 'video' ? '视频' : '图片';
}

function describe(style) {
  if (style.type === 'browser') return '作为浏览器源添加到画布，显示网页自身的内容。';
  if (style.config.cssStyle) return '在画布中为全屏礼物感谢图层套用此外观，沿用原效果的触发设置。';
  if (style.config.resourceStyle) return '在画布中使用样式包的素材，沿用原效果的触发设置。';
  return '启用开关和触发金额保存在本机。画布预览优先使用同款图层，没有时会新建一个。';
}

function mountTrigger(view, headActions, fields, actions) {
  const name = view.style.name;
  const switchLabel = element('label', 'gift-frame-switch switch-control gift-effect-switch');
  const enabled = element('input'); enabled.type = 'checkbox'; enabled.setAttribute('aria-label', `启用${name}`);
  switchLabel.append(enabled, element('span', 'switch-track'), element('span', '', '启用'));

  const thresholdLabel = element('label', 'gift-effect-field');
  const thresholdTitle = element('span', 'gift-effect-field-label', '触发金额');
  const thresholdControl = element('span', 'lira-number-field gift-effect-threshold');
  const threshold = element('input'); threshold.type = 'number'; threshold.min = '0'; threshold.step = '0.01'; threshold.inputMode = 'decimal';
  threshold.setAttribute('aria-label', '触发金额（元及以上）');
  threshold.setAttribute('aria-describedby', 'giftEffectThresholdHelp');
  const unit = element('span', 'lira-number-field-unit', '元及以上'); unit.setAttribute('aria-hidden', 'true');
  thresholdControl.append(threshold, unit);
  thresholdLabel.append(thresholdTitle, thresholdControl);

  fields.append(thresholdLabel);
  const example = view.style.giftPreview;
  const user = sampleInput(fields, '示例观众', 'text', example?.userName ?? '观众A');
  const gift = sampleInput(fields, '示例礼物', 'text', example?.giftName ?? '礼物');
  const num = sampleInput(fields, '示例数量', 'number', example?.num ?? 1);
  num.min = '1'; num.step = '1';
  let amount;
  if (view.style.config.mediaStyle.giftFrameLayout) {
    const event = example || sceneExtraPreviewData('gift-frame').events[0];
    amount = sampleInput(fields, '示例总额（元）', 'number', (event.totalPriceCents / 100).toFixed(2));
    amount.min = '0.01'; amount.step = '0.01'; amount.required = true;
  }

  const preview = element('button', 'secondary', '在画布中预览'); preview.type = 'button';
  const save = element('button', 'primary', view.style.config.mediaStyle.giftCaption ? '保存触发设置' : '保存设置'); save.type = 'button';
  headActions.append(switchLabel, preview);
  actions.append(save);
  const id = view.style.id;
  const controller = createComponentConfigController({
    initial: triggerValues(readGiftFrameStyleTrigger(settings, id)),
    persist: async (_draft, patch) => triggerValues(await requestComponentStyles('gift-trigger', { id, patch })),
    confirm: async () => triggerValues(readGiftFrameStyleTrigger(await confirmComponentSettings(), id)),
  });
  trackUnsavedItem(save, `礼物特效触发设置 · ${view.style.name}`, () => controller.getStatus().dirty);
  view.trigger = { threshold, controller, preview, sample: { user, gift, num, amount } };
  controller.subscribe(({ draft, dirty, saving }) => {
    enabled.checked = draft.enabled;
    if (threshold.value !== draft.thresholdRmb &&
      (threshold.value === '' || draft.thresholdRmb === '' || Number(threshold.value) !== Number(draft.thresholdRmb))) {
      threshold.value = draft.thresholdRmb;
    }
    enabled.dataset.dirty = threshold.dataset.dirty = String(dirty || saving);
    save.disabled = saving || !dirty;
    if (view.status.dataset.state === 'pending' || !view.status.dataset.state) showStatus(view);
  });
  enabled.addEventListener('change', () => { controller.edit({ enabled: enabled.checked }); showStatus(view); });
  threshold.addEventListener('input', () => {
    controller.edit({ thresholdRmb: threshold.value === '' ? '' : String(Number(threshold.value)) });
    showStatus(view);
  });
  save.addEventListener('click', () => { void saveTrigger(view); });
  preview.addEventListener('click', () => { void previewStyle(view); });
}

function sampleInput(host, label, type, value) {
  const field = element('label', 'gift-effect-field');
  const input = element('input'); input.type = type; input.value = value;
  if (type === 'text') input.maxLength = 80;
  field.append(element('span', 'gift-effect-field-label', label), input);
  host.append(field);
  return input;
}

function triggerValues({ enabled, thresholdRmb }) {
  return { enabled, thresholdRmb: String(Number(thresholdRmb)) };
}

function showStatus(view, message = '', state = '') {
  const { dirty, saving } = view.trigger.controller.getStatus();
  const pending = dirty && !saving;
  view.status.textContent = message || (pending ? '触发设置有未保存的修改。' : '');
  view.status.dataset.state = state || (pending ? 'pending' : '');
}

async function saveTrigger(view) {
  const { trigger } = view;
  const { saving, dirty } = trigger.controller.getStatus();
  if (saving || !dirty) return;
  const amount = Number(trigger.threshold.value);
  if (trigger.threshold.value.trim() === '' || !trigger.threshold.reportValidity() || !Number.isFinite(amount) || amount < 0) {
    showStatus(view, '金额必须是大于等于 0 的数字。', 'error');
    return;
  }
  showStatus(view, '正在保存…', 'saving');
  if (await trigger.controller.save()) {
    if (trigger.controller.getStatus().dirty) showStatus(view);
    else showStatus(view, '触发设置已保存。', 'success');
  } else {
    const { error } = trigger.controller.getStatus();
    showStatus(view, error, 'error');
    toast(error, { type: 'error' });
  }
}

export function giftFrameStylePreview(style, edits = {}) {
  const base = sceneExtraPreviewData('gift-frame');
  const { avatar, ...sample } = style.giftPreview || {};
  const event = { ...base.events[0], ...sample, ...edits };
  if (avatar && sample.userName === event.userName) {
    event.avatarUrl = style.config.mediaStyle.src.replace(/[^/]+$/, avatar);
  }
  return { ...base, events: [event] };
}

async function previewStyle(view) {
  const { trigger } = view;
  const num = Number(trigger.sample.num.value);
  if (!Number.isSafeInteger(num) || num <= 0) {
    showStatus(view, '预览数量必须是正整数。', 'error');
    return;
  }
  const edits = { num };
  const userName = trigger.sample.user.value.trim();
  const giftName = trigger.sample.gift.value.trim();
  if (userName) edits.userName = userName;
  if (giftName) edits.giftName = giftName;
  const { amount } = trigger.sample;
  if (amount) {
    edits.totalPriceCents = Math.round(amount.valueAsNumber * 100);
    if (!amount.reportValidity() || !Number.isSafeInteger(edits.totalPriceCents)) {
      showStatus(view, '请填写有效的预览总额。', 'error');
      return;
    }
  }
  trigger.preview.disabled = true;
  try {
    if (view.appearance && !await view.appearance.save()) throw new Error('请先检查并保存样式外观。');
    await view.use(view.style, { previewData: giftFrameStylePreview(view.style, edits), reuseExisting: true });
    showStatus(view);
  } catch (error) {
    showStatus(view, error.message || '无法打开预览，请重试。', 'error');
  } finally {
    trigger.preview.disabled = false;
  }
}
