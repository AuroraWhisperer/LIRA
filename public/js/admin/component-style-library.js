import { previewElement } from './component-preview-elements.js';
import { refreshOnPanelReturn } from './panel-visibility.js';
import { requestComponentStyles, loadComponentStyleCss } from './component-style-api.js';
import { editComponentMediaFile } from './component-style-editor.js';
import { formatByteLimit, formatBytes } from '../shared/display-format.js';
import { MEDIA_STYLE_TITLES } from '../shared/component-media-style.js';
import { componentStyleMedia } from '../shared/component-resource-style.js';
import { openComponentSourceImport } from './component-source-import.js';
import { SCENE_EXTRA_COMPONENTS } from '../shared/scene-extra-components.js';

const styleTitle = type => MEDIA_STYLE_TITLES[type] || SCENE_EXTRA_COMPONENTS[type]?.title
  || ({ overtime: '加班机', browser: '浏览器源', 'text-box': '文本框' })[type] || '组件';
const isComponentSuite = pack => pack.isSuite;
const MAX_PACKAGE_BYTES = 1024 ** 3;

export function canImportComponentStyle(type) {
  return !['gift-feed', 'gift-wishes', 'heart-box-collection', 'gift-sprint', 'blindbox'].includes(type);
}

export function styleFitsCategory(style, type) {
  return (style.category || style.type) === type || (type === 'browser' && style.type === 'browser');
}

export function observeComponentStyleChanges(libraries, clearPendingList) {
  let timer;
  function changed() {
    clearPendingList?.();
    for (const { library } of libraries) library.invalidate();
    // Coalesce local and WS changes. A panel-return read can satisfy this change before the timer fires.
    clearTimeout(timer);
    timer = setTimeout(() => {
      for (const { library, visible } of libraries) if (library.invalidated && visible()) void library.refresh();
    }, 50);
  }
  window.addEventListener('component-styles:changed', changed);
  return () => {
    clearTimeout(timer);
    window.removeEventListener('component-styles:changed', changed);
  };
}

export function mountComponentStyleLibrary(host, { type, request = requestComponentStyles, onUse, onImported, actionLabel = '添加到画布', inline = false, suitesOnly = false, renderList, onImportTarget, onImportNotice, initialFile, updatePack, refreshAfterRemoval = true } = {}) {
  loadComponentStyleCss();
  const root = previewElement('section', 'component-style-library');
  root.classList.toggle('component-style-library-inline', inline);
  const header = previewElement('header');
  if (!suitesOnly) header.append(previewElement('h3', '', type ? '样式' : '样式与套装'));
  header.hidden = inline;
  const importButton = previewElement('button', 'secondary', '导入套装'); importButton.type = 'button';
  if (!type) header.append(importButton);
  const list = previewElement('div', 'component-style-list');
  const status = previewElement('p', 'hint'); status.setAttribute('role', 'status');
  status.hidden = inline;
  root.append(header, list, status); host.append(root);
  const requests = new AbortController();
  let editor; let closed = false; let revision = 0; let updateTarget = updatePack || null; let importing = false; let interacted = false;
  const add = type && canImportComponentStyle(type) ? previewElement('button', 'component-style-add', '＋ 添加样式') : null;
  if (add) { add.type = 'button'; add.addEventListener('click', () => openImport()); }
  function redirectImport(target, file, pack) {
    if (onImportTarget) onImportTarget(target, file, pack);
    else editor = openComponentStyleLibrary({ type: target === 'suite' ? undefined : target,
      suitesOnly: target === 'suite', request, onUse, onImported, actionLabel, initialFile: file, updatePack: pack });
  }
  function report(error) { interacted = true; status.hidden = false; status.textContent = error.message || error; }
  async function finishImport(result, useInCanvas = Boolean(onImported), notice) {
    await refresh();
    if (closed) return;
    if (useInCanvas && !result.alreadyInstalled) {
      const [style] = result.styles;
      try { await onImported(style); }
      catch (error) {
        report(`「${style.name}」已存入样式库，但未能在画布中使用。${error.message || error}`);
        return;
      }
    }
    if (notice && !closed) {
      if (onImportNotice) onImportNotice(notice, result);
      else report(notice);
    }
  }
  function openImport() {
    editor = openComponentSourceImport({ type, request,
      onMedia: file => { editor = editComponentMediaFile(file, type, { request, onSaved: finishImport, onError: report }); },
      onArchive: file => { updateTarget = null; void inspectArchive(file); },
      onSaved: finishImport, onUse });
  }
  const zip = previewElement('input'); zip.type = 'file'; zip.accept = '.zip'; zip.hidden = true; root.append(zip);
  importButton.addEventListener('click', () => { updateTarget = null; zip.click(); });
  zip.addEventListener('change', () => {
    const file = zip.files[0]; zip.value = ''; if (!file) return;
    void inspectArchive(file);
  });
  async function inspectArchive(file) {
    if (importing || closed) return;
    interacted = importing = true; if (add) add.disabled = true;
    const target = updateTarget; updateTarget = null;
    importButton.disabled = true; status.hidden = false; status.textContent = '正在读取素材包…';
    let pack;
    try {
      if (file.size > MAX_PACKAGE_BYTES) throw new Error(`样式压缩包不能超过 ${formatByteLimit(MAX_PACKAGE_BYTES)}，请选择较小的文件。`);
      pack = await request('inspect', { file, target: type || 'suite', signal: requests.signal });
      if (closed) { await request('cancel', { id: pack.id }); return; }
      if (target && pack.packageId !== target.packageId) {
        await request('cancel', { id: pack.id });
        throw new Error(`请选择「${target.name}」的更新包；其他素材包请从对应分类导入。`);
      }
      const suite = isComponentSuite(pack);
      status.textContent = '';
      status.hidden = true;
      const dialog = previewElement('dialog', 'component-style-dialog'); dialog.setAttribute('aria-label', suite ? '确认导入套装' : '确认添加样式');
      dialog.append(previewElement('h2', '', pack.name), previewElement('p', '', `版本 ${pack.version} · ${pack.styles.length} 个样式 · 解压后 ${formatBytes(pack.bytes)}`));
      const members = previewElement('ul', 'component-style-pack-list');
      for (const style of pack.styles) members.append(previewElement('li', '', `${styleTitle(style.type)}：${style.name}`));
      const replacing = pack.replaces?.length > 0;
      const useInCanvas = Boolean(onImported && type && !target && !suite && pack.styles.length === 1);
      if (replacing) dialog.append(previewElement('p', 'component-style-replacement',
        `将替换已安装版本 ${pack.replaces.map(item => item.version).join('、')} → ${pack.version}，样式库只保留本次导入的版本。`));
      const hint = previewElement('p', 'hint');
      if (useInCanvas) hint.textContent = '新导入的样式会用于当前画布草稿。点击「保存并应用」后，直播画面才会更新。';
      else if (suite) hint.textContent = replacing ? '已有场景保留原效果。请在画布选用新版组件，再保存并应用。'
        : '整套导入后可分别选用组件。选用并保存应用后才会改变直播。';
      else hint.textContent = `添加到${styleTitle(type)}的更多样式中。选用并保存应用后才会改变直播。`;
      const install = previewElement('button', 'primary', replacing ? suite ? '替换套装' : '替换样式包' : suite ? '导入套装' : '添加样式'); const cancel = previewElement('button', 'secondary', '取消');
      const message = previewElement('p', 'hint'); message.setAttribute('role', 'status');
      let installed = false; let installing = false;
      install.type = cancel.type = 'button'; cancel.addEventListener('click', () => dialog.close());
      dialog.addEventListener('cancel', event => { if (installing) event.preventDefault(); });
      install.addEventListener('click', async () => {
        install.disabled = cancel.disabled = installing = true;
        try {
          const result = await request('install', { id: pack.id, target: type || 'suite', signal: requests.signal });
          installed = true; dialog.close();
          const notice = result.alreadyInstalled ? '这个版本已经导入。' : result.replaced
            ? `已更新「${pack.name}」至 ${pack.version}，旧版已从样式库移除。已有场景保留原效果。`
            : useInCanvas ? '' : `已导入「${pack.name}」，可在对应组件中选择。`;
          await finishImport(result, useInCanvas, notice);
        } catch (error) { message.textContent = error.message; }
        finally { install.disabled = cancel.disabled = installing = false; }
      });
      dialog.addEventListener('close', () => {
        dialog.remove();
        if (!installed) void request('cancel', { id: pack.id }).catch(report);
      }, { once: true });
      dialog.append(members, hint, install, cancel, message); document.body.append(dialog); dialog.showModal();
      editor = { dispose: () => { if (!installing) dialog.close(); } };
    } catch (error) {
      if (!closed) {
        report(error);
        if (error.code === 'STYLE_IMPORT_TARGET_MISMATCH' && error.importTarget) {
          const go = previewElement('button', 'secondary', `前往「${error.importTargetName}」导入`); go.type = 'button';
          go.addEventListener('click', () => { go.disabled = true; redirectImport(error.importTarget, file); });
          status.append(document.createTextNode(' '), go);
        }
      }
    }
    finally { importing = false; importButton.disabled = false; if (add) add.disabled = false; }
  }
  function confirmRemovePack(pack) {
    confirmRemoval({ label: '删除套装', buttonLabel: '删除整套', name: pack.name,
      description: `版本 ${pack.version} · ${pack.styles.length} 个组件样式，将一起从样式库移除。`,
      hint: '已有场景继续使用原来的素材，不会立即清理磁盘文件。重新导入原安装包可恢复整套。',
      action: 'remove-pack', id: pack.id, success: `已删除「${pack.name}」套装，已有场景保留原效果。` });
  }
  function confirmRemoveStyle(style) {
    confirmRemoval({ label: '删除样式', buttonLabel: '删除样式', name: style.name,
      description: '将从样式库移除；已有场景保留原效果。需要恢复时，可重新导入原素材文件。',
      action: 'remove', id: style.id, success: '已从样式库移除，现有场景仍可使用。' });
  }
  function confirmRemoval({ label, buttonLabel, name, description, hint, action, id, success }) {
    const dialog = previewElement('dialog', 'component-style-dialog'); dialog.setAttribute('aria-label', label);
    const confirm = previewElement('button', 'danger', buttonLabel); const cancel = previewElement('button', 'secondary', '取消');
    confirm.type = cancel.type = 'button'; cancel.autofocus = true;
    const message = previewElement('p', 'hint'); message.setAttribute('role', 'status');
    let removing = false;
    cancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('cancel', event => { if (removing) event.preventDefault(); });
    confirm.addEventListener('click', async () => {
      confirm.disabled = cancel.disabled = removing = true;
      try {
        await request(action, { id, signal: requests.signal });
        dialog.close();
        if (refreshAfterRemoval) await refresh();
        report(success);
      } catch (error) { message.textContent = error.message; }
      finally { confirm.disabled = cancel.disabled = removing = false; }
    });
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.append(previewElement('h2', '', `删除「${name}」？`), previewElement('p', '', description));
    if (hint) dialog.append(previewElement('p', 'hint', hint));
    dialog.append(confirm, cancel, message);
    document.body.append(dialog); dialog.showModal();
    editor = { dispose: () => { if (!removing) dialog.close(); } };
  }
  let renderedPacks;
  let invalidated = false;
  function invalidate() {
    invalidated = true;
    revision++;
  }
  async function refresh() {
    const current = ++revision;
    invalidated = false;
    try {
      const packs = await request('list', { signal: requests.signal });
      if (closed || current !== revision) return;
      const signature = JSON.stringify(packs);
      if (signature === renderedPacks) return;
      list.replaceChildren();
      const cards = [];
      for (const pack of packs) {
        const suite = isComponentSuite(pack);
        if (suitesOnly && !suite) continue;
        let cardHost = list;
        if (!type && suite) {
          const group = previewElement('section', 'component-style-suite'); group.setAttribute('aria-label', `${pack.name} ${pack.version}`);
          const heading = previewElement('header', 'component-style-suite-header');
          const title = previewElement('div', 'component-style-suite-title');
          title.append(previewElement('h4', '', pack.name), previewElement('p', 'hint', `版本 ${pack.version} · ${pack.styles.length} 个组件样式`));
          const actions = previewElement('div', 'component-style-suite-actions');
          if (pack.packageId && !pack.packageId.startsWith('backup.')) {
            const update = previewElement('button', 'secondary', '更新套装'); update.type = 'button';
            update.addEventListener('click', () => { updateTarget = pack; zip.click(); });
            actions.append(update);
          }
          const remove = previewElement('button', 'danger', '删除套装'); remove.type = 'button';
          remove.addEventListener('click', () => confirmRemovePack(pack));
          actions.append(remove); heading.append(title, actions);
          cardHost = previewElement('div', 'component-style-list');
          group.append(heading, cardHost); list.append(group);
          if (!pack.styles.length) cardHost.append(previewElement('p', 'hint', '这套的组件样式已移除，重新导入原安装包即可恢复。'));
        } else if (!type && pack.styles.length) {
          list.append(previewElement('h4', 'component-style-pack-heading', '单独添加的样式'));
        }
        for (const style of pack.styles) {
        if (type && !styleFitsCategory(style, type)) continue;
        const card = previewElement('div', 'component-style-card'); card.dataset.customStyleId = style.id;
        const select = previewElement('button', 'component-style-select'); select.type = 'button';
        select.setAttribute('aria-label', `${actionLabel}：${style.name}`);
        const presentation = componentStyleMedia(style.config);
        const webStyle = ['html', 'css'].includes(presentation.kind);
        const media = previewElement(webStyle ? 'span' : presentation.kind === 'video' ? 'video' : 'img', webStyle ? 'component-source-thumbnail' : '',
          webStyle ? presentation.kind.toUpperCase() : '');
        if (!webStyle) media.src = presentation.src;
        if (media.tagName === 'VIDEO') { media.muted = true; media.preload = 'metadata'; } else if (!webStyle) { media.alt = ''; media.loading = 'lazy'; }
        const prefix = `${pack.name} · `;
        const caption = !inline && suite && style.name.startsWith(prefix) ? style.name.slice(prefix.length) : style.name;
        select.append(media, previewElement('span', '', caption));
        select.title = `${pack.packageId ? `${pack.name} ${pack.version} · ` : ''}${styleTitle(style.type)}`;
        select.addEventListener('click', async () => {
          select.disabled = true;
          try { await onUse?.(style); } catch (error) { report(error); }
          finally { select.disabled = false; }
        });
        card.append(select); cardHost.append(card); cards.push({ style, card });
        if (suite) continue;
        const remove = previewElement('button', 'component-style-delete', '×'); remove.type = 'button';
        remove.setAttribute('aria-label', `删除样式：${style.name}`); remove.title = `从样式库删除「${style.name}」，保留场景中已使用的组件`;
        remove.addEventListener('click', () => confirmRemoveStyle(style));
        card.append(remove);
        }
      }
      if (add) list.append(add);
      renderList?.({ list, cards, add, loaded: true });
      if (suitesOnly && !list.childElementCount) {
        const empty = previewElement('div', 'component-style-empty');
        empty.append(previewElement('h4', '', '还没有套装'), previewElement('p', 'hint', '点击「导入套装」，选择作者提供的 ZIP 安装包。'));
        list.append(empty);
      }
      if (!interacted) {
        status.textContent = type ? add ? '点击「＋ 添加样式」，选择文件或粘贴作者提供的内容。' : ''
          : '套装整体导入、更新和删除；点击组件卡片可单独选用。单个样式请从对应组件「＋ 添加样式」添加。';
        status.hidden = inline;
      }
      renderedPacks = signature;
    } catch (error) {
      if (!closed && current === revision) { invalidated = true; renderedPacks = undefined; report(error); }
    }
  }
  renderList?.({ list, cards: [], add });
  const stopRefresh = refreshOnPanelReturn(host, refresh);
  if (initialFile) void inspectArchive(initialFile);
  return { refresh, invalidate, get invalidated() { return invalidated; }, importArchive: inspectArchive,
    dispose() { closed = true; stopRefresh(); requests.abort(); editor?.dispose(); add?.remove(); root.remove(); } };
}

export function openComponentStyleLibrary(options) {
  loadComponentStyleCss();
  const dialog = previewElement('dialog', 'component-style-dialog'); dialog.setAttribute('aria-label', options.type ? `${styleTitle(options.type)}样式` : '样式与套装');
  const close = previewElement('button', 'secondary', '关闭'); close.type = 'button'; close.addEventListener('click', () => dialog.close());
  dialog.append(close); document.body.append(dialog);
  const useAndClose = callback => async style => { await callback?.(style); dialog.close(); };
  const library = mountComponentStyleLibrary(dialog, { ...options,
    onUse: useAndClose(options.onUse),
    onImported: options.onImported && useAndClose(options.onImported) });
  dialog.addEventListener('close', () => { library.dispose(); dialog.remove(); }, { once: true }); dialog.showModal();
  return { dispose: () => dialog.close() };
}
