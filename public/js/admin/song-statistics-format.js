const methods = new Map([
  ['named', ['指定', 'pin']], ['number', ['数字', '#']], ['random', ['随机', 'shuffle']],
  ['manual', ['手动', 'pencil']], ['unknown', ['未记录', '?']],
]);

export const countFormat = new Intl.NumberFormat('zh-CN');
const shareFormat = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });

export function formatShare(share) {
  if (share > 0 && share < 0.001) return '<0.1%';
  if (share < 1 && share > 0.999) return '>99.9%';
  return shareFormat.format(share);
}

export function periodComparisonText({ days, previousCount }, current) {
  if (previousCount === null) return '上期记录不足';
  if (current === previousCount) return `与前 ${days} 天持平`;
  const delta = countFormat.format(Math.abs(current - previousCount));
  return `较前 ${days} 天${current > previousCount ? '多' : '少'} ${delta} 次`;
}

export function methodBadge({ requestMethod, isSc }) {
  const [label, symbol] = methods.get(requestMethod) || methods.get('unknown');
  const badge = document.createElement('span');
  badge.className = 'song-stats-method';
  let icon;
  if (symbol === '#' || symbol === '?') {
    icon = document.createElement('b');
    icon.textContent = symbol;
  } else {
    const ns = 'http://www.w3.org/2000/svg';
    icon = document.createElementNS(ns, 'svg');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', `/img/admin/workbench-icons.svg#${symbol}`);
    icon.append(use);
  }
  icon.setAttribute('aria-hidden', 'true');
  badge.append(icon, isSc ? `${label}（SC）` : label);
  if (isSc === null) {
    const note = document.createElement('small');
    note.className = 'hint';
    note.textContent = '渠道未记录';
    badge.append(note);
  }
  return badge;
}
