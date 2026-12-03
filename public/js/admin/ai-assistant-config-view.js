'use strict';

import { readApiResponse } from '../shared/json-response.js';
import { isSubscriptionSelected, renderSubscriptionStatus } from './ai-assistant-subscription.js';

const FIELD_MAP = Object.freeze({
  enabled: ['xiaomiAiEnabled', 'checked'],
  autoReplyEnabled: ['xiaomiAiAutoReplyEnabled', 'checked'],
  autoReplyMentionEnabled: ['xiaomiAiAutoReplyMentionEnabled', 'checked'],
  autoReplyProbabilityPercent: ['xiaomiAiAutoReplyProbability', 'number'],
  trigger: ['xiaomiAiTrigger', 'value'],
  modelProvider: ['xiaomiAiModelProvider', 'value'],
  modelAuthMode: ['xiaomiAiModelAuthMode', 'value'],
  deepseekResponsesUrl: ['xiaomiAiDeepSeekUrl', 'value'],
  modelApiProtocol: ['xiaomiAiModelApiProtocol', 'value'],
  deepseekApiKey: ['xiaomiAiDeepSeekKey', 'secret', 'hasDeepSeekApiKey'],
  model: ['xiaomiAiModel', 'value'],
  webSearchEnabled: ['xiaomiAiWebSearch', 'checked'],
  reasoningEnabled: ['xiaomiAiReasoning', 'checked'],
  reasoningEffort: ['xiaomiAiReasoningEffort', 'value'],
  qweatherApiHost: ['xiaomiAiQWeatherHost', 'value'],
  qweatherApiKey: ['xiaomiAiQWeatherKey', 'secret', 'hasQWeatherApiKey'],
  amapApiHost: ['xiaomiAiAmapHost', 'value'],
  amapApiKey: ['xiaomiAiAmapKey', 'secret', 'hasAmapApiKey'],
  generationConcurrency: ['xiaomiAiConcurrency', 'number'],
  userCooldownSeconds: ['xiaomiAiUserCooldown', 'number'],
  roomLimitPerMinute: ['xiaomiAiRoomLimit', 'number'],
  contextTtlSeconds: ['xiaomiAiContextMinutes', 'minutes'],
  personaId: ['xiaomiAiPersona', 'value'],
  weatherEnabled: ['xiaomiAiWeatherEnabled', 'checked'],
  placesEnabled: ['xiaomiAiPlacesEnabled', 'checked'],
  routesEnabled: ['xiaomiAiRoutesEnabled', 'checked'],
});
let doubaoStatus = null;
const secretPlaceholders = new Map();
let modelConfig = {};
let modelCatalog = {};
let selectedReasoningEffort = 'auto';

export async function readApi(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: options.body ? { 'Content-Type': 'application/json', ...(options.headers || {}) } : options.headers,
  });
  let payload;
  try { payload = await readApiResponse(response, '请求失败'); }
  catch (error) { error.code ||= `HTTP_${response.status}`; throw error; }
  return payload.data || {};
}

export function collectConfig(editedFieldIds) {
  const config = {};
  const effortEdited = editedFieldIds.has('xiaomiAiReasoningEffort');
  const reasoningEdited = effortEdited || editedFieldIds.has('xiaomiAiReasoning');
  for (const [key, [id, kind]] of Object.entries(FIELD_MAP)) {
    const element = document.getElementById(id);
    if (!element) continue;
    if ((key === 'reasoningEnabled' || key === 'reasoningEffort') && !reasoningEdited) continue;
    if (key === 'reasoningEffort' && (document.getElementById('xiaomiAiReasoningEffortControl')?.hidden
      || !element.value || (element.disabled && !effortEdited))) continue;
    if (element.disabled && ['deepseekResponsesUrl', 'deepseekApiKey', 'model', 'modelApiProtocol', 'qweatherApiHost', 'qweatherApiKey', 'amapApiHost', 'amapApiKey'].includes(key)) continue;
    if (kind === 'checked') {
      config[key] = element.checked;
    } else if (kind === 'number') {
      config[key] = Number(element.value);
    } else if (kind === 'minutes') {
      config[key] = Math.round(Number(element.value) * 60);
    } else {
      const value = element.value.trim();
      if (value !== '********' && (value || kind !== 'secret')) {
        config[key] = value;
      }
    }
  }
  config.functionCallingEnabled = Boolean(config.webSearchEnabled || config.weatherEnabled || config.placesEnabled || config.routesEnabled);
  return config;
}

export function renderConfig(config, preservedFieldIds = new Set()) {
  config = { modelAuthMode: 'api', ...config };
  // Keep queries disabled when loading settings saved with the former master switch off.
  if (config.functionCallingEnabled === false) {
    config = { ...config, weatherEnabled: false, placesEnabled: false, routesEnabled: false };
    if (config.modelEndpoint?.webSearchMode === 'local_function') config.webSearchEnabled = false;
  }
  if (!preservedFieldIds.has('xiaomiAiReasoningEffort')) selectedReasoningEffort = config.reasoningEffort || 'auto';
  for (const [key, [id, kind]] of Object.entries(FIELD_MAP)) {
    const element = document.getElementById(id);
    if (!element || preservedFieldIds.has(id)) continue;
    if (kind === 'checked') {
      if (config[key] !== undefined) element.checked = config[key] === true;
    } else if (kind === 'secret') {
      // Never put a mask into the actual input value: users may append to it by
      // accident, and callers such as the model picker could submit the mask.
      element.value = '';
      element.type = 'password';
    } else if (config[key] !== undefined) {
      element.value = String(kind === 'minutes' ? config[key] / 60 : config[key]);
    }
  }
  renderConfigSummary(config, {}, preservedFieldIds);
}

export function hasUnsavedAiConfig(editedFieldIds) {
  if (!editedFieldIds.size) return false;
  const current = collectConfig(editedFieldIds);
  return Object.entries(FIELD_MAP).some(([key, [id, kind]]) => {
    if (!editedFieldIds.has(id)) return false;
    if (document.getElementById(id)?.validity?.valid === false) return true;
    if (!Object.hasOwn(current, key)) return false;
    return kind === 'secret' || current[key] !== modelConfig[key];
  });
}

export function renderConfigSummary(config, savedConfig = {}, preservedFieldIds = new Set()) {
  modelConfig = config;
  renderToolSettings();
  for (const [key, [id, kind, savedFlag]] of Object.entries(FIELD_MAP)) {
    if (kind === 'secret') renderSecretHint(id, config[savedFlag], config[`${key}Preview`], Object.hasOwn(savedConfig, key));
  }
  document.getElementById('xiaomiAiConfigState').textContent =
    config.hasDeepSeekApiKey && config.deepseekResponsesUrl && config.trigger && config.model ? '可运行' : '等待配置';
  document.getElementById('xiaomiAiModelState').textContent = config.model || '未配置';
  renderProviderSelection(config);
  const reasoning = config.modelEndpoint?.reasoningState;
  if (!preservedFieldIds.has('xiaomiAiReasoning') && ['enabled', 'disabled'].includes(reasoning?.mode)) {
    document.getElementById('xiaomiAiReasoning').checked = reasoning.mode === 'enabled';
  }
  renderModelSelection();
  if (config.modelProvider === 'doubao') {
    document.getElementById('xiaomiAiModelState').textContent = '豆包';
    renderDoubaoStatus(doubaoStatus);
  }
  renderSubscriptionStatus();
}

export function renderToolSettings() {
  const weather = document.getElementById('xiaomiAiWeatherCredentials');
  const map = document.getElementById('xiaomiAiMapCredentials');
  if (weather) weather.hidden = !document.getElementById('xiaomiAiWeatherEnabled')?.checked;
  if (map) map.hidden = !(document.getElementById('xiaomiAiPlacesEnabled')?.checked || document.getElementById('xiaomiAiRoutesEnabled')?.checked);
  for (const [prefix, active] of [['QWeather', !weather?.hidden], ['Amap', !map?.hidden]]) {
    for (const suffix of ['Host', 'Key']) {
      const input = document.getElementById(`xiaomiAi${prefix}${suffix}`);
      if (input) input.disabled = !active;
    }
  }
}

export function renderProviderSelection(value, options = {}) {
  const config = value && typeof value === 'object' ? value : null;
  const provider = String(config?.modelProvider || value || 'auto');
  const accountMode = provider === 'doubao';
  const official = ['deepseek', 'kimi', 'openai', 'anthropic', 'gemini'].includes(provider);
  const authMode = document.getElementById('xiaomiAiModelAuthMode');
  if (authMode && provider !== 'openai') authMode.value = 'api';
  const authControl = document.getElementById('xiaomiAiAuthModeControl');
  if (authControl) authControl.hidden = provider !== 'openai';
  const subscription = isSubscriptionSelected();
  const endpointLocked = official || accountMode || options.keepEndpointLocked === true;
  const endpointInput = document.getElementById('xiaomiAiDeepSeekUrl');
  const protocolInput = document.getElementById('xiaomiAiModelApiProtocol');
  const protocolControl = document.getElementById('xiaomiAiProtocolControl');
  if (endpointInput) {
    endpointInput.disabled = endpointLocked;
    if (official && config?.deepseekResponsesUrl) endpointInput.value = config.deepseekResponsesUrl;
  }
  if (protocolInput) {
    protocolInput.disabled = endpointLocked;
    if (official && config?.modelApiProtocol) protocolInput.value = config.modelApiProtocol;
  }
  if (protocolControl) protocolControl.hidden = official || accountMode;
  for (const id of ['xiaomiAiEndpointControl', 'xiaomiAiKeyControl', 'xiaomiAiModelControl', 'xiaomiAiCapabilitiesControl', 'xiaomiAiToolsControl']) {
    const element = document.getElementById(id);
    if (element) element.hidden = accountMode || (subscription && ['xiaomiAiEndpointControl', 'xiaomiAiKeyControl'].includes(id));
  }
  for (const id of ['xiaomiAiDeepSeekKey', 'xiaomiAiModel', 'xiaomiAiFetchModelsBtn']) {
    const element = document.getElementById(id);
    if (element) element.disabled = accountMode || (subscription && id === 'xiaomiAiDeepSeekKey');
  }
  const accountControl = document.getElementById('xiaomiAiDoubaoAccount');
  if (accountControl) accountControl.hidden = !accountMode;

  setText(
    'xiaomiAiEndpointHelp',
    official ? '官方预设地址不可编辑；切换到自定义后可修改。' : '可填写服务根地址、v1 地址或完整接口地址。',
  );
  renderProviderAccess(provider, subscription);
  renderSubscriptionStatus();
}

function renderProviderAccess(provider, subscription) {
  const links = {
    deepseek: ['https://platform.deepseek.com/api_keys', '', ''],
    kimi: ['https://platform.moonshot.cn/console/api-keys', 'https://www.kimi.com/en/help/kimi-code/membership-guide', '使用 Moonshot 开放平台密钥。Kimi 会员 / Kimi Code 订阅不用于这里的弹幕自动回复。'],
    openai: ['https://platform.openai.com/api-keys', 'https://learn.chatgpt.com/docs/sign-in-with-chatgpt', '可选择 API 或 ChatGPT 订阅；订阅接入是否可用以官方授权结果为准。'],
    anthropic: ['https://platform.claude.com/settings/keys', 'https://code.claude.com/docs/en/legal-and-compliance', 'Claude 订阅未开放此类应用内授权；这里使用 Claude API Key。'],
    gemini: ['https://aistudio.google.com/apikey', 'https://ai.google.dev/gemini-api/docs/billing', '这里使用 Google AI Studio 的 API Key，按 API 项目权限与额度调用。'],
  };
  const panel = document.getElementById('xiaomiAiProviderAccess');
  if (!panel) return;
  const entry = links[provider];
  panel.hidden = !entry || subscription;
  if (!entry) return;
  setText('xiaomiAiProviderAccessNote', entry[2]);
  document.getElementById('xiaomiAiProviderAccessNote').hidden = !entry[2];
  document.getElementById('xiaomiAiApiConsole').href = entry[0];
  const info = document.getElementById('xiaomiAiSubscriptionInfo');
  info.hidden = !entry[1];
  info.href = entry[1];
}

export function renderModelCatalog(catalog = {}, { preserveConfig = true } = {}) {
  modelCatalog = catalog;
  if (modelConfig.modelEndpoint && (!preserveConfig || Array.isArray(catalog.models))) {
    modelConfig = { ...modelConfig, modelEndpoint: { ...modelConfig.modelEndpoint } };
    if (!preserveConfig) {
      delete modelConfig.modelEndpoint.reasoningEfforts;
      delete modelConfig.modelEndpoint.defaultReasoningEffort;
    }
    delete modelConfig.modelEndpoint.reasoningState;
  }
  renderModelSelection();
}

export function renderReasoningState(config) {
  const current = { modelAuthMode: 'api', ...config };
  if (['modelProvider', 'modelAuthMode', 'deepseekResponsesUrl', 'modelApiProtocol', 'model',
    'reasoningEnabled', 'reasoningEffort'].some(key => current[key] !== modelConfig[key])) return;
  modelConfig = { ...modelConfig, modelEndpoint: current.modelEndpoint };
  const state = current.modelEndpoint?.reasoningState;
  const input = document.getElementById('xiaomiAiReasoning');
  if (input && state && state.mode !== 'unknown') input.checked = state.mode === 'enabled';
  renderModelSelection();
}

export function renderModelSelection() {
  const provider = document.getElementById('xiaomiAiModelProvider')?.value || 'auto';
  const authMode = document.getElementById('xiaomiAiModelAuthMode')?.value || 'api';
  const model = document.getElementById('xiaomiAiModel')?.value || '';
  const endpointUrl = document.getElementById('xiaomiAiDeepSeekUrl')?.value.trim() || '';
  const protocol = document.getElementById('xiaomiAiModelApiProtocol')?.value || 'auto';
  const keyInput = document.getElementById('xiaomiAiDeepSeekKey');
  const hasKeyDraft = !keyInput?.disabled && keyInput?.value.trim() && keyInput.value !== '********';
  const sameService = !hasKeyDraft && provider === modelConfig.modelProvider && authMode === (modelConfig.modelAuthMode || 'api')
    && endpointUrl === (modelConfig.deepseekResponsesUrl || '') && protocol === (modelConfig.modelApiProtocol || 'auto');
  const endpoint = sameService ? modelConfig.modelEndpoint || {} : {};
  const reasoning = modelCatalog.models?.includes(model)
    ? modelCatalog.modelReasoning?.[model]
    : sameService && model === modelConfig.model
      ? { efforts: endpoint.reasoningEfforts || [], defaultEffort: endpoint.defaultReasoningEffort }
      : null;
  const effortInput = document.getElementById('xiaomiAiReasoningEffort');
  const reasoningState = sameService && model === modelConfig.model ? endpoint.reasoningState : undefined;
  // The switch owns "none"; the selector contains the available enabled modes.
  const efforts = (reasoning?.efforts || []).filter(effort => effort !== 'none');
  if (effortInput) {
    const effectiveEffort = reasoningState?.canDisable === false && !modelConfig.reasoningEnabled
      ? reasoningState.effort : selectedReasoningEffort;
    const defaultEffort = reasoning?.defaultEffort === 'none' ? efforts[0] : reasoning?.defaultEffort;
    const value = efforts.includes(effectiveEffort) ? effectiveEffort : defaultEffort;
    const options = efforts.map(effort => {
      const option = document.createElement('option');
      option.value = effort;
      option.textContent = effort === reasoning.defaultEffort ? `${effort}（默认）` : effort;
      return option;
    });
    if (efforts.length && !reasoning.defaultEffort) {
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.disabled = true;
      placeholder.textContent = '请选择强度';
      options.unshift(placeholder);
    }
    effortInput.replaceChildren(...options);
    effortInput.value = value || '';
  }
  renderModelCapabilities(endpoint, efforts, reasoningState);
}

export function selectReasoningEffort() {
  selectedReasoningEffort = document.getElementById('xiaomiAiReasoningEffort')?.value || 'auto';
}

function renderModelCapabilities(endpoint = {}, efforts = [], reasoningState) {
  const hasEfforts = efforts.length > 0;
  const webSearchMode = endpoint.webSearchMode || 'unconfigured';
  const reasoningMode = endpoint.reasoningMode || 'unconfigured';

  if (webSearchMode === 'hosted') {
    setText('xiaomiAiWebSearchLabel', 'AI 平台联网搜索');
    setText('xiaomiAiWebSearchHelp', '使用平台原生搜索，需模型支持。');
  } else if (webSearchMode === 'local_function') {
    setText('xiaomiAiWebSearchLabel', 'LIRA 联网搜索');
    setText('xiaomiAiWebSearchHelp', '需模型支持工具调用。');
  } else {
    setText('xiaomiAiWebSearchLabel', '联网搜索');
    setText('xiaomiAiWebSearchHelp', '保存模型服务后确定搜索方式。');
  }

  const reasoningControl = document.getElementById('xiaomiAiReasoningControl');
  const effortControl = document.getElementById('xiaomiAiReasoningEffortControl');
  const providerManaged = document.getElementById('xiaomiAiProviderManagedReasoning');
  const configurableReasoning = ['effort', 'deepseek_effort', 'gemini_effort', 'kimi_thinking'].includes(reasoningMode);
  const alwaysThinking = configurableReasoning && reasoningState?.canDisable === false;
  const reasoningInput = document.getElementById('xiaomiAiReasoning');
  if (reasoningInput) {
    reasoningInput.disabled = alwaysThinking || (endpoint.provider === 'custom'
      && endpoint.protocol === 'chat_completions' && !hasEfforts);
    if (alwaysThinking) reasoningInput.checked = true;
    else if (reasoningState?.mode === 'disabled' && modelConfig.reasoningEnabled && selectedReasoningEffort === 'none') {
      reasoningInput.checked = false;
    }
  }
  if (reasoningControl) reasoningControl.hidden = !configurableReasoning;
  if (effortControl) effortControl.hidden = !configurableReasoning || !hasEfforts;
  if (providerManaged) providerManaged.hidden = false;
  const status = reasoningState?.mode === 'enabled'
    ? `已保存：思考开启${reasoningState.effort ? ` · ${reasoningState.effort}` : ''}${alwaysThinking ? '（该模型不支持关闭）' : ''}`
    : reasoningState?.mode === 'disabled' ? '已保存：思考关闭'
      : reasoningMode === 'unconfigured' ? '尚未配置模型服务，深度思考设置暂不可用。'
        : reasoningMode === 'provider_managed' ? '当前接入未提供思考控制，无法确认平台实际使用的模式。'
        : '未确认当前思考模式；请获取模型并选择，或核对服务支持的模型 ID。';
  setText('xiaomiAiProviderManagedReasoning', status);
  setText('xiaomiAiReasoningLabel', alwaysThinking ? '思考始终开启' : '深度思考');
  if (reasoningMode === 'effort') {
    setText('xiaomiAiReasoningHelp', hasEfforts ? '强度与默认档按所选模型的官方定义显示。' : '未获取到该模型的官方强度信息，沿用上游设置。');
    if (endpoint.provider === 'custom') setText('xiaomiAiReasoningHelp',
      '优先采用服务商返回的思考档位，未返回时按同名官方模型匹配（需中转服务商支持透传思考参数）。');
  } else if (reasoningMode === 'deepseek_effort') {
    setText('xiaomiAiReasoningHelp', '强度与默认档来自 DeepSeek 官方模型目录或官方文档。');
  } else if (reasoningMode === 'gemini_effort') {
    setText('xiaomiAiReasoningHelp', '只显示所选 Gemini 模型官方支持的强度；部分模型始终思考。');
  } else if (reasoningMode === 'kimi_thinking') {
    setText('xiaomiAiReasoningHelp', '按所选 Kimi 模型的官方定义显示；部分模型始终思考。');
  }
  if (isSubscriptionSelected()) setText('xiaomiAiReasoningHelp', hasEfforts
    ? '强度与默认档来自当前账号的官方模型目录；部分模型始终思考。'
    : '请获取当前账号的模型目录；未确认思考强度时沿用上游设置。');
  if (alwaysThinking) {
    setText('xiaomiAiReasoningHelp', '该模型不支持关闭思考，可直接选择强度；最低强度仍会思考。');
  }
  syncReasoningEffortAvailability();
}

export function syncReasoningEffortAvailability() {
  const reasoningInput = document.getElementById('xiaomiAiReasoning');
  const effortInput = document.getElementById('xiaomiAiReasoningEffort');
  const effortControl = document.getElementById('xiaomiAiReasoningEffortControl');
  if (effortInput) effortInput.disabled = Boolean(effortControl?.hidden) || !reasoningInput?.checked;
}

function setText(id, text) {
  const element = document.getElementById(id);
  if (element) element.textContent = text;
}

export function renderStatus(status) {
  document.getElementById('xiaomiAiQueueState').textContent = String(status.queued || 0);
  if (status.lastError) document.getElementById('xiaomiAiSaveState').textContent = `最近错误：${status.lastError}`;
}

export function renderDoubaoStatus(status) {
  doubaoStatus = status;
  if (document.getElementById('xiaomiAiModelProvider')?.value !== 'doubao') return;
  let message = '正在读取豆包登录状态…';
  if (status) {
    message = !status.available ? '请从 LIRA 桌面客户端使用豆包账号登录。' :
      status.needsVerification ? '需要人工验证，豆包请求已暂停。' :
        status.loggedIn ? (status.encryptionAvailable ? '已登录豆包。' : '已登录；系统加密不可用，登录仅在本次运行中有效。') : '尚未登录豆包。';
  }
  setText('xiaomiAiDoubaoState', message);
  setText('xiaomiAiDoubaoLogin', status?.needsVerification ? '打开豆包完成验证' : status?.loggedIn ? '打开豆包窗口' : '扫码登录豆包');
  setText('xiaomiAiConfigState', status?.needsVerification ? '等待验证' : status?.loggedIn && document.getElementById('xiaomiAiTrigger')?.value ? '可运行' : '等待配置');
  setText('xiaomiAiModelState', '豆包');
  const logout = document.getElementById('xiaomiAiDoubaoLogout');
  if (logout) logout.hidden = !status?.loggedIn;
}

function renderSecretHint(id, saved, preview, clearValue) {
  const input = document.getElementById(id);
  if (!secretPlaceholders.has(id)) secretPlaceholders.set(id, input.placeholder);
  input.placeholder = saved ? preview || '********' : secretPlaceholders.get(id);
  if (clearValue) input.value = '';
  document.getElementById(`${id}Hint`).textContent = saved ? '已加密保存；输入新密钥可替换，留空保留现有密钥' : '尚未保存';
}

export function setState(element, text, kind = '') {
  element.textContent = text;
  element.className = `hint${kind ? ` ${kind}` : ''}`;
}

export function providerLabel(provider) {
  return { deepseek: '模型服务', qweather: '和风天气', amap: '高德地图' }[provider] || 'API';
}

export function providerErrorMessage(provider, error) {
  const messages = {
    DEEPSEEK_URL_MISSING: '请填写服务根地址、/v1 基础地址或完整 API 地址。',
    DEEPSEEK_KEY_MISSING: '请先填写当前模型服务的 API Key。',
    DEEPSEEK_AUTH_FAILED: '模型服务拒绝了该 Key，请检查 Key 是否有效及账户权限。',
    DEEPSEEK_INVALID_RESPONSE: '模型服务已响应，但没有返回可识别的文本（可能是 API 格式不兼容）。',
    QWEATHER_HOST_MISSING: '请先填写和风天气专属 API Host。',
    QWEATHER_KEY_MISSING: '请先填写和风天气 API Key。',
    QWEATHER_AUTH_FAILED: '和风天气拒绝了该 Key，请检查 Key 与专属 Host 是否属于同一项目。',
    QWEATHER_INVALID_RESPONSE: '和风天气已响应，但返回格式不正确。',
    QWEATHER_REJECTED: '和风天气返回业务错误，请到控制台检查服务状态。',
    AMAP_HOST_MISSING: '请先填写高德 Web 服务 API Host。',
    AMAP_KEY_MISSING: '请先填写高德 Web 服务 Key。',
    AMAP_AUTH_FAILED: '高德拒绝了该 Key，请确认它是 Web 服务类型并已启用。',
    AMAP_INVALID_RESPONSE: '高德已响应，但没有返回有效的地点数据。',
    AMAP_REJECTED: '高德返回业务错误，请到控制台检查配额和服务状态。',
    UPSTREAM_TIMEOUT: `${providerLabel(provider)}连接超时，请稍后重试。`,
    UPSTREAM_UNAVAILABLE: `无法连接${providerLabel(provider)}，请检查网络或 Host。`,
    UPSTREAM_INVALID_RESPONSE: `${providerLabel(provider)}返回了无法识别的数据。`,
    SAVE_FAILED: '配置保存失败，未运行连接测试。',
    FORM_INVALID: '请先修正表单中的网址或数值。',
  };
  if (['HTTP_404', 'HTTP_405'].includes(error?.code)) {
    return `${providerLabel(provider)}接口地址不正确，请检查服务根地址、/v1 或完整接口路径。`;
  }
  if (['HTTP_401', 'HTTP_403'].includes(error?.code)) {
    return `${providerLabel(provider)}拒绝了该密钥，请检查密钥类型与权限。`;
  }
  return messages[error?.code] || error?.message || `${providerLabel(provider)}连接测试失败。`;
}

export function codedClientError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
