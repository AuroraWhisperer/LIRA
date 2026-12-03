'use strict';

import { createOverlaySocket } from './socket-client.js';
import { isComponentPreview } from './component-preview-client.js';
import { mountSceneExtraClient } from './scene-extra-client.js';
import { readSceneAppearanceSettings } from '../shared/scene-appearance-settings-reader.js';
import { sameDisplayValue } from './same-display-value.js';

let socketController = null;
let snapshotRetryTimer = null;
let stateRevision = 0;
let currentState = null;
let renderedSpinId = '';
let rotation = 0;
let animationToken = 0;
let spinRequestPending = false;
const SNAPSHOT_RETRIES = 4;
let componentConfig = null;
let segmentsKey = '';

document.addEventListener('DOMContentLoaded', () => {
  if (isComponentPreview()) {
    byId('wheelStage').hidden = true;
    mountSceneExtraClient('wheel', {
      onConfig: applyAppearance,
      onData(state) {
        byId('wheelStage').hidden = !state;
        renderState(state);
      },
      onDispose() { animationToken += 1; },
    });
    return;
  }
  const centerButton = byId('wheelCenterButton');
  centerButton.addEventListener('click', spinFromWheel);
  centerButton.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    spinFromWheel();
  });
  connectSocket();
  window.addEventListener(
    'beforeunload',
    () => {
      stateRevision += 1;
      clearTimeout(snapshotRetryTimer);
      socketController?.dispose();
    },
    { once: true },
  );
});

async function loadState(attempt = 0) {
  const revision = ++stateRevision;
  clearTimeout(snapshotRetryTimer);
  try {
    const token = window.__API_TOKEN__;
    const response = await fetch('/api/wheel', {
      cache: 'no-store',
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    const payload = await response.json();
    if (revision !== stateRevision) return;
    if (!payload.ok) throw new Error(payload.error || '读取转盘状态失败');
    renderState(payload.data);
  } catch (_) {
    if (revision !== stateRevision) return;
    setMessage('等待转盘连接');
    if (attempt < SNAPSHOT_RETRIES) snapshotRetryTimer = setTimeout(() => loadState(attempt + 1), 350);
  }
}

function connectSocket() {
  if (socketController) return;
  socketController = createOverlaySocket({
    onOpen: () => loadState(),
    onClose: (_event, wasOpen) => {
      if (!wasOpen) {
        if (stateRevision === 0) void loadState();
        return;
      }
      stateRevision += 1;
      clearTimeout(snapshotRetryTimer);
    },
    onMessage: (payload) => {
      if (payload.type === 'snapshot' && payload.state?.settings) {
        applyAppearance(readSceneAppearanceSettings('wheel', payload.state.settings));
      }
      if (payload.type !== 'wheel:update') return;
      stateRevision += 1;
      clearTimeout(snapshotRetryTimer);
      renderState(payload.state);
    },
  });
  socketController.start();
}

function applyAppearance(config) {
  if (sameDisplayValue(config, componentConfig)) return;
  componentConfig = config;
  document.body.style.opacity = config.opacity ?? '';
  const rebuilt = renderEntries(currentState?.entries || []);
  if (rebuilt && !currentState?.spin && currentState?.lastResult) highlightResult(currentState.lastResult.index);
}

function renderEntries(entries) {
  const nextSegmentsKey = JSON.stringify([entries.map(entry => [entry.label, entry.weight]), componentConfig?.labelFontSize || 22]);
  const rebuilt = nextSegmentsKey !== segmentsKey;
  if (rebuilt) {
    drawSegments(entries);
    segmentsKey = nextSegmentsKey;
  }
  if (componentConfig) {
    byId('wheelMessage').hidden = componentConfig.showResult === false;
    byId('wheelLegend').style.color = componentConfig.textColor ?? '';
    for (const label of document.querySelectorAll('.wheel-label')) label.style.fill = componentConfig.textColor ?? '';
  }
  return rebuilt;
}

function renderState(state) {
  currentState = state || {
    entries: [],
    totalWeight: 0,
    spin: null,
    lastResult: null,
  };
  const entries = currentState.entries || [];
  renderEntries(entries);
  const spin = currentState.spin;
  setCenterBusy(Boolean(spin));
  if (spin && spin.id !== renderedSpinId) {
    renderedSpinId = spin.id;
    clearResultHighlight();
    animateSpin(spin, currentState.entries || []);
    return;
  }
  if (!spin) {
    animationToken += 1;
    if (currentState.lastResult) {
      rotation = resultAngle(currentState.lastResult.index, entries);
      byId('wheelGroup').style.transition = 'none';
      byId('wheelGroup').style.transform = `rotate(${rotation}deg)`;
      orientLabels();
      highlightResult(currentState.lastResult.index);
    } else clearResultHighlight();
  }
  if (!(currentState.entries || []).length) setMessage('等待主播配置转盘');
  else if (!spin && !currentState.lastResult) setMessage(isComponentPreview() ? '等待主播开始抽取' : '点击中心 GO 开始');
}

function drawSegments(entries) {
  const root = byId('wheelSegments');
  const legend = byId('wheelLegend');
  root.replaceChildren();
  legend.replaceChildren();
  byId('wheelStage').classList.toggle('has-legend', false);
  const total = entries.reduce((sum, entry) => sum + Number(entry.weight || 0), 0);
  if (!total) return;
  let cursor = -Math.PI / 2;
  entries.forEach((entry, index) => {
    const angle = Math.PI * 2 * (Number(entry.weight) / total);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.classList.add('wheel-segment');
    path.dataset.index = String(index);
    path.style.fill = palette[index % palette.length];
    path.setAttribute('d', segmentPath(cursor, cursor + angle));
    root.append(path);
    const middle = cursor + angle / 2;
    const label = createRadialLabel(entry.label, index, middle, angle);
    if (label) root.append(label);
    cursor += angle;
  });
  orientLabels();
}

function createRadialLabel(value, index, middle, angle) {
  const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
  let chars = Array.from(String(value || ''));
  const preferredSize = componentConfig?.labelFontSize || 22;
  // The text box spans radii 108–224; keep its corners inside the segment edges.
  const width = Math.max(0, 216 * Math.tan(Math.min(angle / 2, Math.PI / 4)) - 16);
  let fontSize = preferredSize;
  while (fontSize > 16 && Math.ceil(chars.length / Math.floor(width / fontSize)) * fontSize * 1.15 > 116) fontSize -= 1;
  if (Math.ceil(chars.length / Math.floor(width / fontSize)) * fontSize * 1.15 > 116) {
    const item = document.createElement('li');
    item.className = 'wheel-legend-item';
    item.dataset.index = String(index);
    item.style.setProperty('--entry-color', palette[index % palette.length]);
    item.textContent = `${index + 1}. ${value}`;
    byId('wheelLegend').append(item);
    byId('wheelStage').classList.toggle('has-legend', true);
    chars = [String(index + 1)];
    fontSize = Math.min(preferredSize, 22);
    if (width < 32) return null;
  }
  const point = polar(300, 300, 166, middle);
  const perLine = Math.floor(width / fontSize);
  const lineCount = Math.ceil(chars.length / perLine);
  label.classList.add('wheel-label');
  label.dataset.index = String(index);
  label.dataset.angle = String((middle * 180) / Math.PI + 90);
  label.setAttribute('x', String(point.x));
  label.setAttribute('y', String(point.y));
  label.style.fontSize = `${fontSize}px`;
  for (let line = 0; line < lineCount; line++) {
    const tspan = document.createElementNS('http://www.w3.org/2000/svg', 'tspan');
    tspan.setAttribute('x', String(point.x));
    tspan.setAttribute('dy', String(line === 0 ? -((lineCount - 1) * fontSize * 1.15) / 2 : fontSize * 1.15));
    tspan.textContent = chars.slice(line * perLine, (line + 1) * perLine).join('');
    label.append(tspan);
  }
  return label;
}

function orientLabels() {
  for (const label of document.querySelectorAll('.wheel-label')) {
    const angle = Number(label.dataset.angle);
    const visibleAngle = ((angle + rotation) % 360 + 360) % 360;
    const flip = visibleAngle > 90 && visibleAngle <= 270 ? 180 : 0;
    label.setAttribute('transform', `rotate(${angle + flip} ${label.getAttribute('x')} ${label.getAttribute('y')})`);
  }
}

function resultAngle(index, entries) {
  const total = entries.reduce((sum, entry) => sum + Number(entry.weight || 0), 0);
  const before = entries.slice(0, index).reduce((sum, entry) => sum + Number(entry.weight || 0), 0);
  return -((before + Number(entries[index].weight || 0) / 2) / total) * 360;
}

function animateSpin(spin, entries) {
  if (!entries.length) return;
  const elapsed = Math.max(0, Date.now() - Number(spin.startedAt));
  const remaining = Math.max(0, Number(spin.durationMs) - elapsed);
  const targetAngle = resultAngle(spin.index, entries);
  const target = rotation + Number(spin.turns || 5) * 360 + ((((targetAngle - rotation) % 360) + 360) % 360);
  const group = byId('wheelGroup');
  group.style.transition =
    remaining && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ? `transform ${remaining}ms cubic-bezier(.12,.72,.12,1)`
      : 'none';
  group.style.transform = `rotate(${target}deg)`;
  rotation = target;
  orientLabels();
  setMessage('转盘转动中…');
  const token = ++animationToken;
  window.setTimeout(() => {
    if (token !== animationToken) return;
    highlightResult(spin.index);
  }, remaining || 40);
}

function highlightResult(index) {
  document.querySelectorAll('.wheel-segment, .wheel-label, .wheel-legend-item').forEach((element) => {
    const selected = Number(element.dataset.index) === Number(index);
    element.classList.toggle('is-selected', selected);
    element.classList.toggle('is-dim', !selected);
  });
  const label = currentState?.entries?.[index]?.label || '已抽取';
  setMessage(`抽中：${label}`);
}

function clearResultHighlight() {
  document.querySelectorAll('.wheel-segment, .wheel-label, .wheel-legend-item').forEach((element) => {
    element.classList.toggle('is-selected', false);
    element.classList.toggle('is-dim', false);
  });
}

function segmentPath(start, end) {
  const startPoint = polar(300, 300, 270, start);
  const endPoint = polar(300, 300, 270, end);
  const largeArc = end - start > Math.PI ? 1 : 0;
  return `M 300 300 L ${startPoint.x} ${startPoint.y} A 270 270 0 ${largeArc} 1 ${endPoint.x} ${endPoint.y} Z`;
}

function polar(cx, cy, radius, angle) {
  return { x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) };
}
function setMessage(message) {
  byId('wheelMessage').textContent = message;
}
function byId(id) {
  return document.getElementById(id);
}

async function spinFromWheel() {
  if (spinRequestPending || currentState?.spin) return;
  if ((currentState?.entries || []).length < 2) {
    setMessage('请先等待主播配置至少两个选项');
    return;
  }
  spinRequestPending = true;
  const revision = ++stateRevision;
  clearTimeout(snapshotRetryTimer);
  setCenterBusy(true);
  try {
    const token = window.__API_TOKEN__;
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch('/api/wheel/spin', {
      method: 'POST',
      headers,
      body: '{}',
    });
    const payload = await response.json();
    if (revision !== stateRevision) return;
    if (!payload.ok) throw new Error(payload.error || '转盘暂时无法抽取');
    renderState(payload.data);
  } catch (error) {
    if (revision !== stateRevision) return;
    setCenterBusy(false);
    setMessage(error.message || '转盘暂时无法抽取');
  } finally {
    spinRequestPending = false;
  }
}

function setCenterBusy(busy) {
  const button = byId('wheelCenterButton');
  const hasEntries = (currentState?.entries || []).length >= 2;
  button.classList.toggle('is-busy', busy);
  button.setAttribute('aria-disabled', String(busy || !hasEntries));
  button.setAttribute('aria-busy', String(busy));
}

const palette = [
  '#e65f91',
  '#f1a04b',
  '#58b9c8',
  '#7568ca',
  '#c45aa8',
  '#56a878',
  '#efcf68',
  '#db6c63',
  '#6c9ee8',
  '#a875d0',
  '#4db3a4',
  '#dd7ab1',
];
