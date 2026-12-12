import {
  PARAMETER_FIELDS,
  LIBRARIES,
  SWITCHES,
  AUDIENCE_LISTS,
  SUGGESTED,
  parameterValues,
  validMessages,
  confirmedSettings,
  libraryMessages,
  libraryPatch,
} from './danmaku-welcome-model.js';
import { createWelcomeLibrary } from './danmaku-welcome-library.js';
import { createWelcomeCustom } from './danmaku-welcome-custom.js';
import { createWelcomeAudience } from './danmaku-welcome-audience.js';
import { createAutosave, validAutosaveFields } from './settings-autosave.js';
import { observeLicenseState } from './authorized-account.js';
import { trackUnsavedChanges } from '../shared/unsaved-changes.js';

const LIBRARY_VALIDATION_HINT = '请保留 1～30 条文案，每条不超过 80 字';

function messagesToSave(library) {
  const messages = library.items.map((text) => text.trim());
  return validMessages(messages) ? messages : null;
}

export function initDanmakuWelcome({
  documentRef = globalThis.document,
  windowRef = globalThis.window,
  bridge = windowRef?.liraLicense,
  toast = () => {},
} = {}) {
  const element = (suffix) => documentRef.getElementById(`danmakuWelcome${suffix}`);
  const toggle = element('Toggle'),
    list = element('List'),
    input = element('Input');
  const status = element('Status'),
    refresh = element('RefreshBtn');
  if (![toggle, list, input, status, refresh].every(Boolean)) return;
  const libraries = Object.fromEntries(
    Object.keys(LIBRARIES).map((key) => [key, { items: [], dirty: false, revision: 0, addition: '' }]),
  );
  const parameters = { values: {}, dirty: false, revision: 0 };
  const custom = { items: [], dirty: false, revision: 0 };
  const audience = Object.fromEntries(
    Object.keys(AUDIENCE_LISTS).map((key) => [key, { items: [], dirty: false, revision: 0 }]),
  );
  let owner = '',
    generation = 0,
    settings = null,
    loading = false,
    saving = false,
    disposed = false;
  let view = 'parameters',
    notice = '',
    errors = {};
  const editor = createWelcomeLibrary({ documentRef, element, libraries, changed: libraryChanged });
  const customEditor = createWelcomeCustom({ documentRef, element, state: custom, changed: customChanged });
  const audienceEditor = createWelcomeAudience({
    documentRef, element, states: audience, changed: audienceChanged,
    save: (key, uids) => void write({ [key]: uids }, [key]),
  });
  const failedDomains = new Set();
  const autosave = createAutosave({ root: element('Panel'), windowRef,
    canSave: () => Boolean(owner && settings && !loading && !saving && !disposed), save: saveDrafts });
  const isV2 = () => settings?.schemaVersion === 2;
  const supportsReturning = () => isV2() && typeof settings.returningEnabled === 'boolean';
  const supportsTimeWelcome = () => isV2() && typeof settings.timeWelcomeEnabled === 'boolean';
  const supportsAudience = () => isV2() && Object.keys(AUDIENCE_LISTS).every((key) => Array.isArray(settings[key]));
  const supportsOwnMedal = () => isV2() && typeof settings.welcomeOwnMedalOnly === 'boolean';
  const supportsLiveGreeting = () => isV2() && typeof settings.liveGreetingEnabled === 'boolean';
  const hasAudienceDrafts = () => Object.values(audience).some((domain) => domain.dirty);
  trackUnsavedChanges(element('Panel'), () => {
    const labels = [];
    for (const [key, { label }] of Object.entries(PARAMETER_FIELDS)) {
      if (parameters.dirty && parameters.values[key] !== String(settings?.[key] ?? '')) labels.push(`进场欢迎 · ${label}`);
    }
    const changed = (domain, saved) => domain.dirty && JSON.stringify(domain.items) !== JSON.stringify(saved ?? []);
    for (const [key, domain] of Object.entries(libraries)) {
      if (domain.addition || changed(domain, libraryMessages(settings, key))) labels.push(LIBRARIES[key]);
    }
    if (changed(custom, settings?.userWelcomeMessages)) labels.push('用户专属欢迎词');
    for (const [key, domain] of Object.entries(audience)) {
      if (changed(domain, settings?.[key])) labels.push(`进场欢迎 · ${AUDIENCE_LISTS[key].label}`);
    }
    return labels;
  });
  const hasDrafts = () =>
    parameters.dirty || custom.dirty || hasAudienceDrafts() || Object.values(libraries).some((domain) => domain.dirty || domain.addition);
  const parameterInputs = () => {
    for (const key of Object.keys(PARAMETER_FIELDS)) element(key).value = parameters.values[key] ?? '';
  };
  function showOverviewStatus(message, busy) {
    const overview = element('OverviewStatus');
    overview.ariaBusy = String(busy);
    overview.textContent = message;
    const greeting = element('LiveGreetingCapability');
    greeting.ariaBusy = String(!settings && busy);
    greeting.hidden = settings ? supportsLiveGreeting() : !message;
    greeting.textContent = settings
      ? greeting.hidden ? '' : '服务器暂不支持此开关，请更新服务器；当前仍按服务器原有规则发送。'
      : message;
  }
  function displayNotice(text, busy = loading || saving) {
    notice = text;
    status.textContent = text;
    showOverviewStatus(text, busy);
    element('ServerStatus').hidden = !/未确认|正在/.test(text);
  }
  function showView(next) {
    view = next;
    element('Parameters').hidden = view !== 'parameters';
    element('Libraries').hidden = view !== 'libraries';
    element('Custom').hidden = view !== 'custom';
    element('Audience').hidden = view !== 'audience';
    for (const button of documentRef.querySelectorAll('[data-welcome-view]'))
      button.setAttribute('aria-pressed', String(button.dataset.welcomeView === view));
  }
  function showErrors(next, focus = false) {
    errors = next;
    for (const key of Object.keys(PARAMETER_FIELDS)) {
      const field = element(key),
        message = element(`${key}Error`);
      field.setAttribute('aria-invalid', String(Boolean(errors[key])));
      message.hidden = !errors[key];
      message.textContent = errors[key] || '';
    }
    if (focus && Object.keys(errors).length) {
      showView('parameters');
      element('Panel').dispatchEvent(new windowRef.CustomEvent('welcome:show-editor', { bubbles: true }));
      element(Object.keys(errors)[0]).focus();
    }
  }
  function controls() {
    const loaded = Boolean(settings),
      busy = loading || saving;
    customEditor.controls({ supported: isV2() && Array.isArray(settings.userWelcomeMessages), loaded, busy: loading });
    audienceEditor.controls({ supported: supportsAudience(), loaded, busy: loading });
    for (const [key, suffix] of Object.entries(SWITCHES)) {
      const field = element(suffix);
      field.checked = Boolean(settings?.[key]);
      const unavailable =
        !loaded ||
        (key !== 'enabled' && !isV2()) ||
        (key === 'returningEnabled' && !supportsReturning()) ||
        (key === 'timeWelcomeEnabled' && !supportsTimeWelcome()) ||
        (key === 'welcomeOwnMedalOnly' && !supportsOwnMedal()) ||
        (key === 'liveGreetingEnabled' && !supportsLiveGreeting()) ||
        (['greetingEnabled', 'attentionEnabled', 'returningEnabled'].includes(key) && !settings?.enabled);
      field.disabled = unavailable || busy;
      field.setAttribute('data-switch-pending', String(!unavailable && busy));
      field.title = !['rareNamePinyinEnabled', 'timeWelcomeEnabled', 'welcomeOwnMedalOnly', 'liveGreetingEnabled'].includes(key) && parameters.dirty && !settings?.[key] ? '开启并保存参数' : '';
    }
    const libraryAvailable = loaded && (editor.current() !== 'returningMessages' || supportsReturning());
    input.disabled = !libraryAvailable;
    const library = libraries[editor.current()];
    element('AddBtn').disabled = !libraryAvailable || library.items.length >= 30;
    element('SaveBtn').disabled = !libraryAvailable || !library.dirty || busy;
    element('SaveBtn').textContent = `保存${LIBRARIES[editor.current()]}`;
    element('LibraryKind').disabled = !isV2();
    element('ReturningLibraryOption').disabled = !supportsReturning();
    element('ReturningLibraryBtn').disabled = !supportsReturning();
    element('ReturningCapability').hidden = !loaded || supportsReturning();
    element('TimeCapability').hidden = !loaded || supportsTimeWelcome();
    element('OwnMedalCapability').hidden = !loaded || supportsOwnMedal();
    element('TimePeriod').disabled = !supportsTimeWelcome();
    element('Count').textContent = loaded ? `${library.items.length} / 30 条 · 每条最多 80 字` : '未读取';
    element('LibraryStatus').textContent = library.addition
      ? '输入尚未添加，不会随词库保存'
      : library.dirty
        ? '完整文案将在停止输入后自动保存'
        : loaded
          ? '当前词库已确认'
          : '词库尚未确认';
    const dirtyNames = Object.entries(libraries)
      .filter(([, domain]) => domain.dirty)
      .map(([key]) => LIBRARIES[key]);
    const draftStatus = element('LibraryDrafts');
    if (library.dirty && !messagesToSave(library)) {
      draftStatus.textContent = LIBRARY_VALIDATION_HINT;
    } else {
      draftStatus.textContent = dirtyNames.length ? `待自动保存：${dirtyNames.join('、')}` : '';
    }
    refresh.disabled = !owner || busy;
    refresh.textContent = loading ? '刷新中…' : hasDrafts() ? '保留草稿并刷新' : '刷新';
    refresh.setAttribute('aria-busy', String(loading));
    element('RefreshHint').hidden = !hasDrafts();
    element('Capability').hidden = !loaded || isV2();
    for (const key of Object.keys(PARAMETER_FIELDS)) element(key).disabled = !isV2();
    element('SuggestBtn').disabled = !isV2();
    element('DiscardBtn').disabled = !isV2() || !parameters.dirty;
    element('ParameterSaveBtn').disabled = !isV2() || !parameters.dirty || busy;
    element('ParameterStatus').textContent = !isV2()
      ? '参数尚未确认'
      : parameters.dirty
        ? '参数将在填写完整后自动保存'
        : '参数已确认';
    element('EnableHint').textContent = parameters.dirty
      ? '参数填写完整后自动保存；启用开关时也会提交当前有效参数。'
      : dirtyNames.length
        ? '完整词库自动保存，未完成前使用已确认词库。'
        : custom.dirty
          ? '用户欢迎词填写完整后自动保存。'
          : hasAudienceDrafts()
            ? '欢迎名单填写完整后自动保存。'
            : '';
    let overviewNotice = '';
    if (!loaded || /未确认|正在/.test(notice)) overviewNotice = notice;
    else if (parameters.dirty) overviewNotice = '参数等待自动保存';
    else if (dirtyNames.length || custom.dirty) overviewNotice = '欢迎词等待自动保存';
    else if (hasAudienceDrafts()) overviewNotice = '欢迎名单等待自动保存';
    else if (!isV2()) overviewNotice = '服务器暂不支持新增设置';
    showOverviewStatus(overviewNotice, busy);
    const parsed = parameterValues(parameters.values, settings || {});
    const p = parsed.values;
    element('DependencyHint').textContent = !isV2()
      ? ''
      : !settings.greetingEnabled && p.greetingDelaySeconds <= p.welcomeDelaySeconds
        ? '重新开启问候前，需要把问候时间调到首次欢迎之后。'
        : p.greetingMinHonorLevel < p.welcomeMinHonorLevel
          ? settings.welcomeWhitelist?.length
            ? '二次问候仍需首次欢迎发送成功，白名单不豁免问候的荣耀门槛。'
            : `问候仍需首次欢迎发送成功，实际至少 ${p.welcomeMinHonorLevel} 级；高荣耀文案也需满足阶段条件。`
          : settings.attentionEnabled && p.attentionMinHonorLevel < p.welcomeMinHonorLevel
            ? '高荣耀文案仍需满足对应阶段条件。'
            : '';
    const summary = element('Summary');
    summary.textContent = isV2()
      ? `${settings.welcomeDelaySeconds} 秒后欢迎 · ${settings.welcomeMinHonorLevel ? `荣耀 ${settings.welcomeMinHonorLevel} 级起` : '不限荣耀等级'}${settings.welcomeOwnMedalOnly ? ' · 仅本房间粉丝牌（白名单除外）' : ''}`
      : '观众进场后发送欢迎词';
    summary.title = summary.textContent;
    for (const [key, suffix] of [['parameters', 'Parameter'], [editor.current(), ''],
      ['userWelcomeMessages', 'Custom'], ...Object.entries(AUDIENCE_LISTS).map(([key, value]) => [key, value.suffix])]) {
      const button = element(`${suffix}SaveBtn`);
      const failed = failedDomains.has(key);
      button.textContent = '重试保存';
      if (suffix === 'Parameter') {
        button.hidden = !failed;
        element('DiscardBtn').hidden = !failed;
        element('ParameterStatus').hidden = !failed;
      } else button.parentElement.hidden = loaded && !failed;
    }
  }
  function libraryChanged(key) {
    if (key) {
      libraries[key].dirty = true;
      libraries[key].revision += 1;
      displayNotice('有尚未保存的词库更改');
      failedDomains.delete(key);
      autosave.schedule();
    }
    controls();
  }
  function customChanged() {
    custom.dirty = true;
    custom.revision += 1;
    displayNotice('有尚未保存的用户欢迎词');
    failedDomains.delete('userWelcomeMessages');
    autosave.schedule();
    controls();
  }
  function audienceChanged(key) {
    audience[key].dirty = true;
    audience[key].revision += 1;
    displayNotice(`有尚未保存的欢迎${AUDIENCE_LISTS[key].label}`);
    failedDomains.delete(key);
    autosave.schedule();
    controls();
  }
  function parametersChanged() {
    parameters.revision += 1;
    parameters.dirty = true;
    showErrors(parameterValues(parameters.values, settings || {}).errors);
    failedDomains.delete('parameters');
    autosave.schedule();
    controls();
  }
  async function saveDrafts() {
    const requested = generation;
    if (parameters.dirty && isV2() && !failedDomains.has('parameters')) {
      const parsed = parameterValues(parameters.values, settings);
      if (!Object.keys(parsed.errors).length) await write(parsed.values, ['parameters'], true);
    }
    for (const [key, domain] of Object.entries(libraries)) {
      if (requested !== generation || disposed) return;
      if (!domain.dirty || failedDomains.has(key)) continue;
      if (key === 'returningMessages' && !supportsReturning()) continue;
      const messages = messagesToSave(domain);
      if (messages) await write(libraryPatch(key, messages), [key], true);
    }
    if (requested !== generation || disposed) return;
    if (custom.dirty && Array.isArray(settings?.userWelcomeMessages) && !failedDomains.has('userWelcomeMessages')
      && validAutosaveFields(element('Custom'))) {
      const rules = custom.items.map(({ uid, message }) => ({ uid: uid.trim(), message: message.trim() }));
      if (rules.every(rule => rule.uid && rule.message)) await write({ userWelcomeMessages: rules }, ['userWelcomeMessages'], true);
    }
    for (const [key, domain] of Object.entries(audience)) {
      if (requested !== generation || disposed) return;
      if (domain.dirty && supportsAudience() && !failedDomains.has(key)
        && validAutosaveFields(element(`${AUDIENCE_LISTS[key].suffix}List`))) {
        const uids = domain.items.map(uid => uid.trim());
        if (uids.every(Boolean)) await write({ [key]: uids }, [key], true);
      }
    }
  }
  function accept(result, submitted = {}, automatic = false) {
    const next = confirmedSettings(result);
    const timeModeChanged = Boolean(next.timeWelcomeEnabled) !== Boolean(settings?.timeWelcomeEnabled);
    settings = next;
    if (!parameters.dirty || submitted.parameters === parameters.revision) {
      parameters.values = Object.fromEntries(
        Object.keys(PARAMETER_FIELDS).map((key) => [key, String(next[key] ?? '')]),
      );
      parameters.dirty = false;
      parameterInputs();
      showErrors({});
    }
    let render = false;
    for (const key of Object.keys(LIBRARIES)) {
      const domain = libraries[key];
      if (!domain.dirty || submitted[key] === domain.revision) {
        domain.items = [...(libraryMessages(next, key) || [])];
        domain.dirty = false;
        if (editor.current() === key && !(automatic && Object.hasOwn(submitted, key))) render = true;
      }
    }
    if (!custom.dirty || submitted.userWelcomeMessages === custom.revision) {
      custom.items = (next.userWelcomeMessages || []).map((item) => ({ ...item }));
      custom.dirty = false;
      customEditor.setError('');
      if (!(automatic && Object.hasOwn(submitted, 'userWelcomeMessages'))) customEditor.render();
    }
    for (const [key, domain] of Object.entries(audience)) {
      if (!domain.dirty || submitted[key] === domain.revision) {
        domain.items = [...(next[key] || [])];
        domain.dirty = false;
        audienceEditor.setError(key, '');
        if (!(automatic && Object.hasOwn(submitted, key))) audienceEditor.render(key);
      }
    }
    if (!isV2()) {
      editor.setTimeMode(false);
      editor.select('messages');
      showView('libraries');
    } else if (render || timeModeChanged) editor.setTimeMode(Boolean(next.timeWelcomeEnabled));
  }
  async function reload() {
    if (!owner || loading || saving || disposed) return;
    const requested = generation;
    loading = true;
    if (!settings) displayNotice('正在读取服务器设置…');
    controls();
    try {
      const result = bridge.getWelcomeSettingsV2
        ? await bridge.getWelcomeSettingsV2()
        : await bridge.getWelcomeSettings();
      if (requested !== generation || disposed) return;
      accept(bridge.getWelcomeSettingsV2 ? result : { ...result, schemaVersion: 1 });
      displayNotice(hasDrafts() ? '已读取，仍有未保存的更改' : '已读取服务器设置');
    } catch {
      if (requested === generation && !disposed) displayNotice('尚未确认服务器设置，请检查连接后刷新核对。');
    } finally {
      if (requested === generation && !disposed) {
        loading = false;
        controls();
        autosave.resume();
      }
    }
  }
  async function write(patch, domains = [], automatic = false) {
    if (!settings || loading || saving || disposed) {
      controls();
      return;
    }
    const requested = generation;
    const switchKey = Object.keys(SWITCHES).find((key) => key in patch);
    const switchTitle = switchKey ? element(SWITCHES[switchKey].replace('Toggle', 'Title')).textContent : '';
    const submitted = Object.fromEntries(
      domains.map((key) => [
        key,
        key === 'parameters' ? parameters.revision : key === 'userWelcomeMessages' ? custom.revision :
          (audience[key] || libraries[key]).revision,
      ]),
    );
    saving = true;
    if (!switchKey && !automatic) displayNotice('正在保存到服务器…');
    controls();
    try {
      const response = isV2() ? await bridge.updateWelcomeSettingsV2(patch) : await bridge.updateWelcomeSettings(patch);
      if (requested !== generation || disposed) return;
      if (!response?.ok && response?.fieldErrors?.length) {
        const fieldErrors = {};
        for (const { field, reason } of response.fieldErrors) {
          if (PARAMETER_FIELDS[field])
            fieldErrors[field] =
              reason === 'AFTER_WELCOME_REQUIRED'
                ? '问候时间需要大于首次欢迎时间'
                : `请检查${PARAMETER_FIELDS[field].label}`;
        }
        showErrors(fieldErrors, !automatic);
        if (response.fieldErrors.some(({ field }) => field === 'userWelcomeMessages')) {
          customEditor.setError('请检查 UID：需为 1～20 位正整数且不能重复；欢迎词需为 1～80 字，不能换行。');
          if (!automatic) showView('custom');
          if (!automatic) element('Panel').dispatchEvent(new windowRef.CustomEvent('welcome:show-editor', { bubbles: true }));
          if (!automatic) element('CustomError').focus();
        }
        const audienceError = response.fieldErrors.find(({ field }) => AUDIENCE_LISTS[field]);
        if (audienceError) {
          const key = audienceError.field;
          audienceEditor.setError(key, '请填写 1～20 位正整数 UID，同一名单不能重复，最多添加 100 人。');
          if (!automatic) showView('audience');
          if (!automatic) element('Panel').dispatchEvent(new windowRef.CustomEvent('welcome:show-editor', { bubbles: true }));
          if (!automatic) element(`${AUDIENCE_LISTS[key].suffix}Error`).focus();
        }
      }
      if (domains.includes('userWelcomeMessages') && response?.ok && !Array.isArray(response.userWelcomeMessages))
        throw new Error('服务器尚未确认用户欢迎词');
      if (domains.some((key) => AUDIENCE_LISTS[key]) && response?.ok &&
        !Object.keys(AUDIENCE_LISTS).every((key) => Array.isArray(response[key])))
        throw new Error('服务器尚未确认欢迎名单');
      if (('returningEnabled' in patch || domains.includes('returningMessages')) && response?.ok &&
        (typeof response.returningEnabled !== 'boolean' || !validMessages(response.returningMessages)))
        throw new Error('服务器尚未确认多天未到欢迎设置');
      if (('timeWelcomeEnabled' in patch || 'timeWelcomeMessages' in patch) && response?.ok &&
        (typeof response.timeWelcomeEnabled !== 'boolean' || !response.timeWelcomeMessages))
        throw new Error('服务器尚未确认时段欢迎设置');
      if ('welcomeOwnMedalOnly' in patch && response?.ok && typeof response.welcomeOwnMedalOnly !== 'boolean')
        throw new Error('服务器尚未确认粉丝牌筛选');
      if ('liveGreetingEnabled' in patch && response?.ok && response.liveGreetingEnabled !== patch.liveGreetingEnabled)
        throw new Error('服务器尚未确认开播连接提示');
      accept(isV2() ? response : { ...response, schemaVersion: 1 }, submitted, automatic);
      domains.forEach(key => failedDomains.delete(key));
      if (automatic) { displayNotice(''); return; }
      if (switchKey) {
        displayNotice('');
        return;
      }
      const libraryKey = domains.find((key) => LIBRARIES[key]);
      const audienceKey = domains.find((key) => AUDIENCE_LISTS[key]);
      displayNotice(
        hasDrafts()
          ? '本次已保存，仍有未保存的更改'
          : libraryKey
            ? `已保存 ${libraryMessages(settings, libraryKey).length} 条${LIBRARIES[libraryKey]}`
            : domains.includes('userWelcomeMessages')
              ? `已保存 ${settings.userWelcomeMessages.length} 位用户的欢迎词`
              : audienceKey
                ? `欢迎${AUDIENCE_LISTS[audienceKey].label}已保存，共 ${settings[audienceKey].length} 人`
                : '参数已保存',
      );
    } catch (error) {
      if (requested !== generation || disposed) return;
      domains.forEach(key => failedDomains.add(key));
      const closing = Object.keys(SWITCHES).some((key) => patch[key] === false);
      const message = closing
        ? `${switchTitle}关闭尚未确认，请刷新核对。`
        : `${switchTitle || '设置'}保存未确认，请检查连接与输入后重试。`;
      if (!switchKey) displayNotice(message);
      toast(message, { type: 'error' });
    } finally {
      if (requested === generation && !disposed) {
        saving = false;
        controls();
        autosave.resume();
      }
    }
  }
  function setSwitch(key) {
    if (key === 'returningEnabled' && !supportsReturning()) return;
    if (key === 'timeWelcomeEnabled' && !supportsTimeWelcome()) return;
    if (key === 'welcomeOwnMedalOnly' && !supportsOwnMedal()) return;
    if (key === 'liveGreetingEnabled' && !supportsLiveGreeting()) return;
    const target = element(SWITCHES[key]).checked;
    if (['rareNamePinyinEnabled', 'timeWelcomeEnabled', 'welcomeOwnMedalOnly', 'liveGreetingEnabled'].includes(key)) {
      void write({ [key]: target });
      return;
    }
    if (target && parameters.dirty && isV2()) {
      const parsed = parameterValues(parameters.values, { ...settings, [key]: true });
      showErrors(parsed.errors, true);
      if (Object.keys(parsed.errors).length) {
        toast(Object.values(parsed.errors)[0], { type: 'error' });
        controls();
        return;
      }
      void write({ ...parsed.values, [key]: true }, ['parameters']);
      return;
    }
    if (target && isV2()) {
      const parsed = parameterValues(settings, { ...settings, [key]: true });
      showErrors(parsed.errors, true);
      if (Object.keys(parsed.errors).length) {
        toast(Object.values(parsed.errors)[0], { type: 'error' });
        controls();
        return;
      }
    }
    void write({ [key]: target });
  }
  function addMessage() {
    if (editor.current() === 'returningMessages' && !supportsReturning()) return;
    const domain = libraries[editor.current()];
    if (!settings || domain.items.length >= 30) return;
    const text = input.value.trim();
    if (!validMessages([text])) {
      toast('请输入不超过 80 字的文案');
      input.focus();
      return;
    }
    domain.items.push(text);
    domain.addition = '';
    libraryChanged(editor.current());
    editor.render();
    editor.revealLast();
    input.focus();
  }
  function account(snapshot) {
    if (disposed) return;
    const nextOwner =
      snapshot?.state === 'authorized'
        ? JSON.stringify([snapshot.streamer?.accountName, snapshot.streamer?.songPageUrl])
        : '';
    if (nextOwner === owner) {
      if (!owner) displayNotice('连接 LIRA 账号后可设置');
      return;
    }
    owner = nextOwner;
    generation += 1;
    autosave.cancel();
    failedDomains.clear();
    settings = null;
    loading = false;
    saving = false;
    parameters.values = {};
    parameters.dirty = false;
    parameters.revision += 1;
    Object.assign(custom, { items: [], dirty: false, revision: custom.revision + 1 });
    customEditor.setError('');
    customEditor.render();
    for (const [key, domain] of Object.entries(audience)) {
      Object.assign(domain, { items: [], dirty: false, revision: domain.revision + 1 });
      audienceEditor.setError(key, '');
      audienceEditor.render(key);
    }
    for (const domain of Object.values(libraries))
      Object.assign(domain, { items: [], dirty: false, revision: domain.revision + 1, addition: '' });
    parameterInputs();
    showErrors({});
    editor.setTimeMode(false);
    editor.select('messages');
    displayNotice('连接 LIRA 账号后可设置');
    controls();
    void reload();
  }
  for (const key of Object.keys(SWITCHES)) element(SWITCHES[key]).addEventListener('change', () => setSwitch(key));
  for (const key of Object.keys(PARAMETER_FIELDS))
    element(key).addEventListener('input', () => {
      parameters.values[key] = element(key).value;
      parametersChanged();
    });
  element('SuggestBtn').addEventListener('click', () => {
    parameters.values = Object.fromEntries(Object.entries(SUGGESTED).map(([key, value]) => [key, String(value)]));
    parameterInputs();
    parametersChanged();
  });
  element('DiscardBtn').addEventListener('click', () => {
    parameters.values = Object.fromEntries(Object.keys(PARAMETER_FIELDS).map((key) => [key, String(settings[key])]));
    parameters.dirty = false;
    parameters.revision += 1;
    parameterInputs();
    showErrors({});
    controls();
  });
  element('ParameterSaveBtn').addEventListener('click', () => {
    const parsed = parameterValues(parameters.values, settings);
    showErrors(parsed.errors, true);
    if (!Object.keys(parsed.errors).length) void write(parsed.values, ['parameters']);
  });
  element('AddBtn').addEventListener('click', addMessage);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      addMessage();
    }
  });
  element('SaveBtn').addEventListener('click', () => {
    if (editor.current() === 'returningMessages' && !supportsReturning()) return;
    const key = editor.current(),
      messages = messagesToSave(libraries[key]);
    if (!messages) {
      toast(LIBRARY_VALIDATION_HINT);
      return;
    }
    void write(libraryPatch(key, messages), [key]);
  });
  element('CustomSaveBtn').addEventListener('click', () => {
    if (!Array.isArray(settings?.userWelcomeMessages)) return;
    const userWelcomeMessages = custom.items.map(({ uid, message }) => ({ uid: uid.trim(), message: message.trim() }));
    void write({ userWelcomeMessages }, ['userWelcomeMessages']);
  });
  for (const button of documentRef.querySelectorAll('[data-welcome-view]'))
    button.addEventListener('click', () => showView(button.dataset.welcomeView));
  for (const button of documentRef.querySelectorAll('[data-welcome-library]'))
    button.addEventListener('click', () => {
      if (!isV2() && button.dataset.welcomeLibrary !== 'messages') return;
      if (button.dataset.welcomeLibrary === 'returningMessages' && !supportsReturning()) return;
      editor.select(button.dataset.welcomeLibrary);
      showView('libraries');
    });
  refresh.addEventListener('click', reload);
  const { unsubscribe } = observeLicenseState(bridge, account, () => displayNotice('账号信息尚未确认，请刷新核对。'));
  windowRef.addEventListener(
    'pagehide',
    () => {
      disposed = true;
      generation += 1;
      unsubscribe();
    },
    { once: true },
  );
  parameterInputs();
  editor.render();
  customEditor.render();
  for (const key of Object.keys(AUDIENCE_LISTS)) audienceEditor.render(key);
  controls();
  showView('parameters');
  displayNotice(bridge?.getWelcomeSettings ? '正在读取账号信息…' : '请在已连接服务器的桌面客户端中设置', Boolean(bridge?.getWelcomeSettings));
  return { refresh: reload };
}
