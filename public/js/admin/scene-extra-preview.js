import { SCENE_EXTRA_COMPONENTS, createSceneExtraDefaults } from '../shared/scene-extra-components.js';
import { previewElement } from './component-preview-elements.js';
import { syncComponentFieldValue, subscribeComponentFields } from './component-preview-panel.js';
import { sceneExtraPreviewData } from './scene-extra-preview-data.js';
import { SCENE_COMPONENTS } from '../shared/scene-components.js';
import { COMPONENT_RESOURCE_PRESETS, isExternalComponentStyle } from '../shared/component-resource-style.js';
import { BACKGROUND_FIELDS } from '../shared/background-appearance.js';
import { getRibbonDecorationStyle } from '../shared/gift-wish-ribbon-appearance.js';
import { mountBackgroundParameters } from './background-parameter-view.js';
import { BUNNY_OPENING_FIELDS, openingAppearanceFields } from '../shared/opening-appearance.js';
import { mountOpeningCanvasSettings } from './opening-canvas-settings.js';
import { SONG_BOARD_THEME_FIELDS } from '../shared/song-board-theme-fields.js';
import { mountSongBoardCanvasPresets } from './song-board-settings.js';
import { enhanceColorControls } from '../shared/color-control.js';
import { initParameterRanges, refreshParameterRange, disposeParameterRanges } from '../shared/parameter-range.js';
import { appendSceneParameterControl, groupSceneExtraParameters } from './scene-extra-parameter-layout.js';
import { ensureSavedFontOption, registerFontSelect } from '../shared/font-library.js';
import { RANKING_FLAGS, rankingSelection, singleRankingId } from '../shared/live-rankings.js';
import { mountGiftMotionCanvasSettings } from './gift-motion-canvas-settings.js';
import { mountMedallionCanvasTrigger } from './gift-medallion-settings.js';
import { mountAdvancedLyricCanvasSettings } from './advanced-lyric-canvas-settings.js';
import { NOW_PLAYING_PART_FIELDS, nowPlayingSize } from '../shared/now-playing-appearance.js';
import { createNowPlayingPreviewControl } from './now-playing-preview-control.js';
import { hasInstalledAppearance } from '../shared/scene-shared-appearance.js';
import { BLINDBOX_STYLES, normalizeBlindboxStyle } from '../shared/blindbox-styles.js';
import { createSongBoardCanvasData } from './song-board-canvas-data.js';
import { createBlindboxCanvasData } from './blindbox-preview-data.js';

const BLINDBOX_CLASSIC_THEME_FIELDS = ['themeBackground', 'themeOpacity', 'themeText', 'themePrimary', 'themeAccent',
  'themeRadius', 'backdropBlur', 'glowIntensity', 'enableGradient', 'gradientEnd'];

function buildBlindboxCanvasThumb(styleId) {
  const thumb = previewElement('span', 'blindbox-style-thumb');
  thumb.dataset.thumb = styleId;
  thumb.setAttribute('aria-hidden', 'true');
  if (styleId === 'porcelain') {
    const split = previewElement('span', 'bb-th-split');
    const left = previewElement('span', 'bb-th-left');
    left.append(previewElement('span', 'bb-th-line'), previewElement('span', 'bb-th-kpi'), previewElement('span', 'bb-th-sub'));
    const right = previewElement('span', 'bb-th-right');
    for (let i = 0; i < 3; i += 1) {
      const row = previewElement('span', 'bb-th-row');
      row.append(previewElement('span', 'bb-th-dot'), previewElement('span', 'bb-th-bar'));
      right.append(row);
    }
    split.append(left, right);
    thumb.append(split);
    return thumb;
  }
  if (styleId === 'layers') {
    const top = previewElement('span', 'bb-th-top');
    top.append(previewElement('span', 'bb-th-slab-title'), previewElement('span', 'bb-th-slab-kpi'));
    const slabs = previewElement('span', 'bb-th-slabs');
    for (let i = 0; i < 3; i += 1) {
      const slab = previewElement('span', 'bb-th-slab');
      slab.append(previewElement('span', 'bb-th-dot'), previewElement('span', 'bb-th-bar'));
      slabs.append(slab);
    }
    thumb.append(top, slabs);
    return thumb;
  }
  const head = previewElement('span', 'bb-th-head');
  head.append(previewElement('span', 'bb-th-line'), previewElement('span', 'bb-th-kpi'));
  if (styleId === 'podium') {
    const seats = previewElement('span', 'bb-th-seats');
    for (let i = 0; i < 3; i += 1) {
      const seat = previewElement('span', 'bb-th-seat');
      seat.append(previewElement('span', 'bb-th-seat-rank'), previewElement('span', 'bb-th-bar'));
      seats.append(seat);
    }
    thumb.append(head, seats);
    return thumb;
  }
  const rows = previewElement('span', 'bb-th-rows');
  const badgeClass = styleId === 'prism' ? 'bb-th-ring' : 'bb-th-dot';
  for (let i = 0; i < 3; i += 1) {
    const row = previewElement('span', 'bb-th-row');
    row.append(previewElement('span', badgeClass), previewElement('span', 'bb-th-bar'));
    rows.append(row);
  }
  thumb.append(head, rows);
  return thumb;
}

export function createSceneExtraPreview(type, { controller, startPreviewData, readSongLibrary, readBlindboxStats, setBlindboxMode, setNowPlayingMode, openingSettings, embedded = false, hideStyleControl = false, fieldKeys, fieldDefaults, previewHint, restrictResourceStyle = false } = {}) {
  const definition = SCENE_EXTRA_COMPONENTS[type];
  const startSongBoard = type === 'songlist' && readSongLibrary && createSongBoardCanvasData(startPreviewData, readSongLibrary);
  const blindbox = type === 'blindbox' && startPreviewData ? createBlindboxCanvasData(startPreviewData, readBlindboxStats, setBlindboxMode) : null;
  const previewFields = type === 'guard-thanks' ? {
    tier: { label: '预览等级', type: 'select', default: 'captain', options: { captain: '舰长', admiral: '提督', governor: '总督' } },
    userName: { label: '预览观众', type: 'text', default: '观众A', maxLength: 100 },
    months: { label: '预览月数', type: 'number', default: 1, min: 1, max: 999, step: 1 },
  } : blindbox ? { previewMode: { label: '预览数据', type: 'select', default: 'live', options: { live: '今日数据', sample: '示例预览' } } } : {};
  const previewValues = Object.fromEntries(Object.entries(previewFields).map(([key, field]) => [key, field.default]));
  const previewListeners = new Set();
  const previewPanels = new Set();
  let bunnyPreview;
  function previewBunny(draft) {
    bunnyPreview = draft;
    for (const refresh of previewListeners) refresh();
  }
  let previousPreviewInput;
  if (!controller) {
    const draft = createSceneExtraDefaults(type);
    const getState = () => ({ draft: structuredClone(draft), saved: structuredClone(draft), loaded: true, dirty: false });
    controller = { getState, subscribe(listener) { listener(getState()); return () => {}; } };
  }
  return { id: type, title: definition.title, controller, sceneOnly: true,
    url: new URL(SCENE_COMPONENTS[type].rendererUrl, location.href).href,
    size: config => type === 'now-playing' ? nowPlayingSize(config)
      : definition.variants.find(variant => variant.value === config?.[definition.variantKey])?.size || definition.size,
    projectConfig: config => {
      if (type === 'opening' && startPreviewData && !hasInstalledAppearance(config)) {
        // The opening data profile supplies both shared settings and unsaved preview edits.
        return Object.fromEntries(Object.entries(config).filter(([key]) => !Object.hasOwn(BUNNY_OPENING_FIELDS, key)));
      }
      if (type === 'gift-frame' && config.mediaStyle?.giftCaption) {
        const { enabled, thresholdRmb, ...appearance } = config;
        return appearance;
      }
      if (type !== 'lyrics') return config;
      const { advancedLyricSavedPresets: _presets, ...appearance } = config;
      return { ...appearance, desktopLyricHideOnPause: 'false', advancedLyricHideOnPause: 'false',
        ...(config.lyricLayer === 'advanced' ? { advancedLyricEnabled: 'true' }
          : config.lyricLayer === 'basic' ? { desktopLyricEnabled: 'true' } : {}) };
    },
    startData({ emit, controller: target = controller }) {
      if (startSongBoard) return startSongBoard({ emit });
      if (blindbox) return blindbox.startData({ emit, controller: target });
      const sample = type === 'games' ? { preview: true, session: null } : sceneExtraPreviewData(type);
      let display;
      let previous;
      const receive = (value) => {
        display = value;
        let source = display?.previewData?.[type] || sample;
        if (type === 'opening') source = { ...source, enabled: true, preview: true, previewMuted: !display?.previewData?.opening?.enabled,
          ...(bunnyPreview ? { styles: { ...source.styles, 'bunny-loading': bunnyPreview } } : {}) };
        const input = type === 'guard-thanks' ? display?.previewData?.[type]?.events?.[0] : null;
        const inputKey = JSON.stringify(input);
        // 客户端样例改变时才回填，避免轮询覆盖画布中的预览输入。
        if (input && inputKey !== previousPreviewInput) {
          previousPreviewInput = inputKey;
          for (const [key, field] of Object.entries(previewFields)) previewValues[key] = input[key] ?? field.default;
          for (const sync of previewPanels) sync();
        }
        const data = type === 'guard-thanks' && source.preview
          ? { ...source, events: source.events.map(event => ({ ...event, ...previewValues })) } : source;
        const serialized = JSON.stringify(data);
        if (serialized === previous) return;
        previous = serialized;
        emit(data);
      };
      const refresh = () => receive(display);
      previewListeners.add(refresh);
      const stopConfig = type === 'gift-wishes' ? target.subscribe(refresh) : null;
      const stop = startPreviewData?.(receive);
      if (!startPreviewData) receive(null);
      return () => { previewListeners.delete(refresh); stopConfig?.(); stop?.(); };
    },
    createPanel(host, target = controller) {
      const fields = new Map();
      const disposeFontPickers = [];
      const grid = previewElement('div', 'scene-extra-parameters');
      const initialConfig = target.getState().draft;
      if (type === 'gift-frame' && initialConfig.mediaStyle?.giftCaption) return mountMedallionCanvasTrigger(host, target);
      const nativeSettings = !hasInstalledAppearance(initialConfig);
      let rankingInput; let rankingLabel; let legacyRanking;
      let blindboxStyleButtons = null; let blindboxStyleDesc = null;
      if (type === 'live-rankings' && !fieldKeys) {
        rankingLabel = previewElement('label');
        rankingLabel.append(previewElement('span', 'desktop-lyric-control-copy', '榜单'));
        rankingInput = previewElement('select');
        rankingInput.setAttribute('aria-label', '榜单');
        legacyRanking = previewElement('option', '', '原多榜布局');
        legacyRanking.value = ''; legacyRanking.disabled = true;
        rankingInput.append(legacyRanking);
        for (const board of definition.variants) {
          const option = previewElement('option', '', board.label);
          option.value = board.value; rankingInput.append(option);
        }
        rankingInput.addEventListener('change', () => target.edit(rankingSelection(rankingInput.value)));
        appendSceneParameterControl(rankingLabel, rankingInput);
        grid.append(rankingLabel);
      }
      const openingFields = type === 'opening' ? openingAppearanceFields(
        initialConfig.resourceStyle?.preset === 'moonlit-opening' ? 'moonlit-fan' : initialConfig.style) : {};
      for (const [key, field] of Object.entries({ ...definition.fields, ...openingFields, ...previewFields })) {
        if (type === 'opening' && Object.hasOwn(BUNNY_OPENING_FIELDS, key)) continue;
        if (fieldKeys && !fieldKeys.includes(key)) continue;
        if (type === 'live-rankings' && (Object.values(RANKING_FLAGS).includes(key) || ['nearby', 'pageSize', 'pageSeconds'].includes(key))) continue;
        if (hideStyleControl && key === 'style') continue;
        if (type === 'background' && Object.hasOwn(BACKGROUND_FIELDS, key)) continue;
        // Keep the legacy config key, but don't offer a color the song board doesn't render.
        if (type === 'songlist' && key === 'songBoardThemePrimary') continue;
        // Interaction output stays transparent; saved background keys remain compatible.
        if (type === 'interactions' && ['interactionBackgroundColor', 'interactionBackgroundOpacity'].includes(key)) continue;
        if (type === 'blindbox' && key === 'hideLoss') continue;
        // Keep legacy scene fields readable; text colors now belong to each saved wish.
        if (type === 'gift-wishes' && ['textPendingColor', 'textReceivedColor', 'ribbonDecorations'].includes(key)) continue;
        // Preserve the legacy setting in saved scenes; font fallback is automatic now.
        if (type === 'lyrics' && key === 'desktopLyricFallbackFontFamily') continue;
        if (type === 'lyrics' && key.startsWith('advancedLyric') && key !== 'advancedLyricEnabled') continue;
        const previewOnly = Object.hasOwn(previewFields, key);
        const isBlindboxStyle = type === 'blindbox' && key === 'blindboxStyle';
        const label = previewElement(field.allowEmpty || isBlindboxStyle ? 'div' : 'label');
        if (!isBlindboxStyle) label.append(previewElement('span', 'desktop-lyric-control-copy', field.label));
        let inherit;
        const fontFamily = ['desktopLyricFontFamily', 'nowPlayingFontFamily', 'songBoardFontFamily', 'overlayFontFamily'].includes(key);
        const input = previewElement(fontFamily ? 'select' : ['select', 'textarea'].includes(field.type) ? field.type : 'input');
        input.setAttribute('aria-label', field.label);
        const cents = type === 'gift-feed' && (key.startsWith('threshold') || key === 'minGiftAmountCents');
        const scale = field.displayScale || 1;
        if (fontFamily) {
          disposeFontPickers.push(registerFontSelect(input, { maxLength: nativeSettings && field.settingsText ? undefined : field.maxLength }));
        } else if (field.type === 'select') {
          for (const [value, title] of Object.entries(field.options)) {
            const option = previewElement('option', '', title); option.value = value; input.append(option);
          }
        } else if (field.type === 'textarea') input.rows = 3;
        else input.type = field.type;
        if (field.opacity) input.dataset.colorOpacity = field.opacity;
        if (previewOnly) input.dataset.previewParameter = key;
        else input.dataset.componentParameter = key;
        if (field.type === 'number') {
          input.min = String(field.min * scale / (cents ? 100 : 1));
          const max = nativeSettings ? field.settingsMax ?? field.max : field.max;
          input.max = String(max * scale / (cents ? 100 : 1));
          input.step = String(field.step * scale / (cents ? 100 : 1));
          input.required = !field.optional;
          input.dataset.autosaveOptional = String(Boolean(field.optional));
        }
        if (field.maxLength && !(nativeSettings && field.settingsText)) input.maxLength = field.maxLength;
        input.addEventListener('blur', () => render(target.getState()));
        const editsOpacity = Object.values(definition.fields).some(field => field.opacity === key);
        const saveEvent = fontFamily || !editsOpacity && ['select', 'checkbox', 'number'].includes(field.type) ? 'change' : 'input';
        const save = () => {
          if (!input.checkValidity()) return;
          let value = field.type === 'checkbox' ? input.checked : input.value;
          if (field.type === 'number' && !(field.optional && value === '')) value = cents ? Math.round(Number(value) * 100) : Number(value) / scale;
          if (previewOnly) {
            if (blindbox) { blindbox.setMode(value); return; }
            previewValues[key] = key === 'userName' ? value.trim() || field.default : value;
            for (const listener of previewListeners) listener();
          } else {
            const draft = target.getState().draft;
            const preset = COMPONENT_RESOURCE_PRESETS[draft.resourceStyle?.preset];
            target.edit({ [key]: typeof field.default === 'string' ? String(value) : value,
              ...(type === 'gift-wishes' && key === 'ribbonDecorationStyle' ? { ribbonDecorations: value !== 'none' } : {}),
              ...(type === 'blindbox' && key === 'winnersOnly' ? { hideLoss: value } : {}),
              ...(['style', 'displayStyle'].includes(key) && draft.mediaStyle ? { mediaStyle: null } : {}),
              ...(['style', 'displayStyle'].includes(key) && preset && !preset.styles?.includes(value) ? { resourceStyle: null } : {}) });
          }
        };
        input.addEventListener(saveEvent, save);
        if (field.allowEmpty) {
          inherit = previewElement('input'); inherit.type = 'checkbox';
          const inheritText = field.inheritLabel || '跟随文字颜色';
          inherit.setAttribute('aria-label', `${field.label}${inheritText}`);
          const inheritLabel = previewElement('label', 'hint', inheritText); inheritLabel.prepend(inherit);
          inherit.addEventListener('change', () => target.edit({ [key]: inherit.checked ? '' : input.value }));
          label.append(inheritLabel);
        }
        const slider = appendSceneParameterControl(label, input, {
          slider: field.type === 'number' && !editsOpacity && !cents && !field.optional
            && !['top', 'months', 'blindboxCastlesRemaining', 'desktopLyricVisibleLines'].includes(key),
        });
        slider?.addEventListener('input', () => { input.value = slider.value; save(); });
        if (isBlindboxStyle) {
          label.classList.add('blindbox-style-parameter-row');
          input.tabIndex = -1;
          const optionsGrid = previewElement('div', 'blindbox-canvas-style-options');
          optionsGrid.setAttribute('role', 'group');
          optionsGrid.setAttribute('aria-label', '选择盲盒卡片样式');
          blindboxStyleButtons = BLINDBOX_STYLES.map(style => {
            const button = previewElement('button', 'blindbox-canvas-style-option');
            button.type = 'button';
            button.dataset.blindboxStyleOption = style.id;
            button.setAttribute('aria-pressed', 'false');
            button.title = style.description;
            button.append(
              buildBlindboxCanvasThumb(style.id),
              previewElement('span', 'blindbox-canvas-style-label', style.label),
            );
            button.addEventListener('click', () => {
              if (button.disabled) return;
              target.edit({ blindboxStyle: style.id });
            });
            optionsGrid.append(button);
            return button;
          });
          blindboxStyleDesc = previewElement('p', 'hint blindbox-canvas-style-desc');
          label.append(optionsGrid, blindboxStyleDesc);
        }
        grid.append(label); fields.set(key, { input, slider, cents, scale, inherit, label });
      }
      const songMode = type === 'now-playing' && setNowPlayingMode ? createNowPlayingPreviewControl(startPreviewData, setNowPlayingMode) : null;
      const fieldsWithPreview = songMode ? new Map([...fields, ['previewMode', songMode]]) : fields;
      const syncGroups = embedded && type === 'now-playing' ? () => {}
        : groupSceneExtraParameters(grid, type, rankingLabel
          ? new Map([...fields, ['rankingBoard', { label: rankingLabel }]]) : fieldsWithPreview);
      const syncBoardPresets = type === 'songlist' && nativeSettings
        ? mountSongBoardCanvasPresets(fields.get('songBoardSyncTheme').label, target) : null;
      host.append(grid);
      enhanceColorControls(grid);
      initParameterRanges(grid);
      const backgroundPanel = type === 'background' ? mountBackgroundParameters(host, target) : null;
      const openingPanel = type === 'opening' && openingSettings && !initialConfig.resourceStyle && !initialConfig.mediaStyle
        ? mountOpeningCanvasSettings(host, { target, request: openingSettings, startPreviewData, onBunnyPreview: previewBunny }) : null;
      if (type === 'live-rankings') host.append(previewElement('p', 'hint', '完整榜可手动滚动，投屏时在浏览器源的交互窗口中操作；附近模式围绕本房间展开。'));
      const giftMotionPanel = type === 'gift-frame' ? mountGiftMotionCanvasSettings(host, target) : null;
      const advancedLyricPanel = type === 'lyrics' ? mountAdvancedLyricCanvasSettings(host, target) : null;
      if (type === 'opening' && !embedded) host.append(previewElement('p', 'hint', '画布始终预览动画；直播显示由开播总开关控制。'));
      if (type === 'songlist') host.append(previewElement('p', 'hint', '按所选曲风显示歌库中已启用的歌曲。'));
      if (type === 'lyrics') host.append(previewElement('p', 'hint',
        '画布展示静态示例歌词；单层示例始终可见，直播输出遵循显示开关。高级歌词的排版、字效、动作和搭配与客户端同步。'));
      if (definition.category === '直播小游戏' && (!embedded || previewHint)) host.append(previewElement('p', 'hint', previewHint
        || '在客户端“直播小游戏”中开始和管理游戏，这里调整展示画面。'));
      if (type === 'gift-sprint') host.append(previewElement('p', 'hint', '画布和直播显示当前冲刺进度。可在“组件 → 礼物姬 → 月底冲刺”设置目标，未设目标时隐藏。'));
      if (type === 'heart-box-collection') host.append(previewElement('p', 'hint', '画布和直播显示本期实际进度。收集期为北京时间每周六 00:00 至周五 00:00，包含开启前本期已收到的心动盲盒，出城堡不清零。'));
      if (type === 'gift-wishes') host.append(previewElement('p', 'hint', previewHint || '画布读取已保存的礼物许愿，礼物、目标、进度、文字和颜色与客户端同步。高度随条数和间距自动调整，最多显示设定条数；许愿内容在客户端编辑。'));
      if (['gift-frame', 'guard-thanks'].includes(type)) host.append(previewElement('p', 'hint', type === 'gift-frame'
        ? '画布循环展示示例；直播仅在触发时播放。礼物掉落和摇摇乐可在这里启用并设置参数，其他样式在“礼物姬”中启用。'
        : '画布循环展示示例；直播仅在触发时播放。请在“礼物姬”中启用对应效果。'));
      const render = ({ draft, loaded }) => {
        syncBoardPresets?.({ draft, loaded });
        const nautical = draft.resourceStyle?.preset === 'nautical-guard-thanks';
        const ranking = type === 'live-rankings' ? singleRankingId(draft) : null;
        const activeBlindboxStyle = type === 'blindbox' ? normalizeBlindboxStyle(draft.blindboxStyle) : null;
        if (rankingInput) {
          rankingInput.value = ranking || '';
          rankingInput.disabled = !loaded;
          legacyRanking.hidden = Boolean(ranking);
        }
        if (blindboxStyleButtons) {
          for (const button of blindboxStyleButtons) {
            const active = button.dataset.blindboxStyleOption === activeBlindboxStyle;
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-pressed', String(active));
            button.disabled = !loaded;
          }
          if (blindboxStyleDesc) {
            const activeMeta = BLINDBOX_STYLES.find(item => item.id === activeBlindboxStyle);
            blindboxStyleDesc.textContent = activeMeta?.description || '';
          }
        }
        for (const [key, { input, slider, cents, scale, inherit, label }] of fields) {
          const playingPart = type === 'now-playing' && !embedded ? draft.nowPlayingPart : null;
          label.hidden = type === 'opening' && (key === 'style' ? Boolean(draft.resourceStyle)
            : !draft.resourceStyle || !Object.hasOwn(openingFields, key))
            || type === 'live-rankings' && key === 'columns' && Boolean(ranking)
            || type === 'games' && key === 'showDanmaku' && draft.game !== 'draw-guess'
            || type === 'background' && key === 'style' && Boolean(draft.mediaStyle)
            || type === 'gift-frame' && key === 'style' && Boolean(draft.mediaStyle || draft.resourceStyle)
            || type === 'background' && ['sceneMode', 'windowScene', 'sceneIntervalSeconds'].includes(key)
              && (draft.style !== 'windowlight' || Boolean(draft.mediaStyle) || key === 'sceneIntervalSeconds' && draft.sceneMode !== 'auto')
            || type === 'interactions' && key === 'interactionRatingRules' && draft.kind !== 'rating'
            || type === 'gift-wishes' && key.startsWith('ribbon') && !['ribbon', 'original'].includes(draft.displayStyle)
            || type === 'heart-box-collection' && key === 'backgroundStyle' && draft.displayStyle === 'compact'
            || type === 'blindbox' && key.startsWith('blindbox') && !['blindboxOverlayTitle', 'blindboxStyle'].includes(key) && (!draft.heartBoxOnly
              || key === 'blindboxCastlesRemaining' && ![true, 'true'].includes(draft.blindboxShowCastlesRemaining))
            || type === 'blindbox' && activeBlindboxStyle !== 'classic' && BLINDBOX_CLASSIC_THEME_FIELDS.includes(key)
            || type === 'guard-thanks' && (nautical ? ['style', 'textMode', 'months'].includes(key)
              : ['showAvatar', 'showUserName', 'nameFontSize'].includes(key) || nativeSettings && draft.style === 'aurora' && key === 'userName')
            || Boolean(NOW_PLAYING_PART_FIELDS[playingPart]) && (['nowPlayingLayout', 'nowPlayingGap'].includes(key)
              || NOW_PLAYING_PART_FIELDS[playingPart === 'record' ? 'text' : 'record'].includes(key)
              || playingPart === 'record' && key === 'nowPlayingRecordSize');
          const value = type === 'gift-wishes' && key === 'ribbonDecorationStyle' ? getRibbonDecorationStyle(draft)
            : Object.hasOwn(previewFields, key) ? previewValues[key]
            : draft[key] ?? fieldDefaults?.[key] ?? openingFields[key]?.default ?? definition.fields[key].default;
          const inheritedColor = type === 'lyrics'
            ? draft.style === 'moonlit' ? '#93682f' : '#ffcf4a'
            : draft.songBoardThemeText;
          if (input.dataset.selectFontPreview !== undefined) ensureSavedFontOption(input, value);
          if (type === 'guard-thanks' && key === 'textMode') {
            const follow = input.querySelector('option[value="follow"]');
            const sharedLanguage = ['aurora', 'classic'].includes(draft.style) && !hasInstalledAppearance(draft);
            follow.hidden = sharedLanguage;
            follow.disabled = sharedLanguage;
          }
          if (input.tagName === 'SELECT' && ['style', 'displayStyle'].includes(key)) {
            const preset = COMPONENT_RESOURCE_PRESETS[draft.resourceStyle?.preset];
            for (const option of input.options) {
              option.hidden = isExternalComponentStyle(option.value) && value !== option.value && !preset?.styles?.includes(option.value);
              option.disabled = option.hidden || restrictResourceStyle && !preset?.styles?.includes(option.value);
            }
            if (restrictResourceStyle && (!preset?.styles || preset.styles.length === 1)) label.hidden = true;
          }
          if (input.type === 'checkbox') input.checked = value === true || value === 'true'
            || type === 'blindbox' && key === 'winnersOnly' && [true, 'true'].includes(draft.hideLoss);
          else syncComponentFieldValue(input, cents ? Number(value) / 100 : scale !== 1 ? Number((Number(value) * scale).toFixed(6))
            : inherit && !value ? inheritedColor : value);
          if (inherit) { inherit.checked = !value; inherit.disabled = !loaded; }
          input.disabled = !loaded && !(blindbox && key === 'previewMode') || Boolean(inherit && !value);
          if (slider) {
            syncComponentFieldValue(slider, input.value);
            slider.disabled = input.disabled;
            refreshParameterRange(slider);
          }
          if (type === 'songlist' && draft.songBoardSyncTheme === 'true'
            && (Object.hasOwn(SONG_BOARD_THEME_FIELDS, key) || ['songBoardTitleFontSize', 'songBoardSongFontSize'].includes(key))) label.hidden = true;
        }
        syncGroups();
      };
      const stop = subscribeComponentFields(grid, target, render);
      const syncPreview = () => render(target.getState());
      previewPanels.add(syncPreview);
      const stopMode = blindbox?.subscribeMode(value => { previewValues.previewMode = value; syncPreview(); });
      return { dispose() { stop(); stopMode?.(); songMode?.dispose(); disposeFontPickers.forEach(dispose => dispose?.()); disposeParameterRanges(grid); backgroundPanel?.dispose(); openingPanel?.dispose(); giftMotionPanel?.dispose(); advancedLyricPanel?.dispose(); previewPanels.delete(syncPreview); } };
    },
  };
}
