import { bindFilterMenuPopovers } from './song-library-filters.js';

function setOptions(select, values) {
  const current = select.value;
  select.replaceChildren(select.options[0], ...values.map(value => new Option(value, value)));
  // Preserve the active query after its last match is deleted, without offering it again.
  if (current && !values.includes(current)) {
    const removed = new Option(current, current);
    removed.hidden = true;
    select.append(removed);
  }
  select.value = current;
}

export function initSongStatisticsFilterMenus(form, openOutside) {
  const get = name => document.getElementById(`songStats${name}`);
  const advanced = get('Advanced');
  const applied = get('Applied');
  const menus = form.querySelectorAll('details.lira-multiselect');
  bindFilterMenuPopovers(menus);

  const syncMenus = Array.from(menus, menu => {
    const summary = menu.querySelector('.lira-select-value');
    const emptyLabel = summary.textContent;
    const options = menu.querySelector('.lira-multiselect-options');
    const label = document.getElementById(options.getAttribute('aria-labelledby')).textContent;
    const clear = menu.querySelector('.lira-multiselect-clear');
    function sync() {
      const labels = Array.from(options.querySelectorAll('input:checked'), input => input.labels[0].textContent.trim());
      summary.textContent = labels.length ? labels.join('、') : emptyLabel;
      clear.disabled = labels.length === 0;
      return labels.length ? `${label}：${summary.textContent}` : '';
    }
    return sync;
  });

  function sync(facets) {
    if (facets) {
      setOptions(get('Category'), facets.categories);
      setOptions(get('Tag'), facets.tags);
    }
    const labels = syncMenus.map(read => read());
    if (get('Category').value) labels.push(`曲风：${get('Category').value}`);
    if (get('Tag').value) labels.push(`标签：${get('Tag').value}`);
    applied.textContent = labels.filter(Boolean).join(' · ');
    applied.hidden = !advanced.hidden || !applied.textContent;
  }
  advanced.addEventListener('change', () => sync());
  get('More').addEventListener('click', () => {
    advanced.hidden = !advanced.hidden;
    get('More').setAttribute('aria-expanded', String(!advanced.hidden));
    sync();
  });
  get('Outside').addEventListener('click', () => {
    for (const input of advanced.querySelectorAll('input[type="checkbox"]')) {
      input.checked = input.value === 'named' || input.value === 'out';
    }
    get('Category').value = get('Tag').value = '';
    const root = get('Insights');
    root.dataset.ranking = 'songs';
    root.dataset.songOrder = 'songsByViewers';
    sync();
    openOutside();
  });
  return sync;
}
