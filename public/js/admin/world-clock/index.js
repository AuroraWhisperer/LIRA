'use strict';

import { baseCities, DEFAULT_IDS, cityFilter } from './base-cities.js';
import { clockAt, dayDifference, isDaylight, sunDirection } from './time.js';
import { createGlobe } from './globe.js';
import { preloadGlobeMaps } from './globe-textures.js';
import { createTemperatureController } from './temperature.js';
import { mountCityDrag } from './city-drag.js';
import { createCityPicker } from './city-picker.js';

const STORAGE_KEY = 'admin.worldClock';
let cities = baseCities;
let cityById = new Map(cities.map(city => [city.id, city]));
let directoryRequest;
let initialized = false;

function loadDirectory() {
  return directoryRequest ||= import('./cities.js').then(({ CITIES }) => {
    cities = CITIES;
    cityById = new Map(cities.map(city => [city.id, city]));
  }).catch(error => { directoryRequest = null; throw error; });
}

function icon(name, className = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#world-clock-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.setAttribute('class', className);
  svg.append(use);
  return svg;
}

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function renderTime(node, clock) {
  if (!node.querySelector('span')) {
    const seconds = document.createElement('span');
    seconds.className = 'world-clock-seconds';
    node.replaceChildren(document.createTextNode(''), seconds);
  }
  const time = `${clock.hour}:${clock.minute}`;
  if (node.firstChild.nodeValue !== time) node.firstChild.nodeValue = time;
  setText(node.lastChild, `:${clock.second}`);
}

export function initWorldClock() {
  const root = document.getElementById('otherWorldClockFeature');
  if (initialized || !root) return;
  initialized = true;
  const mainPage = document.getElementById('otherAssistantPage');
  const elements = Object.fromEntries([...root.querySelectorAll('[data-world-clock]')]
    .map(node => [node.dataset.worldClock, node]));
  const get = name => elements[name];
  const events = new AbortController();
  const listen = (node, name, listener) => node.addEventListener(name, listener, { signal: events.signal });
  let saved;
  try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY)); } catch { saved = null; }
  let ids = Array.isArray(saved?.ids) ? [...new Set(saved.ids)] : [...DEFAULT_IDS];
  const selectedCities = () => ids.map(id => cityById.get(id)).filter(Boolean);
  let format = saved?.format === '12' ? '12' : '24';
  let selectedId = ids.includes(saved?.selectedId) ? saved.selectedId : (ids[0] || null);
  let customOrder = saved?.customOrder === true;
  let rows = [];
  let renderedDirectory;
  const weatherRows = new Map();
  let globe;
  let globeStarted = false;
  let globeReady = false;
  let globeVisible = false;
  let timer;
  let active = false;
  let disposed = false;
  let directoryTask;
  let lastSunMinute = -1;
  let menuCityId = null;
  let menuAnchor = null;
  const temperatures = createTemperatureController({
    getCities: selectedCities,
    onChange(id) {
      const row = weatherRows.get(id);
      if (active && row) renderTemperatures([row]);
    },
  });
  const cityDrag = mountCityDrag(get('list'), { beforeDrag: closeCityMenu, commit: reorderCities });
  const cityPicker = createCityPicker({
    dialog: get('dialog'), search: get('search'), results: get('results'),
    footer: get('catalog-footer'), summary: get('catalog-summary'), more: get('more'), closeButton: get('close'),
    getSelectedIds: () => ids,
    getCities: () => cities,
    getFormat: () => format,
    createAddIcon: () => icon('plus'),
    onAdd(city) {
      ids.push(city.id);
      get('filter').value = '';
      renderCards();
      selectCity(city.id);
      rows.find(row => row.city.id === city.id)?.button.focus();
      temperatures.refreshCity(city);
    },
    onOpenChange() { syncGlobeActivity(); tick(); },
  });

  function renderTemperatures(changed = rows) {
    for (const row of changed) {
      const state = temperatures.get(row.city.id);
      const value = state?.data ? `${Math.round(state.data.temperature)}°C` : '—°C';
      const condition = state?.data?.condition || (state?.loading ? '天气更新中' : '暂无天气');
      setText(row.temperature, `${value}${state?.data && state.failed ? '*' : ''}`);
      setText(row.condition, `${condition}${state?.data?.condition && state.failed ? '*' : ''}`);
      row.temperature.classList.toggle('is-stale', Boolean(state?.failed));
      const updated = state?.data ? new Date(state.data.updatedAt).toLocaleString('zh-CN', {
        timeZone: row.city.zone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
      }) : '';
      const status = state?.loading ? '正在更新' : state?.failed ? (state.data ? '未更新，显示上次天气' : '天气暂不可用') : '当前天气';
      row.temperature.title = `${status}${updated ? ` · 微软天气更新于当地 ${updated}` : ''}`;
      row.condition.title = `${condition} · ${row.temperature.title}`;
      row.button.setAttribute('aria-description', row.temperature.title);
    }
  }

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ids, format, selectedId, customOrder }));
      get('save-warning').hidden = true;
    } catch (error) {
      get('save-warning').hidden = false;
      console.warn('世界地图设置未保存。', error);
    }
  }

  function syncMarkers(focus = false) {
    globe?.setCities(selectedCities(), selectedId);
    if (focus && cityById.has(selectedId)) globe?.focus(cityById.get(selectedId));
  }

  function selectCity(id, showDetails = false) {
    selectedId = id;
    save();
    for (const row of rows) {
      row.card.classList.toggle('is-selected', row.city.id === id);
      row.button.setAttribute('aria-pressed', String(row.city.id === id));
    }
    syncMarkers(true);
    get('details').hidden = !showDetails;
    tick();
    if (showDetails) get('details').focus({ preventScroll: true });
  }

  function closeDetails() {
    const restoreFocus = get('details').contains(document.activeElement);
    get('details').hidden = true;
    if (restoreFocus) (rows.find(row => row.city.id === selectedId)?.button || get('globe')).focus({ preventScroll: true });
  }

  function closeCityMenu() {
    if (get('city-menu').matches(':popover-open')) get('city-menu').hidePopover();
    menuCityId = null;
  }

  function openCityMenu(event, city, button) {
    event.preventDefault();
    cityDrag.cancel();
    closeCityMenu();
    menuCityId = city.id;
    get('remove-city').setAttribute('aria-label', `从列表移除${city.name}`);
    get('city-menu').setAttribute('aria-label', `${city.name}操作`);
    button.closest('.world-clock-city').classList.add('is-menu-open');
    button.setAttribute('aria-expanded', 'true');
    button.focus({ preventScroll: true });
    const menu = get('city-menu');
    menu.showPopover({ source: button });
    const rect = button.getBoundingClientRect();
    menuAnchor = rect;
    const x = rect.right + 8 + menu.offsetWidth <= window.innerWidth - 8
      ? rect.right + 8 : rect.left - menu.offsetWidth - 8;
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(rect.top, window.innerHeight - menu.offsetHeight - 8))}px`;
    get('remove-city').focus({ preventScroll: true });
  }

  function removeCity(id) {
    closeCityMenu();
    const index = rows.findIndex(row => row.city.id === id);
    ids = ids.filter(cityId => cityId !== id);
    if (selectedId === id) {
      closeDetails();
      selectedId = (rows[index + 1] || rows[index - 1])?.city.id || ids[0] || null;
    }
    save();
    syncMarkers(true);
    renderCards();
    const nextRow = rows[Math.min(index, rows.length - 1)];
    (nextRow?.button || get('add')).focus();
  }

  function renderCards() {
    renderedDirectory = cities;
    cityDrag.cancel();
    closeCityMenu();
    const list = get('list');
    list.replaceChildren();
    rows = [];
    const visible = selectedCities().filter(cityFilter(get('filter').value));
    for (const city of visible) {
      const card = document.createElement('article');
      card.className = `world-clock-city${city.id === selectedId ? ' is-selected' : ''}`;
      card.dataset.worldClockCity = city.id;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'world-clock-city-select';
      button.setAttribute('aria-pressed', String(city.id === selectedId));
      button.setAttribute('aria-haspopup', 'menu');
      button.setAttribute('aria-expanded', 'false');
      button.setAttribute('aria-keyshortcuts', 'Shift+F10 Alt+ArrowUp Alt+ArrowDown');
      button.title = '按住拖动调整顺序；Alt+↑/↓ 上下移动；右键打开城市操作';
      button.innerHTML = '<div class="world-clock-city-heading"><span class="world-clock-city-name"></span><span class="world-clock-city-country"></span><span class="world-clock-city-zone"><span class="world-clock-city-offset"></span></span></div><div class="world-clock-city-body"><div><div class="world-clock-city-time-row"><time class="world-clock-city-time"></time><span class="world-clock-city-period"></span></div><div class="world-clock-city-date"><span class="world-clock-date-text"></span><span class="world-clock-day-change"></span></div></div><div class="world-clock-weather"><span class="world-clock-temperature"></span><span class="world-clock-condition"></span></div></div>';
      button.querySelector('.world-clock-city-name').textContent = city.name;
      const action = document.createElement('span');
      action.className = 'sr-only';
      action.textContent = '定位';
      button.prepend(action);
      button.querySelector('.world-clock-city-country').textContent = city.name === city.country ? '' : city.country;
      button.addEventListener('click', () => selectCity(city.id));
      button.addEventListener('contextmenu', event => openCityMenu(event, city, button));
      button.addEventListener('keydown', event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openCityMenu(event, city, button);
        if (event.altKey && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
          event.preventDefault();
          cityDrag.cancel();
          const order = rows.map(row => row.city.id);
          const index = order.indexOf(city.id);
          const next = index + (event.key === 'ArrowUp' ? -1 : 1);
          if (next < 0 || next >= order.length) return;
          [order[index], order[next]] = [order[next], order[index]];
          reorderCities(order, city.id);
        }
      });
      const lightIcon = icon('sun', 'world-clock-light-icon');
      const temperature = button.querySelector('.world-clock-temperature');
      const condition = button.querySelector('.world-clock-condition');
      lightIcon.removeAttribute('aria-hidden');
      button.querySelector('.world-clock-city-offset').before(lightIcon);
      card.append(button);
      list.append(card);
      rows.push({ city, card, button, lightIcon, temperature, condition, time: button.querySelector('time'),
        period: button.querySelector('.world-clock-city-period'), offset: button.querySelector('.world-clock-city-offset'),
        date: button.querySelector('.world-clock-date-text'), difference: button.querySelector('.world-clock-day-change') });
    }
    if (!visible.length) {
      const empty = document.createElement('div');
      empty.className = 'world-clock-empty';
      empty.textContent = ids.length ? '未找到城市' : '尚未添加城市';
      if (!ids.length) {
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'primary';
        add.textContent = '添加城市';
        add.addEventListener('click', openAdd);
        empty.append(add);
      }
      list.append(empty);
    }
    weatherRows.clear();
    for (const row of rows) weatherRows.set(row.city.id, row);
    renderTemperatures();
    tick();
  }

  function reorderCities(order, movedId) {
    closeCityMenu();
    const visible = new Set(order);
    let index = 0;
    if (!customOrder) {
      const now = new Date();
      const offsets = new Map(selectedCities().map(city => [city.id, clockAt(city.zone, now).offsetMinutes]));
      const sorted = ids.filter(id => offsets.has(id)).sort((a, b) => offsets.get(a) - offsets.get(b));
      let slot = 0;
      ids = ids.map(id => offsets.has(id) ? sorted[slot++] : id);
    }
    // A filtered reorder only replaces the visible slots; hidden cities keep their positions.
    ids = ids.map(id => visible.has(id) ? order[index++] : id);
    customOrder = true;
    rows.sort((a, b) => ids.indexOf(a.city.id) - ids.indexOf(b.city.id));
    const list = get('list');
    rows.forEach((row, position) => {
      if (list.children[position] !== row.card) list.moveBefore(row.card, list.children[position]);
    });
    save();
    get('order-status').textContent = `${cityById.get(movedId).name}已移至第 ${ids.indexOf(movedId) + 1} 位，共 ${ids.length} 座城市`;
  }

  function tick() {
    if (!active || disposed) return;
    const now = new Date();
    const minute = Math.floor(now.getTime() / 60000);
    if (get('dialog').open) {
      cityPicker.updateTime(now, format);
      return;
    }
    const reference = rows.length ? clockAt('Asia/Shanghai', now, format) : null;
    const sun = sunDirection(now);
    const clocks = new Map(rows.map(({ city }) => [city.id, clockAt(city.zone, now, format)]));
    if (!customOrder && !cityDrag.dragging) {
      rows.sort((a, b) => clocks.get(a.city.id).offsetMinutes - clocks.get(b.city.id).offsetMinutes
        || ids.indexOf(a.city.id) - ids.indexOf(b.city.id));
      const list = get('list');
      rows.forEach((row, index) => {
        if (list.children[index] !== row.card) {
          closeCityMenu();
          list.moveBefore(row.card, list.children[index]);
        }
      });
    }
    for (const row of rows) {
      const clock = clocks.get(row.city.id);
      renderTime(row.time, clock);
      row.time.dateTime = now.toISOString();
      setText(row.period, clock.period);
      setText(row.offset, clock.offset);
      setText(row.date, `${clock.dateLabel} · ${clock.weekday}`);
      setText(row.difference, dayDifference(clock, reference));
      const daylight = isDaylight(row.city, sun);
      if (row.daylight !== daylight) {
        row.daylight = daylight;
        row.lightIcon.querySelector('use').setAttribute('href', `#world-clock-${daylight ? 'sun' : 'moon'}`);
        row.lightIcon.classList.toggle('is-night', !daylight);
        row.lightIcon.setAttribute('aria-label', daylight ? '白昼' : '黑夜');
      }
    }
    const city = cityById.get(selectedId);
    if (city && !get('details').hidden) {
      const clock = clocks.get(selectedId) || clockAt(city.zone, now, format);
      setText(get('name'), city.name);
      setText(get('country'), city.name === city.country ? '' : city.country);
      get('country').hidden = city.name === city.country;
      setText(get('zone'), city.zone);
      setText(get('offset'), clock.offset);
      renderTime(get('time'), clock);
      get('time').dateTime = now.toISOString();
      setText(get('period'), clock.period);
      setText(get('date'), `${clock.fullDate} · ${clock.weekday}`);
    }
    const focusDisabled = !cityById.has(selectedId) || !globeReady;
    if (get('focus').disabled !== focusDisabled) get('focus').disabled = focusDisabled;
    if (globe && minute !== lastSunMinute) {
      globe.setSun(now);
      lastSunMinute = minute;
    }
  }

  function openAdd() {
    cityDrag.cancel();
    closeCityMenu();
    cityPicker.open();
    ensureDirectory();
  }

  function renderDirectory() {
    const focusedButton = document.activeElement;
    const focusedCityId = rows.find(row => row.button === focusedButton)?.city.id;
    renderCards();
    syncMarkers();
    if (focusedCityId) rows.find(row => row.city.id === focusedCityId)?.button.focus({ preventScroll: true });
  }

  function ensureDirectory() {
    if (cities !== baseCities || directoryTask) return;
    const missing = ids.filter(id => !cityById.has(id));
    directoryTask = loadDirectory().then(async () => {
      if (disposed) return;
      ids = ids.filter(id => cityById.has(id));
      if (!ids.includes(selectedId)) selectedId = ids[0] || null;
      if (active) renderDirectory();
      if (get('dialog').open) cityPicker.render();
      if (missing.length) {
        await initialWeather;
        if (!disposed) await temperatures.refreshCities(missing.map(id => cityById.get(id)).filter(Boolean));
      }
    }, error => {
      if (disposed) return;
      console.warn('扩展城市目录加载失败，已保留已选城市。', error);
    }).finally(() => { directoryTask = null; });
  }

  function syncGlobeActivity() {
    const drawing = active && globeVisible && !get('dialog').open;
    get('space').classList.toggle('is-active', drawing && document.hasFocus());
    globe?.setActive(drawing);
  }

  function syncVisibility() {
    if (disposed) return;
    const visible = !document.hidden && !root.hidden && mainPage.classList.contains('active');
    if (visible === active) return;
    active = visible;
    syncGlobeActivity();
    clearInterval(timer);
    if (active) {
      ensureDirectory();
      if (renderedDirectory !== cities) {
        renderDirectory();
      } else {
        renderTemperatures();
        tick();
      }
      loadGlobe();
      timer = setInterval(tick, 1000);
    } else {
      cityDrag.cancel();
      closeCityMenu();
      cityPicker.close();
    }
  }

  function globeError(message) {
    globeReady = false;
    get('message').textContent = message;
    get('message').hidden = false;
    for (const button of root.querySelectorAll('.world-clock-globe-controls button')) button.disabled = true;
  }

  function loadGlobe() {
    if (globeStarted) return;
    globeStarted = true;
    createGlobe(get('globe'), get('markers'), id => selectCity(id, true), rotating => get('rotate').setAttribute('aria-pressed', String(rotating)), globeError)
      .then(instance => {
        if (disposed) { instance.destroy(); return; }
        globe = instance;
        globeReady = true;
        syncGlobeActivity();
        syncMarkers(true);
        get('message').hidden = true;
        for (const button of root.querySelectorAll('.world-clock-globe-controls button')) button.disabled = false;
        tick();
      })
      .catch(error => { if (!disposed) globeError(error.message); });
  }

  listen(get('add'), 'click', openAdd);
  listen(get('remove-city'), 'click', () => removeCity(menuCityId));
  listen(get('city-menu'), 'beforetoggle', event => {
    if (event.newState !== 'closed') return;
    const row = rows.find(row => row.city.id === menuCityId);
    row?.card.classList.remove('is-menu-open');
    row?.button.setAttribute('aria-expanded', 'false');
  });
  listen(get('city-menu'), 'keydown', event => {
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      get('remove-city').focus();
    } else if (event.key === 'Tab') {
      const button = rows.find(row => row.city.id === menuCityId)?.button;
      closeCityMenu();
      button?.focus({ preventScroll: true });
    }
  });
  document.addEventListener('scroll', () => {
    if (!get('city-menu').matches(':popover-open')) return;
    const rect = rows.find(row => row.city.id === menuCityId).button.getBoundingClientRect();
    if (rect.top !== menuAnchor.top || rect.left !== menuAnchor.left) closeCityMenu();
  }, { capture: true, signal: events.signal });
  listen(window, 'resize', closeCityMenu);
  listen(get('details-close'), 'click', closeDetails);
  listen(document, 'keydown', event => {
    if (!active || event.key !== 'Escape' || get('dialog').open) return;
    if (get('city-menu').matches(':popover-open')) {
      event.preventDefault();
      event.stopPropagation();
      const button = rows.find(row => row.city.id === menuCityId)?.button;
      closeCityMenu();
      button?.focus({ preventScroll: true });
      return;
    }
    if (get('details').hidden) return;
    event.preventDefault();
    event.stopPropagation();
    closeDetails();
  });
  listen(get('filter'), 'input', renderCards);
  for (const button of root.querySelectorAll('[data-world-clock-format]')) {
    button.setAttribute('aria-pressed', String(button.dataset.worldClockFormat === format));
    listen(button, 'click', () => {
      format = button.dataset.worldClockFormat;
      for (const item of root.querySelectorAll('[data-world-clock-format]')) item.setAttribute('aria-pressed', String(item.dataset.worldClockFormat === format));
      save();
      tick();
    });
  }
  listen(document.getElementById('otherWorldClockFeatureTab'), 'pointerenter', () => {
    if (!globeStarted) preloadGlobeMaps();
  });
  listen(get('zoom-in'), 'click', () => globe?.zoom(0.12));
  listen(get('zoom-out'), 'click', () => globe?.zoom(-0.12));
  listen(get('rotate'), 'click', () => globe?.toggleRotation());
  listen(get('focus'), 'click', () => { if (selectedId) globe?.focus(cityById.get(selectedId)); });
  listen(window, 'focus', syncGlobeActivity);
  listen(window, 'blur', syncGlobeActivity);
  listen(document, 'visibilitychange', syncVisibility);
  const observer = new MutationObserver(syncVisibility);
  observer.observe(root, { attributes: true, attributeFilter: ['hidden'] });
  observer.observe(mainPage, { attributes: true, attributeFilter: ['class'] });
  const intersection = new IntersectionObserver(entries => {
    globeVisible = entries[0].isIntersecting;
    syncGlobeActivity();
  });
  intersection.observe(get('globe'));
  listen(window, 'pagehide', () => {
    disposed = true;
    get('space').classList.remove('is-active');
    cityDrag.dispose();
    temperatures.destroy();
    clearInterval(timer);
    observer.disconnect();
    intersection.disconnect();
    events.abort();
    globe?.destroy();
    closeCityMenu();
    cityPicker.dispose();
  });
  for (const button of root.querySelectorAll('.world-clock-globe-controls button')) button.disabled = true;
  const initialWeather = temperatures.start();
  if (ids.some(id => !cityById.has(id))) ensureDirectory();
  syncVisibility();
}
