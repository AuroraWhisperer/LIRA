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

export function initSongStatisticsFilterMenus(form) {
  const get = name => document.getElementById(`songStats${name}`);
  const menus = form.querySelectorAll('details.lira-multiselect');
  bindFilterMenuPopovers(menus);
  let hasUnknownChannel = false;

  const syncMenus = Array.from(menus, menu => {
    const summary = menu.querySelector('.lira-select-value');
    const emptyLabel = summary.textContent;
    const options = menu.querySelector('.lira-multiselect-options');
    const clear = menu.querySelector('.lira-multiselect-clear');
    const unknown = options.querySelector('input[name="channel"][value="unknown"]');
    function sync() {
      if (unknown) unknown.labels[0].hidden = !hasUnknownChannel && !unknown.checked;
      const labels = Array.from(options.querySelectorAll('input:checked'), input => input.labels[0].textContent.trim());
      summary.textContent = labels.length ? labels.join('、') : emptyLabel;
      clear.disabled = labels.length === 0;
    }
    menu.addEventListener('change', sync);
    return sync;
  });

  return function sync(facets) {
    if (facets) {
      hasUnknownChannel = facets.hasUnknownChannel;
      setOptions(get('Category'), facets.categories);
      setOptions(get('Tag'), facets.tags);
    }
    for (const syncMenu of syncMenus) syncMenu();
  };
}
