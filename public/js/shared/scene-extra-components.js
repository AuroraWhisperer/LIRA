import { BACKGROUND_FIELDS } from './background-appearance.js';
import { BUNNY_OPENING_FIELDS, OPENING_APPEARANCE_FIELDS } from './opening-appearance.js';
import { GIFT_BANNER_TAILS, GIFT_BANNER_TEXTURES, DEFAULT_GIFT_BANNER_APPEARANCE } from './gift-banner-styles.js';
import { NOW_PLAYING_FIELDS } from './now-playing-appearance.js';
import { GIFT_WISH_RIBBON_FIELDS } from './gift-wish-ribbon-appearance.js';
import { ADVANCED_LYRIC_FIELDS, LYRIC_DISPLAY_FIELDS } from './advanced-lyric-appearance.js';
import { LIVE_RANKING_COMPONENT } from './live-rankings.js';
import { HEART_COLLECTION_BACKGROUNDS } from './heart-box-collection-appearance.js';
import { BLINDBOX_STYLE_OPTIONS, DEFAULT_BLINDBOX_STYLE } from './blindbox-styles.js';
import { CASTLE_FIELDS } from './blindbox-castle-appearance.js';

// Canvas appearance only. Sessions, gift accounting and library edits keep their existing owners.
const text = (label, value = '', maxLength = 80) => ({ label, type: 'text', default: value, maxLength });
// Native settings own the editable text limit; maxLength still bounds a stored scene or style.
const settingsText = (...args) => ({ ...text(...args), settingsText: true });
const number = (label, value, min, max, step = 1) => ({ label, type: 'number', default: value, min, max, step });
const giftAmount = (label, value, min, step = 1) => ({
  ...number(label, value, min, 100000000, step), settingsMax: Number.MAX_SAFE_INTEGER,
});
const check = (label, value = true) => ({ label, type: 'checkbox', default: value });
const color = (label, value, opacity) => ({ label, type: 'color', default: value, ...(opacity ? { opacity } : {}) });
const select = (label, value, options) => ({ label, type: 'select', default: value, options });
const variant = (value, label, sample = label) => ({ value, label, sample });
const giftWishLimit = number('显示条数', 1, 1, 30);
const fontWeight = select('字重', '800', { 400: '常规', 500: '中等', 600: '半粗', 700: '加粗', 800: '特粗', 900: '超粗' });

export const SCENE_EXTRA_COMPONENTS = Object.freeze({
  'live-rankings': LIVE_RANKING_COMPONENT,
  background: {
    title: '背景', size: [1920, 1080], path: '/background', variantKey: 'style',
    variants: [],
    fields: { style: select('背景样式', 'none', { none: '无背景', moonlit: '月渡花汀 · 静态', 'moonlit-animated': '月渡花汀 · 动态', windowlight: '窗映四时' }),
      sceneMode: select('场景切换', 'manual', { manual: '手动选择', auto: '定时轮播' }),
      windowScene: select('场景', 'sunny', { sunny: '晴天', sunset: '黄昏', rainy: '雨天', night: '夜晚' }),
      sceneIntervalSeconds: number('轮播间隔（秒）', 300, 10, 3600), ...BACKGROUND_FIELDS },
  },
  opening: {
    title: '开播动画', size: [1920, 1080], path: '/opening', variantKey: 'style',
    variants: [{ ...variant('classic', '经典舞台'), image: '/img/component-previews/opening-default.webp' },
      variant('pixel-cassette', '像素卡带'),
      { ...variant('bunny-loading', '兔耳开播'), image: '/img/component-previews/opening-bunny-loading.webp' }],
    fields: { style: select('展示样式', 'original', { original: '跟随客户端', classic: '经典舞台',
      'pixel-cassette': '像素卡带', 'bunny-loading': '兔耳开播', 'moonlit-fan': '月渡花汀' }),
      ...Object.fromEntries(Object.entries({ ...OPENING_APPEARANCE_FIELDS, ...BUNNY_OPENING_FIELDS })
        .map(([key, field]) => [key, { ...field, optional: true }])) },
  },
  songlist: {
    title: '展示板', size: [480, 800], path: '/songlist',
    variants: [variant('default', '展示板', '可点歌单')],
    fields: {
      songBoardTitle: settingsText('标题', '可点歌单'), category: text('曲风（留空显示全部）'),
      songBoardSortMode: select('歌曲排序', 'initial', { initial: '首字母', category: '曲风', artist: '歌手', language: '语种', length: '歌名长度' }),
      scrollSeconds: number('滚动速度（1–100，数值越大越快）', '20', 1, 100),
      songBoardFontFamily: settingsText('字体', 'Microsoft YaHei'), songBoardFontWeight: fontWeight,
      songBoardSongFontSize: number('歌曲字号', '28', 10, 100), songBoardTitleFontSize: number('标题字号', '24', 10, 100),
      songBoardSongColor: { ...color('歌曲颜色', ''), allowEmpty: true }, songBoardThemeText: color('文字颜色', '#fff7fb'),
      songBoardThemePrimary: color('主色', '#ff6f91'), songBoardThemeAccent: color('强调色', '#21b6a8'),
      songBoardThemeBackground: color('背景颜色', '#181823', 'songBoardThemeOpacity'),
      songBoardThemeOpacity: { ...number('背景不透明度（%）', '0.35', 0, 1, 0.01), displayScale: 100 },
      songBoardThemeRadius: number('圆角', '8', 0, 60),
      songBoardSyncTheme: check('跟随队列主题', 'true'), songBoardFontSize: number('整体字号', '28', 10, 80),
      songBoardBackdropBlur: number('背景模糊', '0', 0, 30), songBoardGlowIntensity: number('发光强度', '0', 0, 20),
      songBoardEnableGradient: check('渐变背景', 'false'), songBoardGradientEnd: color('渐变结束颜色', '#181823', 'songBoardThemeOpacity'),
    },
  },
  'now-playing': {
    title: '歌曲信息', size: [480, 200], path: '/now-playing',
    variants: Object.entries(NOW_PLAYING_FIELDS.style.options).map(([style, label]) => ({
      ...variant(style, label, '独立唱片'), config: { nowPlayingPart: 'record', style },
      image: `/img/component-previews/now-playing-record-${style}.webp`,
    })).concat({ ...variant('text', '歌名 / 歌手'), config: { nowPlayingPart: 'text' },
      image: '/img/component-previews/now-playing-text.webp' }),
    fields: NOW_PLAYING_FIELDS,
  },
  lyrics: {
    title: '歌词组件', size: [960, 360], path: '/lyrics', variantKey: 'style',
    variants: [variant('default', '直播歌词', '逐字歌词')],
    fields: {
      lyricLayer: select('歌词显示层', 'both', { both: '基础与高级', basic: '仅基础', advanced: '仅高级' }),
      ...LYRIC_DISPLAY_FIELDS,
      ...ADVANCED_LYRIC_FIELDS,
      style: select('展示样式', 'default', { default: '直播歌词', moonlit: '月渡花汀' }),
      desktopLyricFontFamily: text('字体', 'Lira Maiyuan', 256), desktopLyricFontWeight: fontWeight,
      desktopLyricFontSize: number('字号', '56', 24, 72), desktopLyricTextColor: color('未唱颜色（含普通整句与翻译）', '#000000'),
      desktopLyricTextAlign: select('文字对齐', 'left', { left: '左对齐', center: '居中', right: '右对齐', justify: '两端对齐' }),
      desktopLyricLineHeight: { ...number('换行行距', '1.4', 1, 2, 0.1), description: '调整同一句歌词换行后的行距。' },
      desktopLyricLineGap: { ...number('句间距（px）', '24', 0, 120), description: '调整相邻两句歌词之间的留白。' },
      desktopLyricVisibleLines: number('自定义行数', '0', 0, 99),
      desktopLyricOpacity: number('文字不透明度', '0.95', 0, 1, 0.05),
      desktopLyricKaraokeMode: select('逐字高亮方式', 'continuous', { off: '关闭（整句显示）', continuous: '连续填充', discrete: '逐字点亮' }),
      desktopLyricWordBounceEnabled: check('逐字跳动', 'true'),
      desktopLyricSungColor: { ...color('已唱颜色', ''), allowEmpty: true, inheritLabel: '跟随当前歌词样式' },
      desktopLyricShowTranslation: check('显示翻译', 'true'), desktopLyricShowRoma: check('显示罗马音', 'true'),
      desktopLyricTranslationScale: number('译文/罗马音字号比例', '0.65', 0.4, 1, 0.05),
      desktopLyricHidePassedLines: check('隐藏已唱歌词', 'false'), desktopLyricHideOnPause: check('暂停时隐藏', 'false'),
      desktopLyricStrokeEnabled: check('文字描边', 'false'), desktopLyricStrokeColor: color('描边颜色', '#ffffff'),
      desktopLyricStrokeWidth: number('描边宽度', '3', 0, 6, 0.5), desktopLyricShadowEnabled: check('文字阴影', 'true'),
      desktopLyricTimeOffsetMs: number('歌词时间偏移（毫秒）', '0', -5000, 5000, 50),
      desktopLyricNoLyricText: text('无歌词提示', '纯音乐，请欣赏'),
      desktopLyricFallbackFontFamily: text('备用字体', 'Microsoft JhengHei'),
      desktopLyricLetterSpacing: number('字间距', '0', -0.1, 2, 0.01),
      desktopLyricShadowColor: color('阴影颜色', '#000000', 'desktopLyricShadowIntensity'), desktopLyricShadowIntensity: number('阴影强度', '0.35', 0, 1, 0.01),
      desktopLyricShadowBlur: number('阴影模糊', '8', 0, 30),
      desktopLyricShadowOffsetX: number('阴影水平偏移', '0', -20, 20), desktopLyricShadowOffsetY: number('阴影垂直偏移', '3', -20, 20),
      desktopLyricTraditionalMode: check('优先使用繁体字形', 'false'), desktopLyricInterludeOffsetEm: number('间奏提示点位置', '0', -10, 10, 0.1),
      desktopLyricCurrentLineEnhanced: check('当前行底板', 'false'), desktopLyricBaseOpacity: number('非当前行不透明度', '0.38', 0, 1, 0.01),
      desktopLyricTranslationOpacity: number('翻译不透明度', '0.72', 0, 1, 0.01),
      desktopLyricShowTitleWhenNoLyric: check('无歌词时显示歌名', 'false'),
      desktopLyricSpringAnimation: check('弹性动画', 'false'), desktopLyricBlurEffect: check('模糊非当前行', 'false'),
      desktopLyricScaleEffect: check('突出当前行大小', 'false'), desktopLyricScale: number('整体缩放', '1', 0.5, 2, 0.01),
      desktopLyricAlignPosition: number('当前行垂直位置', '0.5', 0, 1, 0.01),
      desktopLyricAlignAnchor: select('当前行对齐锚点', 'center', { start: '顶部', center: '中心', end: '底部' }),
      desktopLyricTranslateX: number('水平偏移', '0', -500, 500), desktopLyricTranslateY: number('垂直偏移', '0', -500, 500),
      desktopLyricPerspective: number('透视距离', '800', 200, 2000),
      desktopLyricRotateX: number('上下倾斜角度', '0', -45, 45), desktopLyricRotateY: number('左右倾斜角度', '0', -45, 45),
      desktopLyricBackgroundEnabled: check('歌词背景', 'false'),
      desktopLyricBackgroundRenderer: select('背景效果', 'mesh', { mesh: '流动网格', aurora: '极光', solid: '纯色' }),
      desktopLyricBgOpacity: number('背景不透明度', '0.15', 0, 1, 0.01),
      desktopLyricGlobalOpacity: number('整体不透明度', '1', 0, 1, 0.01),
      desktopLyricBrightness: number('亮度', '1', 0.2, 2, 0.01), desktopLyricContrast: number('对比度', '1', 0.2, 2, 0.01),
      desktopLyricSaturation: number('饱和度', '1', 0, 2, 0.01),
    },
  },
  games: {
    title: '直播间互动', category: '直播小游戏', size: [800, 360], path: '/games', variantKey: 'game',
    variants: [variant('number-bomb', '数字炸弹', '1—100'),
      { ...variant('gomoku', '五子棋', 'A1—O15'), size: [600, 600] },
      { ...variant('draw-guess', '你画我猜', '主播画 · 弹幕猜'), size: [1280, 720] }],
    fields: {
      game: select('游戏', 'number-bomb', { 'number-bomb': '数字炸弹', gomoku: '五子棋', 'draw-guess': '你画我猜' }),
      showTitle: check('显示游戏标题', false), showDanmaku: check('显示你画我猜弹幕'),
      opacity: number('整体不透明度', 1, 0, 1, 0.05),
    },
  },
  wheel: {
    title: '转盘', category: '直播小游戏', size: [720, 720], path: '/wheel',
    variants: [variant('default', '转转盘', 'GO')],
    fields: { showResult: check('显示抽取结果'), textColor: color('文字颜色', '#ffffff'),
      labelFontSize: number('选项字号', 22, 12, 32), opacity: number('整体不透明度', 1, 0, 1, 0.05) },
  },
  interactions: {
    title: '投票与评分', size: [800, 600], path: '/interactions', variantKey: 'kind',
    variants: [variant('poll', '弹幕投票', 'A / B / C'), variant('rating', '观众评分', '1—10')],
    fields: {
      kind: select('互动类型', 'poll', { poll: '弹幕投票', rating: '观众评分' }),
      interactionOverlayTitle: settingsText('标题', '', 60), interactionOverlayHint: settingsText('参与提示', '', 80),
      interactionRatingRules: { ...settingsText('画面上的评分说明', '弹幕发送整数 1–10\n重复评分取最后一次', 300), type: 'textarea' },
      interactionTextColor: color('文字颜色', '#172b3a'), interactionBackgroundColor: color('背景颜色', '#ffffff', 'interactionBackgroundOpacity'),
      interactionBackgroundOpacity: number('背景不透明度（%）', '100', 0, 100),
      interactionOverallOpacity: number('整体不透明度（%）', '100', 0, 100),
      interactionBarColor: color('进度 / 得分', '#bee9e2'), interactionTrackColor: color('轨道底色', '#f0f3f6'),
      interactionFontSize: number('字号', '20', 16, 24), interactionCornerRadius: number('圆角', '20', 0, 32),
      interactionShowStatus: check('显示状态', 'true'), interactionShowParticipants: check('显示人数', 'true'),
    },
  },
  'gift-frame': {
    title: '全屏礼物感谢', size: [1920, 1080], path: '/gift-effects?giftComponent=frame',
    variantKey: 'style',
    variants: [variant('gift-drop', '礼物掉落', '重力掉落 · 碰撞堆积'),
      { ...variant('gift-swing', '礼物摇摇乐', '随机错开 · 伸缩摇摆'), size: [1920, 420] }],
    fields: { style: { ...select('动画风格', 'follow', {
      follow: '跟随已启用效果', 'gift-drop': '礼物掉落', 'gift-swing': '礼物摇摇乐',
    }), optional: true } },
  },
  'guard-thanks': {
    title: '大航海感谢', size: [2560, 1440], path: '/gift-effects?giftComponent=guard', variantKey: 'style',
    variants: [variant('aurora', '大航海感谢 · 辉光'), variant('classic', '大航海感谢 · 经典')],
    fields: {
      style: select('动画风格', 'follow', { follow: '跟随已启用效果', aurora: '辉光', classic: '经典' }),
      textMode: select('动画文字', 'follow', { follow: '跟随样式设置', bilingual: '中英双语', zh: '中文', en: 'English' }),
      showAvatar: check('显示观众头像'), showUserName: check('显示观众昵称'),
      nameFontSize: number('昵称字号', 45, 24, 96),
    },
  },
  'gift-feed': {
    title: '滚动礼物', size: [428, 232], path: '/gift-feed',
    variants: [variant('default', '滚动礼物', '感谢投喂')],
    fields: {
      tailStyle: select('条带外形', DEFAULT_GIFT_BANNER_APPEARANCE.tailStyle, GIFT_BANNER_TAILS),
      textureStyle: select('条带内部', DEFAULT_GIFT_BANNER_APPEARANCE.textureStyle, GIFT_BANNER_TEXTURES),
      sheen: check('白色扫光', DEFAULT_GIFT_BANNER_APPEARANCE.sheen),
      visibleRows: number('显示行数', 3, 1, 10), scrollSpeed: number('滚动速度', 12, 1, 50),
      minGiftAmountCents: giftAmount('最低礼物金额（元）', 0, 0, 10),
      threshold1: giftAmount('第二档金额（元）', 3000, 1),
      threshold2: giftAmount('第三档金额（元）', 10000, 1),
      threshold3: giftAmount('第四档金额（元）', 100000, 1),
    },
  },
  blindbox: {
    title: '盲盒盈亏榜', size: [720, 640], path: '/blindbox',
    variants: [variant('default', '盲盒盈亏榜', '今日盲盒盈亏')],
    fields: {
      blindboxStyle: select('卡片样式', DEFAULT_BLINDBOX_STYLE, BLINDBOX_STYLE_OPTIONS),
      blindboxOverlayTitle: settingsText('标题', '今日盲盒盈亏'), top: number('排行人数（-1 不限，0 仅汇总）', 3, -1, 10),
      compact: check('紧凑布局', false), winnersOnly: check('仅显示盈利', false), hideLoss: check('隐藏亏损观众', false),
      heartBoxOnly: check('只看心动盲盒', false),
      blindboxCastleMultiplier: { ...number('今天几倍堡（留空隐藏）', '', 0.01, 1000, 0.01), optional: true },
      blindboxShowCastlesRemaining: check('显示剩余城堡', false),
      blindboxCastlesRemaining: number('还有几个堡（手动填写）', '0', 0, 99999),
      blindboxShowOpenedSinceCastle: check('显示上个堡后的开盒数', false),
      ...CASTLE_FIELDS,
      noScroll: check('自动翻页'), themeBackground: color('背景颜色', '#181823', 'themeOpacity'),
      themeOpacity: number('背景不透明度', '0.48', 0, 1, 0.01), themeText: color('文字颜色', '#fff7fb'),
      themePrimary: color('主色', '#ff6f91'), themeAccent: color('强调色', '#21b6a8'),
      themeRadius: number('圆角', '8', 0, 24), backdropBlur: number('背景模糊', '0', 0, 30),
      glowIntensity: number('发光强度', '0', 0, 20), enableGradient: check('渐变背景', 'false'),
      gradientEnd: color('渐变结束颜色', '#181823', 'themeOpacity'),
      overlayFontFamily: settingsText('字体', 'Microsoft YaHei'), overlayFontWeight: fontWeight,
      themeFontScale: number('字号比例', '1', 0.5, 3, 0.1),
    },
  },
  'gift-wishes': {
    title: '礼物许愿', size: [440, 600], path: '/gift-wishes', variantKey: 'displayStyle',
    variants: [{ ...variant('original', '跟随每条许愿'), image: '/img/component-previews/gift-wishes-card.webp',
      config: { displayStyle: 'original', limit: giftWishLimit.max } },
      variant('card', '礼物卡片', '心愿进度'), variant('text', '文字版', '距离目标还差…'), variant('circle', '圆形徽章', '完成进度'),
      variant('ribbon', '流光彩带', '动态许愿进度')],
    fields: {
      period: select('许愿周期', 'all', { all: '全部', long: '长效许愿', day: '本日许愿', session: '本场直播许愿' }),
      displayStyle: select('展示样式', 'card', { original: '跟随每条许愿', card: '礼物卡片', text: '文字版', circle: '圆形徽章', ribbon: '流光彩带', moonlit: '月渡花汀' }),
      showCompleted: check('显示已完成许愿'), limit: giftWishLimit,
      gap: number('条目间距', 12, 0, 80), textPendingColor: color('当日未收到的文字颜色', '#3b6ea8'),
      textReceivedColor: color('当日已收到的文字颜色', '#21815c'),
      ...GIFT_WISH_RIBBON_FIELDS,
    },
  },
  'gift-sprint': {
    title: '月底冲刺', size: [600, 80], path: '/gift-sprint',
    variants: [variant('default', '月底冲刺', '显示距冲刺目标还差的水晶球数')],
    fields: {},
  },
  'heart-box-collection': {
    title: '心动盲盒', size: [620, 252], path: '/heart-box-collection', variantKey: 'displayStyle',
    variants: [variant('task', '心动收集', '解锁本周心动奖励'), variant('compact', '紧凑进度', '收集心动盲盒')],
    fields: {
      displayStyle: select('展示样式', 'task', { task: '心动收集', compact: '紧凑进度' }),
      backgroundStyle: select('背景样式', 'white', HEART_COLLECTION_BACKGROUNDS),
      showRewards: check('显示倍率和限开数量'),
    },
  },
});

export function createSceneExtraDefaults(type) {
  return Object.fromEntries(Object.entries(SCENE_EXTRA_COMPONENTS[type].fields)
    .filter(([, field]) => !field.optional).map(([key, field]) => [key, field.default]));
}
