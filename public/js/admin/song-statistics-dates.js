// Only preview the Beijing dates. The query keeps its preset, including the rolling 24 hours.
function presetDates(range) {
  if (range === 'all') return ['', ''];
  const now = new Date(Date.now() + 8 * 3_600_000);
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  const date = (d, m = month) => new Date(Date.UTC(year, m, d)).toISOString().slice(0, 10);
  if (range === 'month') return [date(1), date(0, month + 1)];
  if (range === 'lastMonth') return [date(1, month - 1), date(0)];
  if (range === 'yesterday') return [date(day - 1), date(day - 1)];
  const daysBack = { today: 0, '24h': 1, '7d': 6, '14d': 13, '30d': 29 };
  return [date(day - daysBack[range]), date(day)];
}

export function initSongStatisticsDates(form) {
  const get = name => form.querySelector(`#songStats${name}`);
  const range = get('Range');
  const from = get('From');
  const to = get('To');
  const trigger = get('DateTrigger');
  const panel = get('DatePanel');
  const value = get('DateValue');
  const presets = panel.querySelectorAll('[data-song-range]');
  const start = get('FromDraft');
  const end = get('ToDraft');
  const apply = get('DateApply');
  const error = get('DateError');
  let editingDates = false;

  function validateDraft() {
    const complete = start.value && end.value && start.validity.valid && end.validity.valid;
    error.hidden = !complete || start.value <= end.value;
    apply.disabled = !complete || !error.hidden;
  }

  function restoreDraft() {
    editingDates = false;
    [start.value, end.value] = range.value === 'custom' ? [from.value, to.value] : presetDates(range.value);
    validateDraft();
  }

  function setRange(next, first = '', last = '') {
    const changed = range.value !== next || from.value !== first || to.value !== last;
    range.value = next;
    from.value = first;
    to.value = last;
    from.disabled = to.disabled = next !== 'custom';
    for (const preset of presets) {
      const selected = preset.dataset.songRange === next;
      preset.setAttribute('aria-pressed', String(selected));
      if (selected) value.textContent = preset.textContent;
    }
    if (next === 'custom') value.textContent = `${first} 至 ${last}`;
    trigger.title = next === 'custom' ? value.textContent : '';
    if (panel.matches(':popover-open')) panel.hidePopover();
    return changed;
  }

  panel.addEventListener('beforetoggle', event => {
    const open = event.newState === 'open';
    trigger.setAttribute('aria-expanded', String(open));
    trigger.parentElement.classList.toggle('is-open', open);
    restoreDraft();
  });
  panel.addEventListener('input', () => {
    editingDates = true;
    validateDraft();
  });
  panel.addEventListener('click', event => {
    const preset = event.target.closest('[data-song-range]');
    if (!preset && event.target !== apply) return;
    if (!preset && !editingDates) return panel.hidePopover();
    const changed = preset ? setRange(preset.dataset.songRange) : setRange('custom', start.value, end.value);
    // Relative presets can point to a new period even when their key hasn't changed.
    if (changed || (preset && range.value !== 'all')) range.dispatchEvent(new Event('change', { bubbles: true }));
  });

  return () => {
    setRange('all');
    restoreDraft();
  };
}
