const color = (label, value) => ({ label, type: 'color', default: value });
const text = (label, value, maxLength) => ({ label, type: 'text', default: value, maxLength });
const select = (label, value, options) => ({ label, type: 'select', default: value, options });
const size = (label, value, min, max) => ({ label, type: 'number', default: value, min, max, step: 1 });
const align = label => select(label, 'start', { start: '靠左', center: '居中', end: '靠右' });

function roundFields(prefix, caption, background, numberColor) {
  return {
    [`${prefix}Label`]: text('状态文字', caption, 32),
    [`${prefix}Align`]: align('卡内文字对齐'),
    [`${prefix}Size`]: size('数字字号', 33, 14, 52),
    [`${prefix}LabelSize`]: size('状态字号', 14, 10, 28),
    [`${prefix}Number`]: color('数字和单位色', numberColor),
    [`${prefix}Text`]: color('状态文字色', '#ccd8e8'),
    [`${prefix}Background`]: color('小卡底色', background),
  };
}

export const CASTLE_GROUPS = [
  ['castle-layout', '卡片布局', {
    blindboxCastleBackground: color('整卡底色', '#1d2839'),
    blindboxCastleUnit: text('计数单位', '抽', 6),
    blindboxCastleCardsAlign: align('计数卡位置'),
    blindboxCastleOrder: select('计数卡顺序', 'completed-first', { 'completed-first': '已获得在前', 'active-first': '冲刺中在前' }),
  }],
  ['castle-title', '标题栏', {
    blindboxCastleTitle: text('标题文字', '浪漫城堡', 48),
    blindboxCastleTitleAlign: align('标题对齐'),
    blindboxCastleTitleSize: size('标题字号', 23, 12, 36),
    blindboxCastleTitleColor: color('标题文字色', '#f1f5fc'),
    blindboxCastleHeaderBackground: color('标题栏底色', '#00000059'),
  }],
  ['castle-badge', '倍数、总抽数与剩余提示', {
    blindboxCastleMultiplierText: text('倍数文字（{n} 为倍数）', '{n} 倍', 32),
    blindboxCastleTotalText: text('总抽数文字（{n} 为抽数）', '共 {n} 抽', 32),
    blindboxCastleRemainingText: text('剩余文字（{n} 为数量）', '剩余 {n} 个', 32),
    blindboxCastleBadgeSide: select('提示位置', 'right', { right: '标题栏右侧', left: '标题栏左侧' }),
    blindboxCastleBadgeSize: size('提示字号', 16, 10, 28),
    blindboxCastleBadgeColor: color('提示文字色', '#eff4fc'),
    blindboxCastleBadgeBackground: color('提示底色', '#ffffff24'),
  }],
  ['castle-completed', '已获得卡', roundFields('blindboxCastleDone', '浪漫城堡 已获得', '#ffffff0c', '#bbcee7')],
  ['castle-active', '冲刺卡', roundFields('blindboxCastleActive', '浪漫城堡 冲刺中…', '#ffffff1c', '#f1f5fc')],
];

export const CASTLE_FIELDS = Object.freeze(Object.assign({}, ...CASTLE_GROUPS.map(([, , fields]) => fields)));
