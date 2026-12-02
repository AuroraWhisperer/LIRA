'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');

async function createFixture() {
  class Element {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.nodeType = 1;
      this.children = [];
      this.dataset = {};
      this.style = { setProperty(name, value) { this[name] = value; } };
      if (tag === 'input') this.value = '';
      this.attributes = new Map();
      this.listeners = new Map();
      this.classList = { add() {}, remove() {}, toggle() {} };
    }
    get isConnected() { return this === document.body || !!this.parentNode?.isConnected; }
    get childElementCount() { return this.children.length; }
    get elements() { return this.querySelectorAll('select'); }
    append(...nodes) {
      for (const node of nodes) {
        node.remove();
        this.children.push(node);
        node.parentNode = this;
      }
    }
    insertBefore(node, reference) {
      node.remove();
      this.children.splice(this.children.indexOf(reference), 0, node);
      node.parentNode = this;
    }
    remove() {
      if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
      this.parentNode = null;
    }
    replaceChildren() { for (const node of [...this.children]) node.remove(); }
    querySelectorAll(selector) {
      const matches = (child) => {
        if (selector === 'select') return child.tagName === 'SELECT';
        if (selector.startsWith('[role="option"]')) return child.getAttribute('role') === 'option'
          && (!selector.includes(':not') || child.getAttribute('aria-disabled') !== 'true');
        if (selector === '[role="group"]') return child.getAttribute('role') === 'group';
        return false;
      };
      return this.children.flatMap((child) => [
        ...(matches(child) ? [child] : []),
        ...child.querySelectorAll(selector),
      ]);
    }
    setAttribute(name, value) { this.attributes.set(name, value); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    hasAttribute(name) { return this.attributes.has(name); }
    removeAttribute(name) { this.attributes.delete(name); }
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    focus() { document.activeElement = this; }
    showPopover() { this.popoverOpen = true; }
    hidePopover() { this.popoverOpen = false; }
    matches(selector) { return selector === ':disabled' ? !!this.disabled : selector === ':popover-open' && this.popoverOpen; }
    click() { if (!this.disabled) this.dispatchEvent({ type: 'click', target: this }); }
    get offsetWidth() { return 100; }
    get offsetHeight() { return 20; }
    getBoundingClientRect() { return { left: 0, top: 0, bottom: 20, width: 100, height: 20 }; }
    closest() { return null; }
    addEventListener(type, callback) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(callback);
    }
    removeEventListener(type, callback) { this.listeners.get(type)?.delete(callback); }
    dispatchEvent(event) { this.listeners.get(event.type)?.forEach((callback) => callback(event)); }
  }
  class Select extends Element {
    constructor() {
      super('select');
      this.options = [];
      this.labels = [];
      this._selectedIndex = -1;
    }
    get form() {
      for (let node = this.parentNode; node; node = node.parentNode) {
        if (node.tagName === 'FORM') return node;
      }
      return null;
    }
    get value() { return this.options[this._selectedIndex]?.value || ''; }
    set value(value) { this._selectedIndex = this.options.findIndex((option) => option.value === value); }
    get selectedIndex() { return this._selectedIndex; }
    set selectedIndex(value) { this._selectedIndex = value; }
  }
  const observers = [];
  class Observer {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(target) { this.target = target; }
    disconnect() { this.target = null; }
  }
  const document = new Element('document');
  document.body = new Element('body');
  document.createElement = (tag) => new Element(tag);
  const form = new Element('form');
  document.body.append(form);
  const timers = [];
  const { enhanceSelects } = await loadModuleExports(path.resolve('public/js/shared/select-menu.js'), {
    document, window: { innerWidth: 800, innerHeight: 600, addEventListener() {} }, HTMLSelectElement: Select, MutationObserver: Observer,
    Node: { ELEMENT_NODE: 1 }, setTimeout(callback) { timers.push(callback); },
    Event: class { constructor(type) { this.type = type; } },
  });
  const deliver = (removedNodes = [], addedNodes = []) => observers[0].callback([{ removedNodes, addedNodes }]);
  const flushTimers = () => { while (timers.length) timers.shift()(); };
  return { document, form, Select, observers, enhanceSelects, deliver, flushTimers };
}

test('enhanced selects close when disabled, reject pending choices and work after re-enabling', async () => {
  const f = await createFixture();
  const select = new f.Select();
  for (const [value, textContent] of [['shared', '使用上方登录账号'], ['separate', '单独登录主播账号']]) {
    const option = f.document.createElement('option');
    Object.assign(option, { value, textContent, disabled: false });
    select.append(option);
    select.options.push(option);
  }
  select.value = 'shared';
  select.disabled = true;
  f.form.append(select);
  f.enhanceSelects(select);
  const [, trigger, menu] = select.parentNode.children;
  const observer = f.observers.find((item) => item.target === select);
  const fire = (node, type, extra = {}) => node.dispatchEvent({ type, target: node, preventDefault() {}, ...extra });
  let changes = 0;
  select.addEventListener('change', () => { changes++; });
  assert.equal(trigger.disabled, true);
  select.disabled = false;
  observer.callback();
  assert.equal(trigger.disabled, false);
  fire(trigger, 'click');
  assert.equal(menu.hidden, false);
  const other = menu.querySelectorAll('[role="option"]')[1];
  select.disabled = true;
  fire(other, 'click');
  assert.equal(select.value, 'shared', 'a pending click must respect the native disabled state before observation');
  other.focus();
  fire(menu, 'keydown', { key: 'Enter' });
  assert.equal(select.value, 'shared', 'keyboard choice must respect the native disabled state before observation');
  observer.callback();
  assert.equal(trigger.disabled, true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(menu.hidden, true, 'a disabled select must not leave an interactive option panel open');
  assert.equal(changes, 0);
  select.disabled = false;
  observer.callback();
  assert.equal(trigger.disabled, false);
  fire(trigger, 'click');
  assert.equal(menu.hidden, false);
  fire(menu.querySelectorAll('[role="option"]')[1], 'click');
  assert.equal(select.value, 'separate');
  assert.equal(changes, 1);
  assert.equal(menu.hidden, true);
});

test('selects notify consumers once per opening, including keyboard opening, without polling or changing the value', async () => {
  const f = await createFixture();
  const select = new f.Select();
  f.form.append(select);
  let openings = 0;
  select.addEventListener('lira-select-open', () => { openings++; });
  f.enhanceSelects(select);
  const [, trigger, menu] = select.parentNode.children;
  const fire = (type, key) => trigger.dispatchEvent({ type, key, preventDefault() {} });
  assert.equal(openings, 0);
  fire('click');
  fire('keydown', 'ArrowDown');
  assert.equal(openings, 1, 'An already-open menu must not request another refresh');
  menu.dispatchEvent({ type: 'keydown', key: 'Escape', target: menu, preventDefault() {}, stopPropagation() {} });
  assert.equal(menu.hidden, true);
  assert.equal(openings, 1, 'Closing does not refresh');
  fire('keydown', 'Enter');
  assert.equal(openings, 2);
  fire('click');
  select.disabled = true;
  fire('click');
  assert.equal(openings, 2, 'Disabled routing controls must not refresh during processing');
  assert.equal(select.value, '');
});

test('disabled placeholders stay visible but cannot be picked by click or keyboard', async () => {
  const f = await createFixture();
  const select = new f.Select();
  for (const [value, text, disabled] of [['', '请选择观众', true], ['7', '观众', false], ['9', '其他观众', false]]) {
    const option = f.document.createElement('option');
    Object.assign(option, { value, textContent: text, disabled });
    select.append(option);
    select.options.push(option);
  }
  select.value = '';
  f.form.append(select);
  f.enhanceSelects(select);
  const [, trigger, menu] = select.parentNode.children;
  const [placeholder, viewer] = menu.querySelectorAll('[role="option"]');
  const fire = (node, type, extra = {}) => node.dispatchEvent({ type, target: node, preventDefault() {}, ...extra });
  assert.equal(placeholder.disabled, true);
  assert.equal(placeholder.getAttribute('aria-disabled'), 'true');
  fire(trigger, 'keydown', { key: 'ArrowDown' });
  assert.equal(f.document.activeElement, viewer, 'opening skips the placeholder without changing the selection');
  assert.equal(select.value, '');
  fire(menu, 'keydown', { key: 'Home' });
  assert.equal(f.document.activeElement, viewer);
  fire(menu, 'keydown', { key: 'Enter' });
  assert.equal(select.value, '7');
  fire(trigger, 'click');
  fire(placeholder, 'click');
  assert.equal(select.value, '7', 'even a dispatched placeholder click must not clear the selected viewer');
});

test('searchable font selects filter groups without changing selection and support text editing and keyboard choice', async () => {
  const f = await createFixture();
  const select = new f.Select();
  select.setAttribute('data-select-search', '');
  select.setAttribute('data-select-font-preview', '');
  const group = f.document.createElement('optgroup');
  group.label = '内置字体';
  for (const [value, name] of [['maiyuan', '荆南麦圆'], ['smiley', '得意黑']]) {
    const option = f.document.createElement('option');
    option.value = value;
    option.textContent = name;
    option.dataset.fontFamily = `"${name}"`;
    group.append(option);
    select.options.push(option);
  }
  select.append(group);
  select.selectedIndex = 0;
  f.form.append(select);
  f.enhanceSelects(select);
  const [, trigger, menu] = select.parentNode.children;
  const [search, list] = menu.children;
  const fire = (node, type, extra = {}) => node.dispatchEvent({ type, target: node, preventDefault() {}, ...extra });
  fire(trigger, 'click');
  assert.equal(f.document.activeElement, search);
  search.value = '得意';
  fire(search, 'input');
  const options = list.querySelectorAll('[role="option"]');
  assert.equal(options[0].hidden, true);
  assert.equal(options[1].hidden, false);
  assert.equal(select.value, 'maiyuan', 'filtering preserves the saved selection');
  let searchEnterPrevented = false;
  fire(menu, 'keydown', { target: search, key: 'Enter', preventDefault() { searchEnterPrevented = true; } });
  assert.equal(searchEnterPrevented, true, 'search confirmation must not submit the surrounding form');
  assert.equal(select.value, 'maiyuan');
  assert.equal(menu.hidden, false);
  search.value = '得意';
  fire(search, 'input');
  fire(menu, 'keydown', { target: search, key: 'ArrowDown' });
  assert.equal(f.document.activeElement, options[1]);
  fire(menu, 'keydown', { target: options[1], key: 'Enter' });
  assert.equal(select.value, 'smiley');
  assert.equal(menu.hidden, true);
  assert.equal(f.document.activeElement, trigger);
});

test('large selects update only changed choices and discard the selection cache when options rebuild', async t => {
  const f = await createFixture();
  const select = new f.Select();
  for (let index = 0; index < 500; index++) {
    const option = f.document.createElement('option');
    Object.assign(option, { value: `font-${index === 499 ? 0 : index}`, textContent: `Font ${index}` });
    select.append(option);
    select.options.push(option);
  }
  select.selectedIndex = 0;
  f.form.append(select);
  f.enhanceSelects(select);
  const [, trigger, menu] = select.parentNode.children;
  trigger.dispatchEvent({ type: 'click' });
  const options = menu.querySelectorAll('[role="option"]');
  const counts = { scanned: 0, attributes: 0 };
  const query = menu.querySelectorAll.bind(menu);
  menu.querySelectorAll = selector => {
    const nodes = query(selector);
    if (selector === '[role="option"]') counts.scanned += nodes.length;
    return nodes;
  };
  for (const option of options) {
    const setAttribute = option.setAttribute.bind(option);
    option.setAttribute = (name, value) => {
      if (name === 'aria-selected') counts.attributes++;
      setAttribute(name, value);
    };
  }
  let changes = 0;
  select.addEventListener('change', () => changes++);
  options[499].dispatchEvent({ type: 'click' });
  t.diagnostic(JSON.stringify(counts));
  assert.equal(select.selectedIndex, 499, 'duplicate values keep the chosen native option index');
  assert.equal(changes, 1);
  assert.equal(options[0].getAttribute('aria-selected'), 'false');
  assert.equal(options[499].getAttribute('aria-selected'), 'true');
  assert.equal(counts.scanned, 0);
  assert.equal(counts.attributes, 2);
  select.selectedIndex = 499;
  assert.equal(counts.attributes, 2, 'repeating the current selection does not rewrite options');
  select.value = 'font-1';
  assert.equal(options[499].getAttribute('aria-selected'), 'false');
  assert.equal(options[1].getAttribute('aria-selected'), 'true');
  select.value = 'missing';
  assert.equal(options[1].getAttribute('aria-selected'), 'false');
  assert.equal(counts.attributes, 5, 'clearing selection only updates the previous choice');
  select.selectedIndex = 2;
  const observer = f.observers.find(item => item.target === select);
  select.options[2].textContent = 'Renamed font';
  observer.callback();
  const rebuilt = menu.querySelectorAll('[role="option"]');
  assert.equal(trigger.children[0].textContent, 'Renamed font');
  assert.equal(rebuilt[2].getAttribute('aria-selected'), 'true');
  assert.equal(rebuilt[499].getAttribute('aria-selected'), 'false');
  Object.getOwnPropertyDescriptor(f.Select.prototype, 'selectedIndex').set.call(select, 3);
  select.dispatchEvent({ type: 'change' });
  assert.equal(rebuilt[2].getAttribute('aria-selected'), 'false');
  assert.equal(rebuilt[3].getAttribute('aria-selected'), 'true');
});

test('removing repeated dynamic selects releases observers and does not accumulate external listeners', async () => {
  const f = await createFixture();
  for (let index = 0; index < 100; index += 1) {
    const select = new f.Select();
    f.form.append(select);
    f.enhanceSelects(select);
    const wrapper = select.parentNode;
    wrapper.remove();
    f.deliver([wrapper]);
  }
  assert.equal(f.form.children.length, 0);
  assert.ok((f.document.listeners.get('pointerdown')?.size || 0) <= 1);
  assert.ok((f.form.listeners.get('reset')?.size || 0) <= 1);
  assert.equal(f.observers.filter((observer) => observer.target).length, 1);
});

test('moving or reinserting a select preserves one wrapper and restores option observation', async () => {
  const f = await createFixture();
  const select = new f.Select();
  f.form.append(select);
  f.enhanceSelects(select);
  const wrapper = select.parentNode;
  const observer = f.observers.find((item) => item.target === select);
  f.deliver([select], [wrapper]);
  assert.equal(observer.target, select, 'wrapping is a connected move');
  f.document.body.append(wrapper);
  f.deliver([wrapper], [wrapper]);
  assert.equal(observer.target, select);
  wrapper.remove();
  f.deliver([wrapper]);
  assert.equal(observer.target, null);
  f.form.append(wrapper);
  f.deliver([], [wrapper]);
  f.enhanceSelects(select);
  assert.equal(observer.target, select);
  assert.equal(select.parentNode, wrapper);
  assert.equal(f.observers.length, 2);
});
