'use strict';

import { showConfirmationDialog } from '../shared/confirmation-dialog.js';
import { licenseErrorMessage } from '../license-errors.js';
import { initSettingsAccountAvatar } from './settings-account-avatar.js';
import { listUnsavedChanges, pauseDraftSaves } from '../shared/unsaved-changes.js';

function assertLicenseResult(response) {
  if (response?.ok === false || response?.error) {
    const code = String(response?.error || 'LICENSE_ERROR');
    throw Object.assign(new Error(code), { code });
  }
  return response;
}

export async function initLicenseAccountDevice({ documentRef, licenseBridge, getSettings }) {
  const section = documentRef.getElementById('licenseAccountDevice');
  if (!section || !licenseBridge?.getProfile) return;

  const accountEl = documentRef.getElementById('licenseAccountName');
  const deviceEl = documentRef.getElementById('licenseDeviceName');
  initSettingsAccountAvatar({ documentRef, getSettings });
  const switchButton = documentRef.getElementById('licenseOpenSwitcher');
  const logoutButton = documentRef.getElementById('licenseLogout');
  const actionStatus = documentRef.getElementById('licenseAccountActionStatus');
  let accountName = '';
  let pending = false;
  const helpToggle = documentRef.getElementById('licensePasswordHelpToggle');
  const helpPanel = documentRef.getElementById('licensePasswordHelp');
  if (helpToggle && helpPanel) {
    helpToggle.addEventListener('click', () => {
      const open = helpPanel.classList.toggle('is-open');
      helpPanel.inert = !open;
      helpToggle.setAttribute('aria-expanded', String(open));
    });
  }
  section.hidden = false;

  async function accountAction(switching) {
    if (pending) return;
    pending = true;
    actionStatus.hidden = true;
    const target = accountName ? `「${accountName}」` : '';
    let finishDraftDecision;
    let leaving = false;
    try {
      const drafts = listUnsavedChanges(documentRef);
      const hasDrafts = drafts.length > 0;
      if (hasDrafts) finishDraftDecision = pauseDraftSaves(documentRef);
      const prompt = switching ? {
        title: '切换账号',
        portraitSrc: documentRef.getElementById('licenseAccountAvatarImage')?.src,
        context: accountName ? `当前账号 · ${accountName}` : '',
        description: hasDrafts
          ? '进入账号选择页会丢弃以下修改，返回也无法恢复。'
          : '当前账号的直播组件会继续输出，直到你登录其他账号。',
        confirmLabel: hasDrafts ? '放弃修改并切换' : '选择其他账号',
      } : {
        variant: 'caution',
        title: `退出此电脑上的 LIRA 账号${target}？`,
        description: '本机会停止此账号的直播组件输出，并停用快捷登录。下次选中账号时，有效期内已保存的密码会自动填入。账号资料和设备授权会保留。',
        confirmLabel: hasDrafts ? '放弃修改并退出' : '退出登录',
      };
      const confirmed = await showConfirmationDialog({
        ...prompt,
        deletes: drafts,
        deletesLabel: switching ? `未保存的项目（${drafts.length}）` : '未保存的项目',
        cancelLabel: hasDrafts ? '继续编辑' : '取消',
        initialFocus: 'cancel',
      });
      if (!confirmed) return;
      switchButton.disabled = logoutButton.disabled = true;
      const result = switching ? await licenseBridge.openAccountSwitcher() : await licenseBridge.logout();
      assertLicenseResult(result);
      leaving = true;
    } catch (error) {
      actionStatus.textContent = error?.code === 'RECEIPT_STORAGE_UNAVAILABLE' ? licenseErrorMessage(error.code)
        : switching ? '未能打开账号选择页，请重试。' : '退出登录失败，请重试。';
      actionStatus.hidden = false;
    } finally {
      finishDraftDecision?.(!leaving);
      pending = false;
      switchButton.disabled = logoutButton.disabled = false;
    }
  }
  if (switchButton && logoutButton && actionStatus) {
    switchButton.hidden = typeof licenseBridge.openAccountSwitcher !== 'function';
    logoutButton.hidden = typeof licenseBridge.logout !== 'function';
    switchButton.addEventListener('click', () => accountAction(true));
    logoutButton.addEventListener('click', () => accountAction(false));
  }
  const view = documentRef.defaultView;
  if (view?.sessionStorage?.getItem('lira.returnToAccountSettings')) {
    view.sessionStorage.removeItem('lira.returnToAccountSettings');
    const restoreAccountTab = () => {
      documentRef.querySelector('.main-page-tab[data-main-page="otherAssistantPage"]')?.click();
      documentRef.querySelector('[data-other-feature="otherSettingsFeature"]')?.click();
      documentRef.getElementById('settingsAccountTab')?.click();
      view.requestAnimationFrame(() => {
        if (documentRef.activeElement === documentRef.body) switchButton?.focus({ preventScroll: true });
      });
    };
    // The startup screen hides the toolbox until initialization finishes, sometimes for several frames.
    const root = documentRef.documentElement;
    if (root.classList.contains('admin-starting')) {
      const observer = new view.MutationObserver(() => {
        if (root.classList.contains('admin-starting')) return;
        observer.disconnect();
        restoreAccountTab();
      });
      observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    } else {
      restoreAccountTab();
    }
  }
  let profile;
  try {
    profile = assertLicenseResult(await licenseBridge.getProfile());
  } catch {
    // The local snapshot can still identify the account for an offline logout.
    try {
      const saved = await licenseBridge.getState?.();
      if (saved?.state === 'authorized' && saved.ok !== false) profile = saved;
    } catch {
      profile = null;
    }
  }
  if (profile) {
    accountName = profile?.streamer?.accountName || '';
    accountEl.textContent = accountName || '已授权账户';
    deviceEl.textContent = profile?.device?.name || '当前电脑';
  } else {
    accountEl.textContent = '暂时无法读取';
    deviceEl.textContent = '暂时无法读取';
  }
}

export function initLicenseAgreement({ documentRef, fetchRef }) {
  const dialog = documentRef.getElementById('licenseAgreementDialog');
  const title = documentRef.getElementById('licenseAgreementDialogTitle');
  const content = documentRef.getElementById('licenseAgreementContent');
  const closeButton = documentRef.getElementById('licenseAgreementClose');
  if (!dialog || !title || !content || !closeButton || typeof fetchRef !== 'function') return;

  const documents = [
    { buttonId: 'licenseAgreementOpen', title: 'LIRA 用户协议', file: 'user-agreement.txt' },
    { buttonId: 'licensePrivacyOpen', title: 'LIRA 隐私政策', file: 'privacy-policy.txt' },
  ];
  let activeDocument = null;

  for (const document of documents) {
    const button = documentRef.getElementById(document.buttonId);
    if (!button) continue;
    let text = null;
    let loading = null;
    button.addEventListener('click', async () => {
      activeDocument = document;
      title.textContent = document.title;
      content.scrollTop = 0;
      content.textContent = '正在读取…';
      dialog.showModal();
      try {
        if (text === null) {
          if (!loading) {
            loading = fetchRef(`/pages/admin/toolbox/${document.file}`)
              .then(response => {
                if (!response.ok) throw new Error(`AGREEMENT_HTTP_${response.status}`);
                return response.text();
              })
              .then(value => { text = value; })
              .finally(() => { loading = null; });
          }
          await loading;
        }
        if (activeDocument === document) content.textContent = text;
      } catch {
        if (activeDocument === document) content.textContent = '暂时无法读取文档，请关闭后重试。';
      }
    });
  }
  closeButton.addEventListener('click', () => dialog.close());
}
