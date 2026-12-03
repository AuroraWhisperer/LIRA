'use strict';

import { api, localOverlayOrigin, readJsonResponse, showError, toast } from '../shared/utils.js';
import { bindCopyUrl } from '../shared/copy-url.js';
import { eventBus } from '../shared/event-bus.js';
import { trackUnsavedItem } from '../shared/unsaved-changes.js';

let wheelState = null;
let wheelLimits = null;
let savedEntries = '';
let pending = false;
let wheelRequest = 0;
const subscribers = new Set();
let stopUpdates;
let wheelRead;
let ready;

function publishWheelState(state, options) {
  wheelState = state;
  for (const subscriber of subscribers) subscriber.receive(state, options);
}

function subscribeWheelState(receive, onError) {
  const subscriber = { receive, onError };
  subscribers.add(subscriber);
  if (subscribers.size === 1) {
    const update = event => {
      if (canApplyResponse(++wheelRequest, event.detail)) publishWheelState(event.detail);
    };
    const read = () => { ready = refreshWheel(); };
    window.addEventListener('app:wheel-update', update);
    const offReconnect = eventBus.on('ws:connected', read);
    const offDisconnect = eventBus.on('ws:disconnected', () => {
      wheelRead?.abort();
      wheelRequest++;
      publishWheelState(null);
    });
    stopUpdates = () => {
      offReconnect();
      offDisconnect();
      window.removeEventListener('app:wheel-update', update);
    };
    read();
  } else if (wheelState) receive(wheelState);
  else if (!wheelRead) ready = refreshWheel();
  return () => {
    subscribers.delete(subscriber);
    if (!subscribers.size) {
      stopUpdates();
      wheelRead?.abort();
      wheelRequest++;
      wheelState = null;
    }
  };
}

export function subscribeWheelPreview(emit) {
  return subscribeWheelState(state => {
    if (!state) return emit(null);
    const { entries, spin, lastResult } = state;
    emit({ entries: entries.map(({ label, weight }) => ({ label, weight })),
      spin: spin && { id: spin.id, index: spin.index, startedAt: spin.startedAt, durationMs: spin.durationMs, turns: spin.turns },
      lastResult: lastResult && { index: lastResult.index } });
  });
}

export function initWheelAdmin() {
  trackUnsavedItem(byId('wheelEntries'), '转盘选项', hasWheelDraft);
  byId('wheelCardTrigger').addEventListener('click', toggleWheelDetails);
  bindCopyUrl(byId('wheelOverlayUrl'), { onCopied: () => toast('转盘浏览器源地址已复制'), onError: showError });
  byId('wheelOpenUrlBtn').addEventListener('click', () => window.open(wheelOverlayUrl(), '_blank', 'noopener'));
  byId('wheelAddEntryBtn').addEventListener('click', addWheelEntry);
  byId('wheelSaveBtn').addEventListener('click', () => saveWheel().catch(showError));
  byId('wheelSpinBtn').addEventListener('click', () => spinWheel().catch(showError));
  const stop = subscribeWheelState((state, options) => {
    if (state) renderWheelState(state, options);
  }, showError);
  eventBus.once('app:shutdown', stop);
  byId('wheelOverlayUrl').textContent = wheelOverlayUrl();
  return ready;
}

function canApplyResponse(request, data) {
  // A reconnect can read the old state before an outstanding write reaches the service.
  if (data?.runtimeId && data.runtimeId === wheelState?.runtimeId && data.revision !== wheelState.revision) {
    return data.revision > wheelState.revision;
  }
  return request === wheelRequest;
}

async function refreshWheel() {
  const request = ++wheelRequest;
  wheelRead?.abort();
  const controller = new AbortController();
  wheelRead = controller;
  try {
    const response = await fetch('/api/wheel', { cache: 'no-store', signal: controller.signal });
    const payload = await readJsonResponse(response, '读取转盘设置失败');
    if (controller.signal.aborted || !canApplyResponse(request, payload.data)) return;
    if (!payload.ok) throw new Error(payload.error || '读取转盘设置失败');
    publishWheelState(payload.data);
  } catch (error) {
    if (controller.signal.aborted || request !== wheelRequest) return;
    publishWheelState(null);
    for (const listener of subscribers) listener.onError?.(error);
  } finally {
    if (wheelRead === controller) wheelRead = null;
  }
}

export function renderWheelState(state, options = {}) {
  const previousLimits = wheelLimits;
  wheelState = state || {
    entries: [],
    totalWeight: 0,
    spin: null,
    lastResult: null,
  };
  if (state?.limits) wheelLimits = state.limits;
  const entries = wheelState.entries?.length ? wheelState.entries
    : Array.from({ length: wheelLimits?.minEntries || 0 }, () => ({ label: '', weight: wheelLimits.minWeight }));
  const nextSavedEntries = JSON.stringify(entries.map((entry) => ({ label: String(entry.label || '').trim(), weight: Number(entry.weight) })));
  if (wheelLimits && (!previousLimits || options.syncEntries || (nextSavedEntries !== savedEntries && !hasWheelDraft()))) {
    byId('wheelEntries').replaceChildren();
    appendWheelEntries(entries);
  } else if (wheelLimits && ['maxLabelLength', 'minWeight', 'maxWeight'].some(key => wheelLimits[key] !== previousLimits[key])) {
    for (const row of byId('wheelEntries').children) {
      setWheelInputLimits(row.querySelector('.wheel-label-input'), row.querySelector('.wheel-weight-input'));
    }
  }
  savedEntries = nextSavedEntries;
  updateWheelControls();
  const spinning = Boolean(wheelState.spin);
  byId('wheelCardResult').textContent = spinning
    ? '转盘转动中…'
    : wheelState.lastResult?.label
      ? `抽中：${wheelState.lastResult.label}`
      : '尚未抽取';
  document.querySelector('[data-wheel-card]').classList.toggle('is-running', spinning);
}

function hasWheelDraft(entries = readWheelEntries()) {
  return Boolean(savedEntries) && JSON.stringify(entries) !== savedEntries;
}

function updateWheelControls() {
  const rows = byId('wheelEntries').children;
  const locked = Boolean(wheelState?.spin) || pending;
  for (const row of rows) {
    row.querySelector('.wheel-label-input').disabled = locked;
    row.querySelector('.wheel-weight-input').disabled = locked;
    row.querySelector('.wheel-remove-entry').disabled = locked || rows.length <= wheelLimits.minEntries;
  }
  updateWheelSummary();
}

function updateWheelSummary() {
  const entries = readWheelEntries();
  const total = entries.reduce((sum, entry) => sum + (Number.isInteger(entry.weight) && entry.weight > 0 ? entry.weight : 0), 0);
  byId('wheelTotalWeight').textContent = `总份数 ${total}`;
  const spinning = Boolean(wheelState?.spin);
  const locked = spinning || pending;
  const dirty = hasWheelDraft(entries);
  const canSpin = Boolean(wheelLimits) && (wheelState?.entries || []).length >= wheelLimits.minEntries;
  byId('wheelSpinBtn').disabled = locked || dirty || !canSpin;
  byId('wheelSaveBtn').disabled = locked;
  byId('wheelAddEntryBtn').disabled = locked || !wheelLimits || entries.length >= wheelLimits.maxEntries;
  byId('wheelStatus').textContent = spinning
    ? '转盘正在转动…'
    : pending
      ? '正在处理…'
      : dirty
        ? '选项有未保存的修改，请先保存再开始转动'
        : wheelState?.lastResult?.label
          ? `上次抽中：${wheelState.lastResult.label}`
          : canSpin
            ? '设置已就绪，可以开始转动'
            : '至少配置两个选项后开始';
}

function toggleWheelDetails() {
  const card = document.querySelector('[data-wheel-card]');
  const details = byId('wheelCardDetails');
  const trigger = byId('wheelCardTrigger');
  const expanded = details.hidden;
  details.hidden = !expanded;
  card.classList.toggle('is-collapsed', !expanded);
  trigger.setAttribute('aria-expanded', String(expanded));
  if (expanded) {
    byId('wheelEntries').querySelector('.wheel-label-input')?.focus();
  }
}

function setWheelInputLimits(labelInput, weightInput) {
  labelInput.maxLength = wheelLimits.maxLabelLength;
  weightInput.min = String(wheelLimits.minWeight);
  weightInput.max = String(wheelLimits.maxWeight);
}

function appendWheelEntries(entries) {
  const root = byId('wheelEntries');
  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'wheel-entry-row';
    const label = document.createElement('label');
    label.textContent = `内容 ${root.children.length + 1}`;
    const labelInput = document.createElement('input');
    labelInput.type = 'text';
    labelInput.className = 'wheel-label-input';
    labelInput.value = String(entry.label || '');
    labelInput.placeholder = '例如：唱一首歌';
    label.append(labelInput);
    const weight = document.createElement('label');
    weight.textContent = '份数';
    const weightInput = document.createElement('input');
    weightInput.type = 'number';
    setWheelInputLimits(labelInput, weightInput);
    weightInput.step = '1';
    weightInput.className = 'wheel-weight-input';
    weightInput.value = String(Number(entry.weight) || wheelLimits.minWeight);
    weight.append(weightInput);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'secondary wheel-remove-entry';
    remove.textContent = '删除';
    remove.addEventListener('click', () => {
      row.remove();
      renumberWheelEntries();
      updateWheelControls();
    });
    labelInput.addEventListener('input', updateWheelSummary);
    weightInput.addEventListener('input', updateWheelSummary);
    row.append(label, weight, remove);
    root.append(row);
  }
}

function addWheelEntry() {
  if (!wheelLimits || pending || wheelState?.spin) return;
  const rows = byId('wheelEntries').children;
  if (rows.length >= wheelLimits.maxEntries) return;
  appendWheelEntries([{ label: '', weight: wheelLimits.minWeight }]);
  updateWheelControls();
}

function renumberWheelEntries() {
  [...byId('wheelEntries').children].forEach((row, index) => {
    row.querySelector('label').firstChild.textContent = `内容 ${index + 1}`;
  });
}

function readWheelEntries() {
  return [...byId('wheelEntries').children].map((row) => ({
    label: row.querySelector('.wheel-label-input').value.trim(),
    weight: Number(row.querySelector('.wheel-weight-input').value),
  }));
}

async function saveWheel() {
  if (pending || wheelState?.spin) return;
  pending = true;
  const request = ++wheelRequest;
  updateWheelControls();
  try {
    const result = await api('/api/wheel/config', { entries: readWheelEntries() });
    if (canApplyResponse(request, result.data)) publishWheelState(result.data, { syncEntries: true });
    toast('转盘设置已保存');
  } finally {
    pending = false;
    updateWheelControls();
  }
}

async function spinWheel() {
  if (hasWheelDraft() || pending || wheelState?.spin) return;
  pending = true;
  const request = ++wheelRequest;
  updateWheelControls();
  try {
    const result = await api('/api/wheel/spin');
    if (canApplyResponse(request, result.data)) publishWheelState(result.data);
  } finally {
    pending = false;
    updateWheelControls();
  }
}

function wheelOverlayUrl() {
  return `${localOverlayOrigin()}/wheel`;
}

function byId(id) {
  return document.getElementById(id);
}
