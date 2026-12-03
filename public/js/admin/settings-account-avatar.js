'use strict';

import { ACCOUNT_AVATAR_PRESETS, DEFAULT_ACCOUNT_AVATAR, isAccountAvatar } from '../shared/account-avatar.js';
import { api, toast } from '../shared/utils.js';
import { requestApiData } from '../shared/json-request.js';
import { prepareAccountAvatar } from './account-avatar-image.js';
import { trackUnsavedItem } from '../shared/unsaved-changes.js';

function avatarSource(value) {
  return Object.hasOwn(ACCOUNT_AVATAR_PRESETS, value) ? `/img/account-avatars/${value}.webp` : value;
}

function createAvatarOption(documentRef, value, name, selected) {
  const label = documentRef.createElement('label');
  label.className = 'account-avatar-option';
  label.title = name;
  const radio = documentRef.createElement('input');
  radio.type = 'radio';
  radio.name = 'accountAvatarPreset';
  radio.value = value;
  radio.checked = value === selected;
  radio.setAttribute('aria-label', name);
  const image = documentRef.createElement('img');
  image.alt = '';
  image.loading = 'lazy';
  image.src = avatarSource(value);
  label.append(radio, image);
  return label;
}

export function initSettingsAccountAvatar({ documentRef, getSettings }) {
  const get = id => documentRef.getElementById(id);
  const trigger = get('licenseAccountAvatar');
  const view = documentRef.defaultView;
  if (!trigger || !view) return;
  const card = get('licenseAccountAvatarImage');
  const dialog = get('accountAvatarDialog');
  const preview = get('accountAvatarPreview');
  const options = get('accountAvatarOptions');
  const presets = get('accountAvatarPresets');
  const uploads = get('accountAvatarUploads');
  const uploadOptions = get('accountAvatarUploadOptions');
  const uploadsError = get('accountAvatarUploadsError');
  const upload = get('accountAvatarUpload');
  const file = get('accountAvatarFile');
  const save = get('accountAvatarSave');
  const cancel = get('accountAvatarCancel');
  const status = get('accountAvatarStatus');
  let saved = DEFAULT_ACCOUNT_AVATAR;
  let draft = saved;
  let selection = 0;
  let decoding = false;
  let saving = false;
  let uploadsRequest;
  trackUnsavedItem(dialog, '账号头像', () => dialog.open && (decoding || draft !== saved));

  function receive(settings) {
    if (!settings) return;
    const value = settings.accountAvatar;
    if (value !== saved) {
      saved = isAccountAvatar(value) ? value : DEFAULT_ACCOUNT_AVATAR;
      card.src = avatarSource(saved);
      if (dialog.open) updateControls();
    }
    trigger.disabled = false;
  }
  const onSettings = event => receive(event.detail);
  view.addEventListener('app:settings-state', onSettings);
  view.addEventListener('pagehide', () => view.removeEventListener('app:settings-state', onSettings), { once: true });
  receive(getSettings?.());

  function feedback(message = '', error = false) {
    status.textContent = message;
    status.toggleAttribute('data-error', error);
  }

  function showFallback(event) {
    const image = event.currentTarget;
    if (!image.complete || image.naturalWidth || !image.getAttribute('src')?.startsWith('data:image/webp;')) return;
    image.src = avatarSource(DEFAULT_ACCOUNT_AVATAR);
    if (image === preview) feedback('头像图片无法显示，请重新选择图片或预设头像。', true);
  }
  card.addEventListener('error', showFallback);
  preview.addEventListener('error', showFallback);

  function updateControls() {
    save.disabled = saving || decoding || draft === saved;
    presets.disabled = uploads.disabled = upload.disabled = cancel.disabled = saving;
  }

  function select(value) {
    selection++;
    decoding = false;
    draft = value;
    preview.src = avatarSource(draft);
    for (const radio of dialog.querySelectorAll('input[type="radio"]')) radio.checked = radio.value === draft;
    feedback();
    updateControls();
  }

  trigger.addEventListener('click', async () => {
    if (!options.childElementCount) {
      for (const [value, name] of Object.entries(ACCOUNT_AVATAR_PRESETS)) {
        options.append(createAvatarOption(documentRef, value, name));
      }
    }
    uploadsRequest?.abort();
    uploadsRequest = new AbortController();
    const { signal } = uploadsRequest;
    uploads.hidden = uploadsError.hidden = true;
    uploadOptions.replaceChildren();
    select(saved);
    dialog.showModal();
    (options.querySelector(':checked') || upload).focus();
    const openedSelection = selection;
    try {
      const data = await requestApiData('/api/settings/account-avatar-uploads', { signal, errorMessage: '读取已上传头像失败' });
      if (signal.aborted || !dialog.open) return;
      for (const { id, thumbnail } of data.uploads) {
        uploadOptions.append(createAvatarOption(documentRef, thumbnail, `已上传头像 ${id}`, draft));
      }
      uploads.hidden = !uploadOptions.childElementCount;
      if (selection === openedSelection && documentRef.activeElement === upload) uploadOptions.querySelector(':checked')?.focus();
    } catch {
      if (!signal.aborted && dialog.open) uploads.hidden = uploadsError.hidden = false;
    }
  });
  dialog.addEventListener('click', event => {
    if (event.target.type === 'radio') select(event.target.value);
  });
  upload.addEventListener('click', () => file.click());
  file.addEventListener('change', async () => {
    const source = file.files[0];
    file.value = '';
    if (!source || saving) return;
    const job = ++selection;
    decoding = true;
    feedback('正在处理图片…');
    updateControls();
    try {
      const thumbnail = await prepareAccountAvatar(source);
      if (job !== selection || !dialog.open) return;
      select(thumbnail);
      feedback(thumbnail === saved ? '这张图片已是当前头像。' : '保存后可从「已上传头像」选回这张图。');
    } catch (error) {
      if (job !== selection || !dialog.open) return;
      decoding = false;
      feedback(error.message || '图片处理失败，请重新选择。', true);
      updateControls();
    }
  });
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    uploadsRequest?.abort();
    selection++;
    draft = saved;
    preview.removeAttribute('src');
  });
  save.addEventListener('click', async () => {
    if (save.disabled) return;
    saving = true;
    updateControls();
    feedback('正在保存…');
    try {
      await api('/api/settings?return=minimal', { accountAvatar: draft }, { notifyError: false });
      receive({ accountAvatar: draft });
      dialog.close();
      toast('账号头像已保存', { type: 'success' });
    } catch {
      feedback('头像未保存，已保留预览。请重试。', true);
    } finally {
      saving = false;
      updateControls();
    }
  });
}
