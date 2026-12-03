import { FLOATING_LYRIC_DEFAULTS, normalizeFloatingLyricAppearance } from '../lyrics/floating-lyric-appearance.js';
import { ensureSavedFontOption, registerFontSelect } from '../shared/font-library.js';
import { bindRangeNumber, disposeParameterRanges, formatRangeNumber, initParameterRanges, refreshParameterRange } from '../shared/parameter-range.js';

const APPEARANCE_KEY = 'admin.floatingLyrics.appearance:v1';

function readAppearance() {
  try {
    const saved = localStorage.getItem(APPEARANCE_KEY);
    return saved ? normalizeFloatingLyricAppearance(JSON.parse(saved)) : FLOATING_LYRIC_DEFAULTS;
  } catch {
    return FLOATING_LYRIC_DEFAULTS;
  }
}

export function createFloatingLyricEditor(root, state) {
  if (!root) return;
  const bridge = window.floatingLyrics;
  const events = new AbortController();
  const { signal } = events;
  const windowButton = root.querySelector('#floatingLyricWindowToggle');
  const lockButton = root.querySelector('#floatingLyricLockToggle');
  const statusLabel = root.querySelector('#floatingLyricWindowStatus');
  const storageError = root.querySelector('#floatingLyricStorageError');
  const alignment = root.querySelector('[data-floating-field="alignment"]');
  const font = root.querySelector('[data-floating-field="fontFamily"]');
  const releaseFont = registerFontSelect(font);
  const releaseRanges = [];
  let appearance = readAppearance();
  let status = { open: false, locked: false };
  let statusVersion = 0;
  let pending = null;
  let windowError = '';

  function publish(kind, value) {
    if (status.open && value != null) bridge.publish(kind, value);
  }

  function renderLayoutControls() {
    const single = appearance.layout === 'single';
    for (const row of root.querySelectorAll('[data-floating-orientation]')) {
      row.hidden = row.dataset.floatingOrientation !== appearance.orientation;
    }
    root.querySelector('[data-floating-layout="double"]').hidden = single;
    for (const option of alignment.options) {
      if (option.dataset.verticalLabel) {
        option.label = appearance.orientation === 'vertical' ? option.dataset.verticalLabel : option.textContent;
      }
    }
    alignment.querySelector('[value="stagger"]').hidden = single;
    alignment.value = single && appearance.alignment === 'stagger' ? 'center' : appearance.alignment;
  }

  function edit(key, value, notifyWindow = true) {
    if (value === appearance[key]) return;
    const next = normalizeFloatingLyricAppearance({ ...appearance, [key]: value });
    if (next[key] === appearance[key]) return;
    appearance = next;
    if (key === 'orientation' || key === 'layout') renderLayoutControls();
    try {
      localStorage.setItem(APPEARANCE_KEY, JSON.stringify(appearance));
      storageError.hidden = true;
    } catch {
      storageError.hidden = false;
    }
    if (notifyWindow) publish('appearance', appearance);
  }

  ensureSavedFontOption(font, appearance.fontFamily);
  for (const input of root.querySelectorAll('[data-floating-field]')) {
    const key = input.dataset.floatingField;
    if (input.type === 'radio') input.checked = input.value === appearance[key];
    else if (input.type === 'checkbox') input.checked = appearance[key];
    else input.value = appearance[key];

    if (input.type === 'range') {
      const number = input.closest('.range-row').querySelector('input[type="number"]');
      const scale = key === 'opacity' ? 100 : 1;
      number.value = formatRangeNumber(input.value, scale);
      releaseRanges.push(bindRangeNumber(input, number, scale));
      const syncNumber = () => {
        refreshParameterRange(input);
        edit(key, input.valueAsNumber);
      };
      number.addEventListener('input', syncNumber, { signal });
      number.addEventListener('change', syncNumber, { signal });
    }

    const sync = () => {
      if (input.type === 'radio' && !input.checked) return;
      const value = input.type === 'range' ? input.valueAsNumber : input.type === 'checkbox' ? input.checked : input.value;
      edit(key, value);
    };
    input.addEventListener('input', sync, { signal });
    input.addEventListener('change', sync, { signal });
  }
  renderLayoutControls();
  initParameterRanges(root);

  function renderStatus() {
    windowButton.disabled = !bridge || Boolean(pending);
    lockButton.disabled = windowButton.disabled || !status.open;
    windowButton.textContent = status.open ? '关闭窗口' : '打开窗口';
    lockButton.setAttribute('aria-pressed', String(status.locked));
    lockButton.title = status.locked ? '解锁窗口' : '锁定窗口';
    const primary = status.locked ? lockButton : windowButton;
    for (const button of [windowButton, lockButton]) {
      const emphasized = button === primary && (!status.open || status.locked);
      button.classList.toggle('primary', emphasized);
      button.classList.toggle('secondary', !emphasized);
    }
    statusLabel.dataset.open = String(status.open);
    if (!bridge) statusLabel.textContent = '请在桌面客户端打开';
    else if (windowError) statusLabel.textContent = windowError;
    else if (!status.open) statusLabel.textContent = '已关闭';
    else statusLabel.textContent = status.locked ? '鼠标穿透' : '拖动空白处移动，拖动四角缩放';
  }

  function receiveStatus(next) {
    if (signal.aborted) return;
    const opened = next.open && !status.open;
    status = next;
    statusVersion++;
    windowError = '';
    renderStatus();
    if (opened) {
      const snapshot = state.getAppState();
      publish('appearance', appearance);
      publish('timeline', snapshot?.lyricTimeline);
      publish('state', snapshot?.lyricState);
    }
  }

  function request(action, failure) {
    const version = statusVersion;
    windowError = '';
    pending = action().then(next => {
      // A native status event can arrive before an older IPC reply.
      if (version === statusVersion) receiveStatus(next);
    }).catch(() => {
      if (version === statusVersion) windowError = failure;
    }).finally(() => {
      pending = null;
      if (!signal.aborted) renderStatus();
    });
    renderStatus();
    return pending;
  }

  async function open() {
    await pending;
    if (bridge && !pending && !signal.aborted && !status.open) {
      await request(() => bridge.open(), '未能打开窗口，请重试。');
    }
  }

  const unsubscribe = bridge?.onStatus(receiveStatus);
  const unsubscribeScale = bridge?.onScaleChanged?.(percent => {
    edit('scalePercent', percent, false);
    const range = root.querySelector('[data-floating-field="scalePercent"]');
    range.value = appearance.scalePercent;
    range.closest('.range-row').querySelector('input[type="number"]').value = range.value;
    refreshParameterRange(range);
  });
  if (bridge) {
    for (const kind of ['state', 'timeline']) {
      window.addEventListener(`app:lyric-${kind}`, event => publish(kind, event.detail), { signal });
    }
    windowButton.addEventListener('click', () => {
      if (status.open) void request(() => bridge.close(), '未能关闭窗口，请重试。');
      else void open();
    }, { signal });
    lockButton.addEventListener('click', () => {
      void request(() => bridge.setLocked(!status.locked), '未能切换窗口锁定状态，请重试。');
    }, { signal });
    void request(() => bridge.getStatus(), '未能读取窗口状态，请重新打开窗口。');
  } else renderStatus();

  return {
    open,
    dispose() {
      events.abort();
      unsubscribe?.();
      unsubscribeScale?.();
      releaseFont();
      for (const release of releaseRanges) release();
      disposeParameterRanges(root);
    },
  };
}
