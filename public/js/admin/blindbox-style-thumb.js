export function buildBlindboxStyleOptionContent(createEl, style, labelClass) {
  const label = createEl('span', labelClass, style.label);
  if (style.onlyFor) {
    const qualifier = createEl('small', 'blindbox-style-qualifier', '（仅限');
    qualifier.append(createEl('wbr'), createEl('span', '', `${style.onlyFor}）`));
    label.append(qualifier);
  }
  return [buildBlindboxStyleThumb(createEl, style.id), label];
}

function buildBlindboxStyleThumb(createEl, styleId) {
  const thumb = createEl('span', 'blindbox-style-thumb');
  if (thumb.dataset) thumb.dataset.thumb = styleId;
  thumb.setAttribute?.('aria-hidden', 'true');
  if (styleId === 'porcelain') {
    const split = createEl('span', 'bb-th-split');
    const left = createEl('span', 'bb-th-left');
    left.append(createEl('span', 'bb-th-line'), createEl('span', 'bb-th-kpi'), createEl('span', 'bb-th-sub'));
    const right = createEl('span', 'bb-th-right');
    for (let i = 0; i < 3; i += 1) {
      const row = createEl('span', 'bb-th-row');
      row.append(createEl('span', 'bb-th-dot'), createEl('span', 'bb-th-bar'));
      right.append(row);
    }
    split.append(left, right);
    thumb.append(split);
    return thumb;
  }
  if (styleId === 'layers') {
    const top = createEl('span', 'bb-th-top');
    top.append(createEl('span', 'bb-th-slab-title'), createEl('span', 'bb-th-slab-kpi'));
    const slabs = createEl('span', 'bb-th-slabs');
    for (let i = 0; i < 3; i += 1) {
      const slab = createEl('span', 'bb-th-slab');
      slab.append(createEl('span', 'bb-th-dot'), createEl('span', 'bb-th-bar'));
      slabs.append(slab);
    }
    thumb.append(top, slabs);
    return thumb;
  }
  const head = createEl('span', 'bb-th-head');
  head.append(createEl('span', 'bb-th-line'), createEl('span', 'bb-th-kpi'));
  if (styleId === 'castle') {
    const counters = createEl('span', 'bb-th-counters');
    for (const count of ['4', '15', '7']) counters.append(createEl('span', '', count));
    thumb.append(head, counters);
    return thumb;
  }
  if (styleId === 'podium') {
    const seats = createEl('span', 'bb-th-seats');
    for (let i = 0; i < 3; i += 1) {
      const seat = createEl('span', 'bb-th-seat');
      seat.append(createEl('span', 'bb-th-seat-rank'), createEl('span', 'bb-th-bar'));
      seats.append(seat);
    }
    thumb.append(head, seats);
    return thumb;
  }
  const rows = createEl('span', 'bb-th-rows');
  const badgeClass = styleId === 'prism' ? 'bb-th-ring' : 'bb-th-dot';
  for (let i = 0; i < 3; i += 1) {
    const row = createEl('span', 'bb-th-row');
    row.append(createEl('span', badgeClass), createEl('span', 'bb-th-bar'));
    rows.append(row);
  }
  thumb.append(head, rows);
  return thumb;
}
