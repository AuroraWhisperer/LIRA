import { api, copyText, localOverlayOrigin, toast } from '../shared/utils.js';
import { readApiResponse } from '../shared/json-response.js';
import { NOW_PLAYING_DEFAULTS, NOW_PLAYING_PART_FIELDS, nowPlayingSize } from '../shared/now-playing-appearance.js';
import { parseHexColor } from '../shared/color-value.js';
import { createNowPlayingRenderer } from '../shared/now-playing-renderer.js';
import { eventBus, Events } from '../shared/event-bus.js';
import { stateService } from './state.js';
import { NOW_PLAYING_PREVIEW_SAMPLE, nowPlayingPreviewMode, setNowPlayingPreviewMode, subscribeNowPlayingPreview } from './now-playing-canvas-data.js';
import { isPanelVisible, observePanelVisibility } from './panel-visibility.js';
import { observeAuthorizedAccount } from './authorized-account.js';
import { createComponentConfigController, componentSaveMessage } from './component-config-controller.js';
import { createSceneExtraPreview } from './scene-extra-preview.js';
import { addStyleToCanvas } from './component-style-client.js';
import { saveComponentWithFeedback } from './component-save-feedback.js';
import { bindComponentAutosave } from './settings-autosave.js';

const SOURCE_LABELS = {
  internal: '内置播放器', 'qq-client': 'QQ 音乐', 'netease-client': '网易云音乐', 'kugou-client': '酷狗音乐', wesing: '全民 K 歌',
};
let initialized = false;

export function initNowPlaying() {
  const root = document.getElementById('nowPlayingPage');
  if (!root || initialized) return;
  initialized = true;
  const requests = new AbortController();
  const signal = requests.signal;
  const elements = Object.fromEntries(['Parameters', 'Preview', 'TextPreview', 'PreviewMode', 'RecordEmpty', 'TextEmpty', 'PreviewStatus',
    'RecordParameters', 'TextParameters', 'BehaviorParameters', 'SourceStatus', 'SourceSettings', 'Save', 'Reload', 'Discard', 'SaveState']
    .map(name => [name, document.getElementById(`nowPlaying${name}`)]));
  let account = '';
  let canvasEditor;
  let track = null;
  let connected = !stateService.hasConnected || stateService.ws?.readyState === 1;
  elements.PreviewMode.value = nowPlayingPreviewMode;
  let source = stateService.getAppState()?.lyricSource?.source;
  const widgets = [
    { part: 'record', title: '唱片', preview: elements.Preview, parameters: elements.RecordParameters, empty: elements.RecordEmpty },
    { part: 'text', title: '歌名 / 歌手', preview: elements.TextPreview, parameters: elements.TextParameters, empty: elements.TextEmpty },
  ];
  for (const widget of widgets) widget.renderer = createNowPlayingRenderer(widget.preview, { part: widget.part });
  const controller = createComponentConfigController({
    initial: NOW_PLAYING_DEFAULTS,
    read: async () => {
      const response = await fetch('/api/now-playing/config', { cache: 'no-store', signal });
      const payload = await readApiResponse(response, '歌曲信息外观读取失败，请重试。');
      return payload.data;
    },
    persist: async (_draft, patch) => {
      const { data } = await api('/api/now-playing/config', { patch }, { notifyError: false, signal });
      return data;
    },
  });
  const panels = widgets.map(widget => createSceneExtraPreview('now-playing', {
    controller, embedded: true, hideStyleControl: true, fieldKeys: NOW_PLAYING_PART_FIELDS[widget.part],
  }).createPanel(widget.parameters, controller));
  panels.push(createSceneExtraPreview('now-playing', { controller, embedded: true,
    fieldKeys: ['nowPlayingHideOnPause', 'nowPlayingHideWhenEmpty', 'nowPlayingOpacity'],
  }).createPanel(elements.BehaviorParameters, controller));
  const actionButtons = [...root.querySelectorAll('[data-now-playing-canvas], [data-now-playing-copy]')];
  const styleButtons = [...root.querySelectorAll('[data-now-playing-style]')];
  const thumbnails = styleButtons.map(button => {
    const thumbnail = createNowPlayingRenderer(button.querySelector('.now-playing-style-art'), { part: 'record' });
    thumbnail.updateConfig({ ...NOW_PLAYING_DEFAULTS, style: button.dataset.nowPlayingStyle,
      nowPlayingRecordSize: 80, nowPlayingShowTitle: false, nowPlayingShowArtist: false, nowPlayingRotation: false });
    thumbnail.updateState(NOW_PLAYING_PREVIEW_SAMPLE);
    button.addEventListener('click', () => controller.edit({ style: button.dataset.nowPlayingStyle }), { signal });
    return thumbnail;
  });

  function renderPreview() {
    const config = controller.getState().draft;
    const previewColor = parseHexColor(config.nowPlayingShowTitle ? config.nowPlayingTitleColor : config.nowPlayingArtistColor);
    const channels = previewColor ? [previewColor.r, previewColor.g, previewColor.b].map(value => {
      const channel = value / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    }) : [0, 0, 0];
    elements.TextPreview.parentElement.classList.toggle('is-light-text',
      channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722 > 0.179);
    const [width, height] = nowPlayingSize({ ...config, nowPlayingPart: 'record' });
    elements.Preview.style.width = `${width}px`;
    elements.Preview.style.aspectRatio = `${width} / ${height}`;
    elements.TextPreview.style.height = `${nowPlayingSize({ ...config, nowPlayingPart: 'text' })[1]}px`;
    for (const widget of widgets) {
      const hidden = (!track?.trackTitle && config.nowPlayingHideWhenEmpty)
        || (track?.trackTitle && !track.playing && config.nowPlayingHideOnPause)
        || (widget.part === 'record' ? !config.nowPlayingShowRecord
          : !config.nowPlayingShowTitle && (!config.nowPlayingShowArtist || !track?.artists?.length));
      widget.renderer.updateConfig(config);
      widget.renderer.updateState(track);
      widget.empty.hidden = !hidden;
      widget.empty.textContent = !track?.trackTitle && config.nowPlayingHideWhenEmpty
        ? '暂无歌曲'
        : track?.trackTitle && !track.playing && config.nowPlayingHideOnPause ? '暂停时隐藏' : '显示内容已关闭。';
    }
    elements.PreviewStatus.textContent = !connected ? '连接已中断，正在等待重新连接。'
      : track === NOW_PLAYING_PREVIEW_SAMPLE ? '示例歌曲，仅用于调试样式。'
      : !track?.trackTitle ? '尚未捕捉到歌曲，可切换到示例歌曲调试样式。' : track.playing ? '正在播放 · 已跟随当前歌曲' : '歌曲已暂停，可切换到示例歌曲调试样式。';
    elements.SourceStatus.textContent = `当前跟随：${SOURCE_LABELS[source] || '正在检测'}`;
  }

  const stopController = controller.subscribe(state => {
    elements.Parameters.disabled = !state.loaded || state.saving;
    for (const button of styleButtons) {
      button.disabled = !state.loaded || state.saving;
      button.setAttribute('aria-pressed', String(button.dataset.nowPlayingStyle === state.draft.style));
    }
    elements.Save.disabled = !state.loaded || !state.dirty || state.saving;
    elements.Reload.disabled = !account || state.loading || state.saving;
    elements.Discard.disabled = !state.dirty || state.saving;
    for (const button of actionButtons) button.disabled = !state.loaded || state.saving;
    elements.SaveState.textContent = account ? componentSaveMessage(state) : '请先连接已授权的 LIRA 账号。';
    renderPreview();
  });
  elements.PreviewMode.addEventListener('change', () => setNowPlayingPreviewMode(elements.PreviewMode.value), { signal });
  elements.SourceSettings.addEventListener('click', () => {
    document.getElementById('desktopLyricFeatureTab')?.click();
    const sourceControls = document.getElementById('desktopLyricSourceControls');
    const sourceSection = sourceControls?.closest('details');
    if (sourceSection) sourceSection.open = true;
    sourceControls?.scrollIntoView({ block: 'start' });
  }, { signal });
  elements.Save.addEventListener('click', () => saveComponentWithFeedback(controller, '歌曲信息外观'), { signal });
  elements.Reload.addEventListener('click', () => { void controller.reload(); }, { signal });
  elements.Discard.addEventListener('click', () => controller.discard(), { signal });
  async function saveDraft() {
    if (!controller.getState().dirty || await controller.save()) return true;
    toast(controller.getState().error || '外观保存失败，请重试。');
    return false;
  }
  for (const widget of widgets) {
    const canvasButton = root.querySelector(`[data-now-playing-canvas="${widget.part}"]`);
    canvasButton.addEventListener('click', async () => {
      if (!await saveDraft()) return;
      canvasButton.disabled = true;
      try {
        canvasEditor = await addStyleToCanvas({ type: 'now-playing', name: widget.title,
          config: { ...controller.getState().saved, nowPlayingPart: widget.part } });
      } catch (error) { toast(error.message || '无法添加到画布，请重试。'); }
      finally { canvasButton.disabled = !controller.getState().loaded; }
    }, { signal });
    root.querySelector(`[data-now-playing-copy="${widget.part}"]`).addEventListener('click', async () => {
      if (!await saveDraft()) return;
      try {
        const [width, height] = nowPlayingSize({ ...controller.getState().saved, nowPlayingPart: widget.part });
        await copyText(`${localOverlayOrigin(location)}/now-playing?part=${widget.part}`);
        toast(`${widget.title}浏览器源地址已复制；尺寸设为 ${width} × ${height}`);
      } catch (error) { toast(error.message || '复制失败，请重试。'); }
    }, { signal });
  }
  let stopTrack;
  function showTrack(data) {
    if (elements.PreviewMode.value !== nowPlayingPreviewMode) elements.PreviewMode.value = nowPlayingPreviewMode;
    track = data?.nowPlaying;
    source = stateService.getAppState()?.nowPlaying?.source || source;
    renderPreview();
  }
  function syncTrack() {
    if (connected && isPanelVisible(root)) {
      stopTrack ??= subscribeNowPlayingPreview(showTrack);
    } else {
      stopTrack?.();
      stopTrack = null;
      showTrack(null);
    }
  }
  const stopVisibility = observePanelVisibility(root, syncTrack);
  const stopDisconnect = eventBus.on('ws:disconnected', () => { connected = false; syncTrack(); });
  const stopConnect = eventBus.on(Events.STATE_LOADED, ({ isConnectionSnapshot }) => {
    if (isConnectionSnapshot) { connected = true; syncTrack(); }
  });
  window.addEventListener('app:lyric-source', event => {
    source = event.detail?.source;
    renderPreview();
  }, { signal });
  window.addEventListener('app:now-playing-config', event => {
    if (account && controller.getState().loaded && event.detail) controller.receive(event.detail);
  }, { signal });
  const stopAccount = observeAuthorizedAccount(next => {
    if (next === account) return;
    account = next;
    canvasEditor?.close();
    canvasEditor = null;
    controller.reset();
    if (account) void controller.reload();
  });
  const autosave = bindComponentAutosave(controller, { root, draftLabel: '歌曲信息组件',
    saveButton: elements.Save, discardButton: elements.Discard, status: elements.SaveState,
    actions: root.querySelector('.now-playing-savebar') });
  window.addEventListener('pagehide', () => {
    autosave.dispose();
    requests.abort();
    stopVisibility();
    stopTrack?.();
    stopDisconnect();
    stopConnect();
    stopAccount();
    stopController();
    panels.forEach(panel => panel.dispose());
    widgets.forEach(widget => widget.renderer.dispose());
    thumbnails.forEach(thumbnail => thumbnail.dispose());
    canvasEditor?.close();
  }, { once: true });
  return controller;
}
