'use strict';

import { positionSelectMenu } from './select-menu-position.js';

let selectMenuId = 0;
const enhancedSelects = new WeakMap();
const openSelectMenus = new Set();
let selectObserverInstalled = false;

const SELECT_VALUE = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
const SELECTED_INDEX = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');

function getVariant(select) {
  return (
    select.dataset.dropdownVariant || select.closest('[data-dropdown-variant]')?.dataset.dropdownVariant || 'default'
  );
}

function getLabelText(select) {
  const label = select.labels?.[0];
  if (!label) return '';
  const clone = label.cloneNode(true);
  clone.querySelectorAll('select').forEach((node) => node.remove());
  return clone.textContent.trim().replace(/\s+/g, ' ');
}

function createOptionGroup(nativeGroup, variant) {
  const group = document.createElement('div');
  group.className = 'lira-select-group';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', nativeGroup.label || '选项');
  if (nativeGroup.label) group.dataset.label = nativeGroup.label;
  group.dataset.variant = variant;
  return group;
}

function isSelectUnavailable(select) {
  return select.matches(':disabled') || Boolean(select.closest('[hidden]'));
}

function syncSelectedState(state) {
  const { select, trigger, valueNode, labelText } = state;
  const selectedIndex = select.selectedIndex;
  const selected = select.options[selectedIndex];
  const text = (selected?.label ?? selected?.textContent)?.trim() || '请选择';
  const title = select.title || '';
  const label = select.getAttribute('aria-label') || labelText;
  const optionNode = state.optionNodes[selectedIndex];
  const selectedOption = optionNode?.dataset.value === select.value ? optionNode : null;
  if (state.open && isSelectUnavailable(select)) closeMenu(state, { restoreFocus: false });
  if (state.selectedOption === selectedOption && valueNode.textContent === text && trigger.disabled === select.disabled
    && trigger.title === title && trigger.getAttribute('aria-label') === (label || '选择')
    && state.optionsRoot.getAttribute('aria-label') === (label || '选项')) return;

  valueNode.textContent = text;
  trigger.disabled = select.disabled;
  trigger.title = title;
  trigger.setAttribute('aria-label', label || '选择');
  state.optionsRoot.setAttribute('aria-label', label || '选项');

  if (state.selectedOption !== selectedOption) {
    state.selectedOption?.setAttribute('aria-selected', 'false');
    state.selectedOption?.classList.toggle('is-selected', false);
    selectedOption?.setAttribute('aria-selected', 'true');
    selectedOption?.classList.toggle('is-selected', true);
    if (state.createOptionIcon) {
      state.selectedIcon?.remove();
      state.selectedIcon = selected && state.createOptionIcon(selected);
      if (state.selectedIcon) trigger.prepend(state.selectedIcon);
    }
    state.selectedOption = selectedOption;
  }
}

function getEnabledOptions(menu) {
  return [...menu.querySelectorAll('[role="option"]:not([aria-disabled="true"])')].filter((option) => !option.hidden);
}

function filterOptions(state) {
  if (!state.search) return;
  const query = state.search.value.trim().toLocaleLowerCase();
  const options = [...state.optionsRoot.querySelectorAll('[role="option"]')];
  for (const option of options) option.hidden = !option.textContent.toLocaleLowerCase().includes(query);
  for (const group of state.optionsRoot.querySelectorAll('[role="group"]')) {
    group.hidden = [...group.children].every((option) => option.hidden);
  }
  state.empty.hidden = options.some((option) => !option.hidden);
}

function focusOption(state, index) {
  const options = getEnabledOptions(state.menu);
  if (!options.length) {
    state.menu.focus({ preventScroll: true });
    return;
  }
  const next = options[Math.max(0, Math.min(index, options.length - 1))];
  options.forEach((option) => option.classList.toggle('is-keyboard-focused', option === next));
  next.focus({ preventScroll: true });
  const bounds = state.optionsRoot.getBoundingClientRect();
  const optionBounds = next.getBoundingClientRect();
  if (optionBounds.top < bounds.top) state.optionsRoot.scrollTop += optionBounds.top - bounds.top;
  else if (optionBounds.bottom > bounds.bottom) state.optionsRoot.scrollTop += optionBounds.bottom - bounds.bottom;
}

function closeMenu(state, { restoreFocus = true } = {}) {
  openSelectMenus.delete(state);
  if (!state.open) return;
  state.open = false;
  state.ancestorObserver.disconnect();
  state.wrapper.classList.remove('is-open', 'is-above');
  state.trigger.setAttribute('aria-expanded', 'false');
  if (state.menu.matches(':popover-open')) state.menu.hidePopover();
  state.menu.hidden = true;
  state.menu.removeAttribute('aria-activedescendant');
  state.menu
    .querySelectorAll('.is-keyboard-focused')
    .forEach((option) => option.classList.remove('is-keyboard-focused'));
  if (restoreFocus) state.trigger.focus({ preventScroll: true });
}

function openMenu(state, initialOffset = 0) {
  if (state.open || isSelectUnavailable(state.select)) return;
  closeOpenMenus(state);
  state.open = true;
  openSelectMenus.add(state);
  state.wrapper.classList.add('is-open');
  state.trigger.setAttribute('aria-expanded', 'true');
  state.menu.hidden = false;
  if (state.search) {
    state.search.value = '';
    filterOptions(state);
  }

  // A top-layer popover can outlive a hidden form panel. Observe only the open control's ancestors.
  state.ancestorObserver ??= new MutationObserver(() => {
    if (state.open && isSelectUnavailable(state.select)) closeMenu(state, { restoreFocus: false });
  });
  for (let node = state.wrapper; node; node = node.parentElement) {
    state.ancestorObserver.observe(node, { attributeFilter: node.tagName === 'FIELDSET' ? ['hidden', 'disabled'] : ['hidden'] });
  }
  // Keep the DOM ancestry (labels, themes and dialogs), but escape clipping and stacking contexts.
  state.menu.showPopover({ source: state.trigger });
  positionSelectMenu(state);

  const options = getEnabledOptions(state.menu);
  const selectedIndex = options.findIndex((option) => option.getAttribute('aria-selected') === 'true');
  if (state.search) state.search.focus({ preventScroll: true });
  else focusOption(state, selectedIndex < 0 ? 0 : selectedIndex + initialOffset);
  state.select.dispatchEvent(new Event('lira-select-open', { bubbles: true }));
}

function closeOpenMenus(except) {
  if (openSelectMenus.size === 0) return;
  for (const state of [...openSelectMenus]) {
    if (state !== except) closeMenu(state, { restoreFocus: false });
  }
}

function selectOption(state, optionNode, option) {
  if (!state.open || isSelectUnavailable(state.select) || optionNode.hidden) return;
  const nextIndex = Number(optionNode.dataset.index);
  if (state.select.options[nextIndex] !== option || state.optionNodes[nextIndex] !== optionNode
    || option.hidden || option.disabled || option.parentNode?.hidden || option.parentNode?.disabled) return;
  const changed = state.select.selectedIndex !== nextIndex;
  if (changed) state.select.selectedIndex = nextIndex;
  else syncSelectedState(state);
  closeMenu(state);
  if (changed) state.select.dispatchEvent(new Event('change', { bubbles: true }));
}

function buildOptions(state) {
  state.optionsRoot.replaceChildren();
  state.optionNodes = [];
  state.selectedOption = undefined;
  const showGroups = !state.select.hasAttribute('data-select-ungrouped');
  const groups = new Map();
  for (const [index, option] of Array.from(state.select.options).entries()) {
    const parent = option.parentNode;
    const nativeGroup = parent?.tagName === 'OPTGROUP' ? parent : null;
    if (option.hidden || nativeGroup?.hidden) continue;
    if (showGroups && nativeGroup && !groups.has(nativeGroup)) {
      const group = createOptionGroup(nativeGroup, state.variant);
      state.optionsRoot.append(group);
      groups.set(nativeGroup, group);
    }
    const optionNode = document.createElement('button');
    optionNode.type = 'button';
    optionNode.className = 'lira-select-option';
    optionNode.setAttribute('role', 'option');
    optionNode.setAttribute('aria-selected', 'false');
    optionNode.dataset.value = option.value;
    optionNode.dataset.index = String(index);
    optionNode.textContent = (option.label ?? option.textContent).trim();
    const icon = state.createOptionIcon?.(option);
    if (icon) optionNode.prepend(icon);
    if (state.select.hasAttribute('data-select-font-preview')) {
      optionNode.style.fontFamily = option.dataset.fontFamily || (option.value.startsWith('"') ? option.value : '');
    }
    const disabled = Boolean(option.disabled || nativeGroup?.disabled);
    optionNode.setAttribute('aria-disabled', String(disabled));
    optionNode.disabled = disabled;
    (groups.get(nativeGroup) || state.optionsRoot).append(optionNode);
    state.optionNodes[index] = optionNode;
    optionNode.addEventListener('click', () => selectOption(state, optionNode, option));
  }
  if (!state.optionNodes.length && !state.search) {
    const empty = document.createElement('div');
    empty.className = 'lira-select-empty';
    empty.textContent = '暂无可选项';
    state.optionsRoot.append(empty);
  }
  filterOptions(state);
  syncSelectedState(state);
  if (state.open) positionSelectMenu(state);
  if (state.open && document.activeElement !== state.search) {
    const options = getEnabledOptions(state.menu);
    const selectedIndex = Math.max(
      0,
      options.findIndex((option) => option.getAttribute('aria-selected') === 'true'),
    );
    focusOption(state, selectedIndex);
  }
}

function patchNativeValue(state) {
  const { select } = state;
  if (SELECT_VALUE?.get && SELECT_VALUE?.set) {
    Object.defineProperty(select, 'value', {
      configurable: true,
      get() {
        return SELECT_VALUE.get.call(this);
      },
      set(nextValue) {
        SELECT_VALUE.set.call(this, nextValue);
        syncSelectedState(state);
      },
    });
  }
  if (SELECTED_INDEX?.get && SELECTED_INDEX?.set) {
    Object.defineProperty(select, 'selectedIndex', {
      configurable: true,
      get() {
        return SELECTED_INDEX.get.call(this);
      },
      set(nextIndex) {
        SELECTED_INDEX.set.call(this, nextIndex);
        syncSelectedState(state);
      },
    });
  }
}

function observeSelect(state) {
  state.observer.observe(state.select, {
    childList: true,
    characterData: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled', 'hidden', 'label', 'selected', 'value', 'data-font-family', 'title'],
  });
  state.observing = true;
}

function enhanceSelect(select, createOptionIcon) {
  if (!(select instanceof HTMLSelectElement) || select.multiple) return null;
  const existing = enhancedSelects.get(select);
  if (existing) {
    if (!existing.observing || (createOptionIcon && existing.createOptionIcon !== createOptionIcon)) {
      if (createOptionIcon) existing.createOptionIcon = createOptionIcon;
      if (!existing.observing) observeSelect(existing);
      buildOptions(existing);
    }
    return existing;
  }
  const labelText = select.getAttribute('aria-label') || getLabelText(select);
  const wrapper = document.createElement('div');
  wrapper.className = 'lira-select';
  const variant = getVariant(select);
  wrapper.dataset.selectVariant = variant;
  select.parentNode.insertBefore(wrapper, select);
  wrapper.append(select);

  const id = select.id || `lira-select-${++selectMenuId}`;
  const menuId = `${id}-options`;
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'lira-select-trigger';
  trigger.id = `${id}-trigger`;
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-controls', menuId);
  trigger.setAttribute('aria-expanded', 'false');
  if (select.hasAttribute('aria-label')) trigger.setAttribute('aria-label', select.getAttribute('aria-label'));
  const valueNode = document.createElement('span');
  valueNode.className = 'lira-select-value';
  valueNode.id = `${id}-value`;
  trigger.setAttribute('aria-describedby', [valueNode.id, select.getAttribute('aria-describedby')].filter(Boolean).join(' '));
  const chevron = document.createElement('span');
  chevron.className = 'lira-select-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  trigger.append(valueNode, chevron);

  const menu = document.createElement('div');
  menu.className = 'lira-select-menu';
  menu.popover = 'manual';
  menu.hidden = true;
  menu.setAttribute('tabindex', '-1');
  let optionsRoot = menu;
  let search = null;
  let empty = null;
  if (select.hasAttribute('data-select-search')) {
    menu.classList.add('lira-select-searchable');
    search = document.createElement('input');
    search.type = 'search';
    search.className = 'lira-select-search';
    search.placeholder = '搜索名称';
    search.setAttribute('aria-label', `${labelText || '选项'}：搜索`);
    search.setAttribute('aria-controls', menuId);
    optionsRoot = document.createElement('div');
    empty = document.createElement('div');
    empty.className = 'lira-select-empty';
    empty.textContent = '没有匹配的选项';
    empty.setAttribute('role', 'status');
    menu.append(search, optionsRoot, empty);
  }
  optionsRoot.id = menuId;
  optionsRoot.setAttribute('role', 'listbox');
  const labelledBy = select.getAttribute('aria-labelledby');
  if (labelledBy) {
    trigger.setAttribute('aria-labelledby', labelledBy);
    optionsRoot.setAttribute('aria-labelledby', labelledBy);
  }
  const state = {
    select,
    createOptionIcon,
    wrapper,
    trigger,
    valueNode,
    menu,
    optionsRoot,
    search,
    empty,
    variant,
    labelText,
    open: false,
    observer: null,
  };
  enhancedSelects.set(select, state);

  select.addEventListener('focus', () => trigger.focus({ preventScroll: true }));
  select.classList.add('lira-select-native');
  select.setAttribute('tabindex', '-1');
  select.setAttribute('aria-hidden', 'true');
  wrapper.append(trigger, menu);
  buildOptions(state);
  patchNativeValue(state);
  search?.addEventListener('input', () => {
    filterOptions(state);
    if (state.open) positionSelectMenu(state);
  });
  menu.addEventListener('toggle', (event) => {
    if (event.newState === 'closed' && !menu.matches(':popover-open')) closeMenu(state, { restoreFocus: false });
  });

  trigger.addEventListener('click', () => (state.open ? closeMenu(state) : openMenu(state)));
  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault();
      openMenu(state, 1);
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault();
      openMenu(state, -1);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      state.open ? closeMenu(state) : openMenu(state);
    }
  });
  menu.addEventListener('keydown', (event) => {
    const options = getEnabledOptions(menu);
    if (event.target === search && event.key === 'Enter') {
      event.preventDefault();
      return;
    }
    if (event.target === search && !['ArrowDown', 'ArrowUp', 'Escape', 'Tab'].includes(event.key)) return;
    const current = options.indexOf(document.activeElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault();
      focusOption(state, current < 0 ? 0 : (current + 1) % options.length);
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault();
      focusOption(state, current < 0 ? options.length - 1 : (current - 1 + options.length) % options.length);
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      focusOption(state, event.key === 'Home' ? 0 : options.length - 1);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (current >= 0) options[current].click();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(state);
    } else if (event.key === 'Tab') {
      // Native Tab/Shift+Tab should continue from the trigger's position in the form.
      closeMenu(state);
    }
  });
  menu.addEventListener('focusout', () => {
    setTimeout(() => {
      if (state.open && !wrapper.contains(document.activeElement)) closeMenu(state, { restoreFocus: false });
    }, 0);
  });
  select.addEventListener('change', () => syncSelectedState(state));
  state.observer = new MutationObserver(() => buildOptions(state));
  observeSelect(state);
  return state;
}

function installSelectObserver() {
  if (selectObserverInstalled || !document.body || typeof MutationObserver === 'undefined') return;
  selectObserverInstalled = true;
  // Delegate long-lived listeners so they never retain individual controls.
  document.addEventListener('pointerdown', (event) => {
    if (openSelectMenus.size === 0) return;
    const wrapper = event.target.closest?.('.lira-select');
    closeOpenMenus(enhancedSelects.get(wrapper?.querySelector('select')));
  });
  document.addEventListener('scroll', (event) => {
    if (openSelectMenus.size === 0) return;
    if (event.target.closest?.('.lira-select-menu')) return;
    for (const state of [...openSelectMenus]) {
      if (!state.select.isConnected) {
        closeMenu(state, { restoreFocus: false });
        continue;
      }
      const rect = state.trigger.getBoundingClientRect();
      // Ignore a queued scroll that already happened before this menu was positioned.
      if (rect.top !== state.anchorRect.top || rect.left !== state.anchorRect.left) {
        closeMenu(state, { restoreFocus: false });
      }
    }
  }, true);
  window.addEventListener('resize', () => closeOpenMenus());
  document.addEventListener('reset', (event) => {
    const form = event.target;
    if (form.tagName !== 'FORM') return;
    setTimeout(() => {
      for (const select of form.elements) {
        const state = enhancedSelects.get(select);
        if (state && select.isConnected) syncSelectedState(state);
      }
    }, 0);
  }, true);
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.removedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE || node.isConnected) continue;
        if (node.tagName !== 'SELECT' && !node.childElementCount) continue;
        const selects = node.tagName === 'SELECT' ? [node] : node.querySelectorAll('select');
        for (const select of selects) {
          const state = enhancedSelects.get(select);
          if (!state || select.isConnected) continue;
          closeMenu(state, { restoreFocus: false });
          state.observer.disconnect();
          state.observing = false;
        }
      }
      for (const node of record.addedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE && node.isConnected && (node.tagName === 'SELECT' || node.childElementCount)) enhanceSelects(node);
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

export function enhanceSelects(root = document, { createOptionIcon } = {}) {
  installSelectObserver();
  const selects = [];
  if (root?.tagName === 'SELECT') selects.push(root);
  if (root?.querySelectorAll) selects.push(...root.querySelectorAll('select'));
  selects.forEach(select => enhanceSelect(select, createOptionIcon));
  return selects.length;
}
