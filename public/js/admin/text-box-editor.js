import { createRichTextSelection } from './rich-text-selection.js';
import { renderTextBox } from '../shared/text-box-renderer.js';
import { normalizeTextBoxConfig } from '../shared/text-box-config.js';
import { previewElement } from './component-preview-elements.js';
import { mountRichTextToolbar } from './rich-text-toolbar.js';
import { readTextStyle } from '../shared/text-style.js';

function contentSignature({ scrollMode, scrollSpeed, backgroundColor, ...content }) {
  return JSON.stringify(content);
}

export function readTextBoxNodes(editor, config, range) {
  const nodes = [];
  function text(value, element) {
    if (!value) return;
    const node = { type: 'text', text: value, ...readTextStyle(element, editor, config) };
    const previous = nodes.at(-1);
    if (previous?.type === 'text' && JSON.stringify({ ...previous, text: '' }) === JSON.stringify({ ...node, text: '' })) previous.text += value;
    else nodes.push(node);
  }
  function visit(node) {
    if (range && !range.intersectsNode(node)) return;
    if (node !== editor && node.previousSibling && (!range || nodes.length)
      && [node.nodeName, node.previousSibling.nodeName].some(name => ['DIV', 'P'].includes(name))) {
      text('\n', node.nodeType === Node.TEXT_NODE ? node.parentElement : node);
    }
    if (node.nodeType === Node.TEXT_NODE) {
      text(node.data.slice(range?.startContainer === node ? range.startOffset : 0,
        range?.endContainer === node ? range.endOffset : node.data.length), node.parentElement);
      return;
    }
    if (node.dataset?.textBoxNode) { nodes.push(JSON.parse(node.dataset.textBoxNode)); return; }
    if (node.nodeName === 'BR') { text('\n', node.parentElement); return; }
    for (const child of node.childNodes) {
      if (child.nodeName === 'BR' && !child.nextSibling && ['DIV', 'P'].includes(node.nodeName)) continue;
      visit(child);
    }
  }
  visit(editor);
  return nodes;
}

export function mountTextBoxEditor(host, { getConfig, onChange, onError }) {
  const lifetime = new AbortController();
  const listen = (node, event, callback) => node.addEventListener(event, callback, { signal: lifetime.signal });
  const wrapper = previewElement('div', 'text-box-composer');
  const editor = previewElement('div', 'text-box-editor');
  editor.contentEditable = 'true';
  editor.setAttribute('role', 'textbox');
  editor.setAttribute('aria-label', '文本框内容');
  editor.setAttribute('aria-multiline', 'true');
  editor.dataset.placeholder = '输入文字，也可以插入礼物、图片和颜文字…';
  editor.spellcheck = false;
  wrapper.append(editor);
  host.append(wrapper);
  const selectionState = createRichTextSelection(editor, '[data-text-box-node]');
  const { currentRange, select, restore, expand: expandAtoms } = selectionState;
  let previous = '';
  let disabled = false;
  let applyingCommand = false;
  let insertionId = 0;

  function hasTextSelection(range) {
    return range && !range.collapsed && editor.contains(range.commonAncestorContainer)
      && readTextBoxNodes(editor, getConfig(), range).some(node => node.type === 'text' && node.text.length);
  }
  function sync() {
    try {
      const config = normalizeTextBoxConfig({ ...getConfig(), nodes: readTextBoxNodes(editor, getConfig()) });
      previous = contentSignature(config);
      onChange(config);
      const range = currentRange();
      const atom = range?.startContainer.parentElement?.closest('[data-text-box-node]');
      if (range?.collapsed && atom && editor.contains(atom)) {
        range.setStartAfter(atom); range.collapse(true); select(range);
      }
    } catch (error) { onError(error); }
  }
  function edit(action) {
    if (disabled) return;
    applyingCommand = true;
    try {
      if (action() !== false) sync();
    } finally {
      applyingCommand = false;
      updateSelection();
    }
  }
  function command(name, value) {
    edit(() => {
      restore();
      document.execCommand(name, false, value);
    });
  }
  function endsBeforeInlineMedia(range) {
    let node = range.endContainer;
    if (node.nodeType === Node.TEXT_NODE && range.endOffset < node.length) return false;
    let next = node.childNodes[range.endOffset];
    while (!next && node !== editor && !['DIV', 'P'].includes(node.nodeName)) {
      next = node.nextSibling;
      node = node.parentNode;
    }
    while (next?.nodeName === 'SPAN' && !next.dataset.textBoxNode) next = next.firstChild;
    return Boolean(next?.dataset?.textBoxNode);
  }
  function insertText(value) {
    if (!value.includes('\n')) { command('insertText', value); return; }
    // insertText emits a separate edit for every line. Keep the paste in one native edit.
    edit(() => {
      const range = restore();
      let source = range.startContainer;
      if (source.nodeType === Node.ELEMENT_NODE) source = source.childNodes[range.startOffset] || source;
      const element = source.nodeType === Node.TEXT_NODE ? source.parentElement : source;
      const atom = element.closest('[data-text-box-node]');
      const config = getConfig();
      const format = atom ? {} : readTextStyle(element, editor, config);
      const fragment = previewElement('div');
      renderTextBox(fragment, { ...config, nodes: [{ type: 'text', text: value, ...format }] });
      if (!atom && range.commonAncestorContainer.nodeType === Node.TEXT_NODE) {
        // Replacing text inside its own run retains its marks. A new span here
        // makes Chromium insert a BR before a following inline media token.
        document.execCommand('insertHTML', false, fragment.firstElementChild.innerHTML);
        return;
      }
      let anchor;
      if (!range.collapsed && endsBeforeInlineMedia(range)) {
        // Keep the starting paragraph nonempty while Chromium replaces multiple
        // runs. Otherwise it inserts a placeholder BR or moves the media to a new block.
        const start = range.startContainer;
        const block = (start.nodeType === Node.TEXT_NODE ? start.parentElement : start).closest('div, p');
        const atStart = start === block && range.startOffset === 0;
        anchor = previewElement('span');
        anchor.contentEditable = 'false';
        block.prepend(anchor);
        if (atStart) { range.setStartAfter(anchor); select(range); }
      }
      try { document.execCommand('insertHTML', false, fragment.innerHTML); }
      finally { anchor?.remove(); }
    });
  }
  function transformSelection(transform) {
    edit(() => {
      const range = expandAtoms(restore());
      if (!hasTextSelection(range)) return false;
      const config = getConfig();
      const nodes = transform(readTextBoxNodes(editor, config, range));
      const fragment = previewElement('div');
      renderTextBox(fragment, { ...config, nodes }, { editable: true });
      selectionState.replace(range, fragment);
    });
  }
  function format(property, value) {
    transformSelection(nodes => nodes.map(node => {
      if (node.type !== 'text' && property !== 'fontSize') return node;
      const formatted = { ...node, [property]: value };
      if (value === null) delete formatted[property];
      return formatted;
    }));
  }
  function clearFormat() {
    transformSelection(nodes => nodes.map(node => node.type === 'text' ? { type: 'text', text: node.text } : node));
  }
  const toolbar = mountRichTextToolbar(editor, {
    getRange() { const range = currentRange(); if (range) selectionState.savedRange = range.cloneRange(); return range || selectionState.savedRange; },
    getConfig, readNodes: range => readTextBoxNodes(editor, getConfig(), range), format, clearFormat,
    isDisabled: () => disabled, isApplying: () => applyingCommand,
  });
  const updateSelection = () => toolbar.update();
  listen(editor, 'input', () => { if (!applyingCommand) sync(); });
  listen(editor, 'beforeinput', event => {
    if (disabled) { event.preventDefault(); return; }
    const range = currentRange();
    if (range && !range.collapsed) select(expandAtoms(range));
  });
  listen(editor, 'paste', event => {
    event.preventDefault();
    const range = currentRange();
    if (range) selectionState.savedRange = range.cloneRange();
    insertText(event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n'));
  });
  listen(editor, 'drop', event => event.preventDefault());
  listen(editor, 'click', event => {
    const atom = event.target.closest('[data-text-box-node]');
    if (disabled || !atom || !window.getSelection().isCollapsed) return;
    const range = document.createRange(); range.selectNode(atom); select(range);
  });
  function setDisabled(locked) {
    disabled = locked;
    editor.contentEditable = String(!locked);
    editor.setAttribute('aria-disabled', String(locked));
  }
  return {
    editor,
    setDisabled,
    rememberSelection() { const range = currentRange(); if (range) selectionState.savedRange = range.cloneRange(); },
    insertText,
    insertNode(node) {
      const content = previewElement('div');
      renderTextBox(content, { ...getConfig(), nodes: [node] }, { editable: true });
      const marker = String(++insertionId);
      content.firstElementChild.dataset.textInsertion = marker;
      command('insertHTML', content.innerHTML);
      const inserted = editor.querySelector(`[data-text-insertion="${marker}"]`);
      if (inserted) {
        delete inserted.dataset.textInsertion;
        const range = document.createRange(); range.setStartAfter(inserted); range.collapse(true); select(range);
      }
    },
    setConfig(config, locked = false, force = false) {
      setDisabled(locked);
      const serialized = contentSignature(config);
      if (force || serialized !== previous) {
        renderTextBox(editor, config, { editable: true });
        previous = serialized;
        selectionState.savedRange = null;
      }
      updateSelection();
    },
    dispose() { lifetime.abort(); toolbar.dispose(); wrapper.remove(); },
  };
}
