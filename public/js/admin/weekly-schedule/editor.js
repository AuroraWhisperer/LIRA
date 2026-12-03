import { createWeeklyScheduleTemplate, cloneWeeklyScheduleTemplate, clearWeeklyScheduleWeek, normalizeWeeklyScheduleTemplate, getWeekDates, WEEKLY_PALETTES, ASSET_KEYS, MAX_TEMPLATE_ASSET_BYTES, getWeeklyScheduleAssetBytes, getWeeklyImagePath } from './model.js';
import { createWeeklyScheduleStorage } from './storage.js';
import { readWeeklyScheduleAsset } from './assets.js';
import { renderWeeklySchedule, fitWeeklyScheduleText, waitForWeeklyScheduleImages, applyWeeklyImageSettings } from './renderer.js';
import { createWeeklyImageInteraction } from './image-interaction.js';
import { renderWeeklyScheduleFields, refreshWeeklyScheduleAsset } from './editor-fields.js';
import { registerFontSelect, ensureSavedFontOption } from '../../shared/font-library.js';
import { initParameterRanges, disposeParameterRanges, refreshParameterRange } from '../../shared/parameter-range.js';
import { enhanceSelects } from '../../shared/select-menu.js';
import { enhanceColorControls } from '../../shared/color-control.js';
import { showConfirmationDialog } from '../../shared/confirmation-dialog.js';
import { toast } from '../../shared/toast.js';
import { renderSaveStatus } from '../../shared/save-status.js';
import { draftSaveDecision, trackUnsavedItem } from '../../shared/unsaved-changes.js';

export async function createWeeklyScheduleEditor(root, { storage = createWeeklyScheduleStorage(), bridge = window.weeklySchedule } = {}) {
  const fields = root.querySelector('[data-weekly-fields]');
  const preview = root.querySelector('[data-weekly-preview]');
  const viewport = root.querySelector('[data-weekly-preview-viewport]');
  const stage = root.querySelector('[data-weekly-stage]');
  const expandButton = root.querySelector('[data-weekly-action="expand"]');
  const exitButton = root.querySelector('[data-weekly-action="exit-expanded"]');
  const templateSelect = root.querySelector('[data-weekly-template]');
  const nameInput = root.querySelector('[data-weekly-template-name]');
  const saveState = root.querySelector('[data-weekly-save-state]');
  const errorLine = root.querySelector('[data-weekly-error]');
  const retry = root.querySelector('[data-weekly-action="retry"]');
  const exportButton = root.querySelector('[data-weekly-action="export"]');
  const overflowLine = root.querySelector('[data-weekly-overflow]');
  let state;
  let disposed = false;
  let revision = 0;
  let savedRevision = -1;
  let savedValues;
  let savingRevision = -1;
  let saveTimer;
  let savePending = Promise.resolve();
  let frame;
  let fitFrame;
  let unregisterFont = () => {};
  let exporting = false;
  let loading = false;
  let lastSaveError = null;
  let previewGeneration = 0;
  let activeCategory = 'appearance';
  let selectedImage = '';
  let expanded = false;
  const uploadGenerations = new Map();
  const pendingUploads = new Map();
  const current = () => state.templates.find(template => template.id === state.activeId);
  // Compare image strings by reference/value without serializing large uploaded assets.
  const draftValues = () => [state.activeId, ...state.templates.flatMap(({ assets, ...settings }) =>
    [JSON.stringify(settings), ...ASSET_KEYS.map(key => assets[key])])];
  trackUnsavedItem(root, '直播周表', () => {
    if (!state) return false;
    if (pendingUploads.size || nameInput.value.trim() !== current().name) return true;
    if (!revision || revision <= savedRevision) return false;
    const values = draftValues();
    return values.length !== savedValues.length || values.some((value, index) => value !== savedValues[index]);
  });
  const imageInteraction = createWeeklyImageInteraction(viewport, {
    getTemplate: () => state && current(),
    onSelect: key => selectImage(key, { fromCanvas: true }),
    onChange: changeImage,
    onCommit: flush,
  });

  function status(state, text) {
    if (disposed) return;
    renderSaveStatus(saveState, state, text);
    retry.hidden = state !== 'error';
  }
  function showError(error) {
    if (disposed) return;
    errorLine.hidden = !error;
    errorLine.textContent = error?.message || String(error || '');
  }
  function resizePreview() {
    if (expanded) {
      const top = root.ownerDocument.querySelector('.topbar')?.getBoundingClientRect().bottom || 0;
      root.style.setProperty('--weekly-workspace-top', `${Math.max(0, top)}px`);
    }
    const scale = expanded ? Math.min(stage.clientWidth / 1920, stage.clientHeight / 1080) : stage.clientWidth / 1920;
    viewport.style.width = `${1920 * scale}px`;
    preview.style.transform = `scale(${scale})`;
    viewport.style.height = `${1080 * scale}px`;
    imageInteraction.refresh();
  }
  function updatePreview() {
    if (disposed || !state) return;
    const generation = ++previewGeneration;
    const template = current();
    const art = renderWeeklySchedule(preview, template);
    resizePreview();
    void Promise.all([
      root.ownerDocument.fonts.load(`32px ${template.fontId}`, art.textContent || '直播周表'),
      waitForWeeklyScheduleImages(art),
    ]).then(() => {
      if (!disposed && generation === previewGeneration) { queueFit(); imageInteraction.refresh(); }
    }).catch(error => {
      if (!disposed && generation === previewGeneration) { showError(error); queueFit(); }
    });
  }
  function queueFit() {
    if (!fitFrame && !disposed) fitFrame = requestAnimationFrame(() => {
      fitFrame = null;
      fitPreview();
    });
  }
  function fitPreview() {
    const art = preview.firstElementChild;
    if (!art || disposed) return [];
    const overflow = fitWeeklyScheduleText(art);
    overflowLine.hidden = overflow.length === 0;
    overflowLine.textContent = overflow.length ? `以下内容放不下：${overflow.join('、')}。请精简文字或换一种排版。` : '';
    return overflow;
  }
  function queuePreview() {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = null; updatePreview(); });
  }
  async function persist() {
    clearTimeout(saveTimer);
    const decision = draftSaveDecision(root.ownerDocument);
    if (decision && !await decision) return false;
    if (!state || disposed) return false;
    const requestedRevision = revision;
    if (savingRevision === requestedRevision) return savePending;
    savingRevision = requestedRevision;
    status('saving');
    const submitted = draftValues();
    const pending = storage.save(state).then(() => {
      if (requestedRevision >= savedRevision) {
        savedRevision = requestedRevision;
        savedValues = submitted;
      }
      if (savedRevision === revision) {
        status('saved', '已保存到本机');
        if (lastSaveError && errorLine.textContent === lastSaveError.message) showError(null);
        lastSaveError = null;
      }
      return true;
    }, error => {
      if (requestedRevision >= savedRevision) status('error', '保存失败，点击重试');
      lastSaveError = error;
      showError(error);
      return false;
    }).finally(() => {
      if (savingRevision === requestedRevision) savingRevision = -1;
    });
    savePending = pending;
    return pending;
  }
  function changed(render = true) {
    revision += 1;
    status('pending');
    showError(null);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(persist, 300);
    if (render) queuePreview();
  }
  function renderTemplateControls() {
    templateSelect.replaceChildren(...state.templates.map(template => {
      const option = root.ownerDocument.createElement('option');
      option.value = template.id;
      option.textContent = template.name;
      return option;
    }));
    templateSelect.value = state.activeId;
    nameInput.value = current().name;
  }
  function renderFields() {
    const expanded = new Map(Array.from(fields.querySelectorAll('[data-weekly-group]'), node => [node.dataset.weeklyGroup, node.open]));
    unregisterFont();
    disposeParameterRanges(fields);
    const template = current();
    const fontSelect = renderWeeklyScheduleFields(fields, template);
    fields.querySelectorAll('[data-weekly-group]').forEach(node => {
      if (expanded.has(node.dataset.weeklyGroup)) node.open = expanded.get(node.dataset.weeklyGroup);
    });
    selectCategory(activeCategory);
    unregisterFont = registerFontSelect(fontSelect, { keepProvidedFonts: true });
    ensureSavedFontOption(fontSelect, template.fontId);
    fontSelect.value = template.fontId;
    initParameterRanges(fields);
    enhanceSelects(fields);
    enhanceColorControls(fields);
    selectImage(current().assets[selectedImage] ? selectedImage : '', { reveal: false });
    renderTemplateControls();
    updatePreview();
  }
  function selectCategory(category, focus = false) {
    activeCategory = category;
    fields.querySelectorAll('[data-weekly-tab]').forEach(tab => {
      const selected = tab.dataset.weeklyTab === category;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focus) tab.focus();
    });
    fields.querySelectorAll('[data-weekly-panel]').forEach(panel => {
      panel.hidden = panel.dataset.weeklyPanel !== category;
    });
  }
  function selectImage(key, { reveal = true, fromCanvas = false } = {}) {
    selectedImage = current().assets[key] ? key : '';
    if (!fromCanvas) imageInteraction.select(selectedImage);
    const select = fields.querySelector('[data-weekly-image-select]');
    select.value = selectedImage;
    enhanceSelects(fields);
    fields.querySelectorAll('[data-weekly-transform]').forEach(panel => {
      panel.hidden = panel.dataset.weeklyTransform !== selectedImage;
    });
    fields.querySelectorAll('[data-weekly-edit-image]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.weeklyEditImage === selectedImage));
    });
    const note = fields.querySelector('[data-weekly-selection-note]');
    const hiddenModule = selectedImage.startsWith('rank') && !current().modules.rank.enabled ? '请在「模块」打开上周榜单，让头像显示在画布中。'
      : selectedImage === 'qrcode' && !current().modules.qr.enabled ? '请在「模块」打开粉丝群二维码，让图片显示在画布中。'
        : selectedImage === 'icon' && current().icon !== 'custom' ? '请在「外观 → 人设图标」选择自定义，让这张图片显示在画布中。' : '';
    note.textContent = hiddenModule;
    note.hidden = !hiddenModule;
    if (reveal) {
      selectCategory('assets');
      const uploads = fields.querySelector('.weekly-upload-details');
      uploads.open = !selectedImage;
      if (expanded) fields.scrollTop = 0;
      else if (!fromCanvas) select.closest('.weekly-field').scrollIntoView({ block: 'nearest' });
    }
  }
  function changeImage(key, values) {
    const path = getWeeklyImagePath(key);
    const settings = current()[path];
    if (Object.entries(values).every(([field, value]) => settings[field] === value)) return;
    Object.assign(settings, values);
    preview.querySelectorAll(`[data-weekly-image="${key}"]`).forEach(node => applyWeeklyImageSettings(node, current(), key));
    for (const [field, value] of Object.entries(values)) {
      const input = fields.querySelector(`[data-weekly-field="${path}.${field}"]`);
      input.value = value;
      fields.querySelector(`[data-weekly-number="${path}.${field}"]`).value = value;
      refreshParameterRange(input);
    }
    changed(false);
  }
  function setExpanded(value, restoreFocus = true) {
    if (expanded === value) return;
    expanded = value;
    if (expanded) {
      root.setAttribute('popover', 'manual');
      root.dataset.weeklyExpanded = 'true';
      root.showPopover();
      exitButton.hidden = false;
      expandButton.hidden = true;
      resizePreview();
      exitButton.focus({ preventScroll: true });
    } else {
      root.hidePopover();
      root.removeAttribute('popover');
      delete root.dataset.weeklyExpanded;
      exitButton.hidden = true;
      expandButton.hidden = false;
      resizePreview();
      flush();
      if (restoreFocus) expandButton.focus({ preventScroll: true });
    }
  }
  function replaceCurrent(template) {
    const index = state.templates.findIndex(item => item.id === state.activeId);
    state.templates[index] = template;
    renderFields();
    changed();
  }
  async function load() {
    if (loading || disposed) return;
    loading = true;
    try {
      state = await storage.load();
      if (disposed) return;
      savedValues = draftValues();
      root.querySelectorAll('[data-weekly-action], [data-weekly-template], [data-weekly-template-name]').forEach(input => { input.disabled = false; });
      exportButton.disabled = !bridge?.exportPng;
      if (!bridge?.exportPng) exportButton.title = '请在 LIRA 桌面应用中导出图片';
      renderFields();
      status('saved', '已保存到本机');
      showError(null);
    } catch (error) {
      showError(error);
      status('error', '模板读取失败，点击重试');
    } finally {
      loading = false;
    }
  }
  function readField(input) {
    const path = input.dataset.weeklyField;
    if (!path || !state) return;
    const parts = path.split('.');
    let target = current();
    for (const part of parts.slice(0, -1)) target = target[part];
    const key = parts.at(-1);
    let value = input.type === 'checkbox' ? input.checked : input.type === 'range' ? Number(input.value) : input.value;
    if (path === 'monday') {
      if (!value) return;
      value = getWeekDates(value)[0];
    }
    if (target[key] === value) return;
    target[key] = value;
    const exact = fields.querySelector(`[data-weekly-number="${path}"]`);
    if (exact) exact.value = input.value;
    if (path === 'monday' || path.startsWith('days.')) updateDaySummaries();
    if (path === 'primaryColor' || path === 'accentColor') updatePaletteButtons();
    if (path === 'portrait.outline') fields.querySelector('[data-weekly-outline-controls]').hidden = !value;
    if (path.startsWith('modules.') && path.endsWith('.enabled')) selectImage(selectedImage, { reveal: false });
    changed();
  }
  function readNumber(input, commit = false) {
    const range = fields.querySelector(`[data-weekly-field="${input.dataset.weeklyNumber}"]`);
    if (!range) return;
    if (!input.value || !Number.isFinite(input.valueAsNumber)) {
      if (commit) input.value = range.value;
      return;
    }
    if (!commit && !input.validity.valid) return;
    // The native range owns clamping and step rounding for both entry methods.
    range.value = input.value;
    readField(range);
    if (commit) input.value = range.value;
    refreshParameterRange(range);
  }
  function updateDaySummaries() {
    const template = current();
    const dates = getWeekDates(template.monday);
    fields.querySelectorAll('[data-weekly-day]').forEach((details, index) => {
      details.querySelector('.weekly-day-label').textContent = `${['周一', '周二', '周三', '周四', '周五', '周六', '周日'][index]} · ${dates[index].slice(5).replace('-', '/')}`;
      details.querySelector('.weekly-day-description').textContent = template.days[index].theme || (template.days[index].rest ? '休息' : '待安排');
    });
  }
  function updatePaletteButtons() {
    const template = current();
    fields.querySelectorAll('[data-weekly-palette]').forEach(button => {
      const palette = WEEKLY_PALETTES.find(item => item.id === button.dataset.weeklyPalette);
      button.setAttribute('aria-pressed', String(template.primaryColor === palette.primaryColor && template.accentColor === palette.accentColor));
    });
  }
  function upload(input) {
    const file = input.files?.[0];
    if (!file || !state) return;
    const template = current();
    const key = input.dataset.weeklyAsset;
    const slot = `${template.id}:${key}`;
    const generation = (uploadGenerations.get(slot) || 0) + 1;
    uploadGenerations.set(slot, generation);
    exportButton.disabled = true;
    input.disabled = true;
    const pending = readWeeklyScheduleAsset(file, { allowSvg: key === 'icon' }).then(data => {
      if (disposed) return false;
      if (uploadGenerations.get(slot) !== generation || !state.templates.includes(template)) return true;
      const bytes = ASSET_KEYS.reduce((sum, assetKey) => sum + getWeeklyScheduleAssetBytes(assetKey === key ? data : template.assets[assetKey]), 0);
      if (bytes > MAX_TEMPLATE_ASSET_BYTES) throw new Error('每份周表的素材总量不能超过 48 MB（50,331,648 字节），请移除或缩小部分图片。');
      template.assets[key] = data;
      if (key === 'icon') template.icon = 'custom';
      if (current() === template) {
        refreshWeeklyScheduleAsset(fields, template, key);
        selectImage(key);
      }
      changed();
      return true;
    }).catch(error => {
      showError(error);
      return false;
    }).finally(() => {
      if (pendingUploads.get(slot) === pending) pendingUploads.delete(slot);
      input.value = '';
      input.disabled = false;
      if (!disposed) exportButton.disabled = exporting || pendingUploads.size > 0 || !bridge?.exportPng;
    });
    pendingUploads.set(slot, pending);
  }
  async function confirm(title, message, confirmLabel) {
    const restoreExpanded = expanded;
    const previousFocus = root.ownerDocument.activeElement;
    // The shared dialog is outside the top layer occupied by the expanded editor.
    if (restoreExpanded) setExpanded(false, false);
    try {
      return await showConfirmationDialog({ title, message, confirmLabel, variant: 'caution' });
    } finally {
      if (restoreExpanded && !disposed && root.isConnected) {
        setExpanded(true);
        if (root.contains(previousFocus)) previousFocus.focus({ preventScroll: true });
      }
    }
  }
  async function action(name) {
    if (name === 'retry') {
      if (state) await persist();
      else await load();
      return;
    }
    if (!state || disposed) return;
    const template = current();
    if (name === 'expand') setExpanded(true);
    else if (name === 'exit-expanded') setExpanded(false);
    else if (name === 'expand-days') {
      const days = Array.from(fields.querySelectorAll('[data-weekly-day]'));
      const open = days.some(day => !day.open);
      days.forEach(day => { day.open = open; });
      fields.querySelector('[data-weekly-action="expand-days"]').textContent = open ? '全部收起' : '全部展开';
    } else if (['previous-week', 'next-week', 'this-week'].includes(name)) {
      const date = new Date(`${template.monday}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() + (name === 'next-week' ? 7 : -7));
      const monday = name === 'this-week' ? getWeekDates()[0] : getWeekDates(date.toISOString().slice(0, 10))[0];
      const input = fields.querySelector('[data-weekly-field="monday"]');
      input.value = monday;
      readField(input);
    } else if (name === 'apply-times') {
      const { time1, time2 } = template.days[0];
      if (!await confirm('统一一周的开播时间？', `将周一的时间「${[time1, time2].filter(Boolean).join(' / ') || '留空'}」应用到七天，保留每天的主题、备注与休息安排。`, '应用时间')) return;
      if (disposed || current() !== template) return;
      template.days.forEach((day, index) => {
        Object.assign(day, { time1, time2 });
        for (const key of ['time1', 'time2']) fields.querySelector(`[data-weekly-field="days.${index}.${key}"]`).value = day[key];
      });
      changed();
    } else if (name === 'new' || name === 'copy') {
      const next = name === 'copy'
        ? cloneWeeklyScheduleTemplate(template)
        : createWeeklyScheduleTemplate({ name: nameInput.value.trim() && nameInput.value.trim() !== template.name ? nameInput.value.trim() : '新周表' });
      state.templates.push(next);
      state.activeId = next.id;
      renderFields();
      changed();
    } else if (name === 'rename') {
      const value = nameInput.value.trim();
      if (!value) { showError(new Error('请填写模板名称。')); nameInput.focus(); return; }
      template.name = value;
      renderTemplateControls();
      changed();
    } else if (name === 'delete') {
      if (!await confirm('删除这个周表模板？', `「${template.name}」的排期和上传素材会一起删除。`, '删除模板')) return;
      if (disposed || current() !== template) return;
      state.templates = state.templates.filter(item => item !== template);
      if (!state.templates.length) state.templates.push(createWeeklyScheduleTemplate());
      state.activeId = state.templates[0].id;
      renderFields();
      changed();
    } else if (name === 'clear') {
      if (await confirm('开始新一周？', '清空七天主题、备注、休息和活动标记，保留开播时间与图片。', '清空本周内容') && !disposed && current() === template) replaceCurrent(clearWeeklyScheduleWeek(template));
    } else if (name === 'reset') {
      if (await confirm('重置当前模板？', '当前模板的内容、外观和上传素材将恢复为初始设置。', '重置模板') && !disposed && current() === template) replaceCurrent(createWeeklyScheduleTemplate({ id: template.id, name: template.name }));
    } else if (name === 'export' && !exporting && pendingUploads.size === 0 && bridge?.exportPng) {
      // Freeze at the click; subsequent typing or template switches belong to the next export.
      // The isolated renderer checks overflow after all fonts and images have loaded.
      const snapshot = normalizeWeeklyScheduleTemplate(template);
      exporting = true;
      exportButton.disabled = true;
      exportButton.textContent = '正在导出…';
      try {
        await persist();
        if (disposed) return;
        const result = await bridge.exportPng(snapshot);
        if (!result?.ok) throw new Error(result?.error || '周表导出失败，请重试。');
        if (result.saved) toast('周表图片已保存', { type: 'success' });
      } catch (error) {
        showError(error);
      } finally {
        exporting = false;
        if (!disposed) { exportButton.disabled = pendingUploads.size > 0; exportButton.textContent = '导出 PNG'; }
      }
    }
  }
  function onInput(event) {
    if (event.target.matches('[data-weekly-number]')) { readNumber(event.target); return; }
    const input = event.target.closest('[data-weekly-field]');
    if (input && input.tagName !== 'SELECT' && input.type !== 'checkbox' && input.type !== 'date') readField(input);
  }
  function onFocusOut(event) {
    // Chromium emits change while the user is still typing a native date segment.
    if (event.target.matches('[data-weekly-field="monday"]') && state) event.target.value = current().monday;
  }
  function onChange(event) {
    const input = event.target;
    if (input.matches('[data-weekly-image-select]')) selectImage(input.value);
    else if (input.matches('[data-weekly-number]')) readNumber(input, true);
    else if (input.matches('[data-weekly-asset]')) void upload(input);
    else if (input === templateSelect && state) {
      state.activeId = input.value;
      renderFields();
      changed();
    } else if (input.matches('[data-weekly-field]') && (input.tagName === 'SELECT' || input.type === 'checkbox' || input.type === 'date')) readField(input);
  }
  function onClick(event) {
    const button = event.target.closest('button');
    if (!button || !root.contains(button) || !state) {
      if (button === retry) void action('retry');
      return;
    }
    if (button.dataset.weeklyEditImage) selectImage(button.dataset.weeklyEditImage);
    else if (button.dataset.weeklyTab) selectCategory(button.dataset.weeklyTab);
    else if (button.dataset.weeklyLayout) {
      current().layout = button.dataset.weeklyLayout;
      fields.querySelectorAll('[data-weekly-layout]').forEach(choice => choice.setAttribute('aria-pressed', String(choice === button)));
      changed();
    } else if (button.dataset.weeklyReset) {
      const key = button.dataset.weeklyReset;
      current()[key] = createWeeklyScheduleTemplate()[key];
      renderFields();
      changed();
    } else if (button.dataset.weeklyAction) void action(button.dataset.weeklyAction);
    else if (button.dataset.weeklyPalette) {
      const palette = WEEKLY_PALETTES.find(item => item.id === button.dataset.weeklyPalette);
      Object.assign(current(), { palette: palette.id, primaryColor: palette.primaryColor, accentColor: palette.accentColor });
      for (const key of ['primaryColor', 'accentColor']) {
        const input = fields.querySelector(`[data-weekly-field="${key}"]`);
        input.value = palette[key];
      }
      enhanceColorControls(fields);
      updatePaletteButtons();
      changed();
    } else if (button.dataset.weeklyIcon) {
      current().icon = button.dataset.weeklyIcon;
      fields.querySelectorAll('[data-weekly-icon]').forEach(choice => choice.setAttribute('aria-pressed', String(choice === button)));
      selectImage(selectedImage, { reveal: false });
      changed();
    } else if (button.dataset.weeklyRemoveAsset) {
      const key = button.dataset.weeklyRemoveAsset;
      const template = current();
      const slot = `${template.id}:${key}`;
      uploadGenerations.set(slot, (uploadGenerations.get(slot) || 0) + 1);
      template.assets[key] = '';
      if (key === 'icon' && template.icon === 'custom') template.icon = 'heart';
      refreshWeeklyScheduleAsset(fields, template, key);
      if (selectedImage === key) selectImage('');
      changed();
    }
  }
  async function flush() {
    let uploadsRead = true;
    while (pendingUploads.size || (state && revision > savedRevision)) {
      const write = state && revision > savedRevision ? persist() : true;
      const [saved, ...uploads] = await Promise.all([write, ...pendingUploads.values()]);
      if (!saved) return false;
      if (uploads.includes(false)) uploadsRead = false;
    }
    return uploadsRead;
  }
  function onEscape(event) {
    if (event.key === 'Escape' && expanded && !event.defaultPrevented) {
      const otherPopover = Array.from(root.ownerDocument.querySelectorAll(':popover-open')).some(node => node !== root);
      if (otherPopover || root.ownerDocument.querySelector('dialog[open]')) return;
      event.preventDefault();
      event.stopPropagation();
      setExpanded(false);
    }
  }
  function onKeyDown(event) {
    if (event.key === 'Tab' && expanded) {
      const controls = Array.from(root.querySelectorAll('button, input, select, textarea, summary, [tabindex="0"]'))
        .filter(node => !node.disabled && node.tabIndex >= 0 && node.getClientRects().length && !node.closest('[inert]'));
      const end = event.shiftKey ? controls[0] : controls.at(-1);
      if (event.target === end) {
        event.preventDefault();
        (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
      }
    }
    const tab = event.target.closest('[data-weekly-tab]');
    if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = Array.from(fields.querySelectorAll('[data-weekly-tab]'));
    const index = tabs.indexOf(tab);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    event.preventDefault();
    selectCategory(tabs[next].dataset.weeklyTab, true);
  }
  root.addEventListener('input', onInput);
  root.addEventListener('change', onChange);
  root.addEventListener('focusout', onFocusOut);
  root.addEventListener('click', onClick);
  root.addEventListener('keydown', onKeyDown);
  root.ownerDocument.addEventListener('keydown', onEscape);
  window.addEventListener('pagehide', flush);
  let wasStageVisible = false;
  const resize = new ResizeObserver(() => {
    const visible = stage.clientWidth > 0;
    resizePreview();
    if (visible && !wasStageVisible) queueFit();
    wasStageVisible = visible;
  });
  resize.observe(stage);
  const titlebar = root.ownerDocument.querySelector('.topbar');
  if (titlebar) resize.observe(titlebar);
  await load();
  return {
    flush,
    dispose() {
      imageInteraction.dispose();
      setExpanded(false, false);
      flush();
      disposed = true;
      clearTimeout(saveTimer);
      cancelAnimationFrame(frame);
      cancelAnimationFrame(fitFrame);
      resize.disconnect();
      unregisterFont();
      disposeParameterRanges(fields);
      root.removeEventListener('input', onInput);
      root.removeEventListener('change', onChange);
      root.removeEventListener('focusout', onFocusOut);
      root.removeEventListener('click', onClick);
      root.removeEventListener('keydown', onKeyDown);
      root.ownerDocument.removeEventListener('keydown', onEscape);
      window.removeEventListener('pagehide', flush);
      void savePending.finally(() => storage.close());
    },
  };
}
