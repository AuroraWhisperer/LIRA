import { sceneAppearanceFromSettings, sceneAppearanceSettingsPatch } from '../shared/scene-shared-appearance.js';
import { createComponentConfigController } from './component-config-controller.js';
import { registerComponentSettings } from './component-settings-sync.js';
import { saveComponentSettings, confirmComponentSettings } from './component-settings-save.js';
import { stateService } from './state.js';
import { createSceneExtraPreview } from './scene-extra-preview.js';
import { bindComponentAutosave } from './settings-autosave.js';
import { previewElement } from './component-preview-elements.js';

export function createSharedSceneSettingsController(type, config = {}, options) {
  let savedSettings;
  const fromSettings = settings => {
    savedSettings = { ...settings };
    return { ...config, ...sceneAppearanceFromSettings(type, settings, options) };
  };
  const toSettings = patch => sceneAppearanceSettingsPatch(type, patch);
  const controller = createComponentConfigController({
    initial: fromSettings(stateService.getAppState()?.settings),
    confirm: async () => fromSettings(await confirmComponentSettings()),
    persist: async (_draft, patch) => fromSettings(await saveComponentSettings(toSettings(patch), {
      readSettings: () => savedSettings,
      onConflict: settings => controller.receive(fromSettings(settings)),
    })),
  });
  const unregister = registerComponentSettings(type, controller, fromSettings, toSettings);
  let pending;
  function save() {
    if (pending) return pending;
    pending = (async () => {
      while (controller.getStatus().dirty) if (!await controller.save()) return false;
      return true;
    })().finally(() => { pending = null; });
    return pending;
  }
  return { controller, save, dispose: unregister };
}

export function mountSharedSceneSettingsPanel(host, type, { config, fieldKeys, fieldDefaults, onChange, previewHint } = {}) {
  const settings = createSharedSceneSettingsController(type, config, { sparse: true });
  const { controller } = settings;
  const preview = createSceneExtraPreview(type, { controller, embedded: true, fieldKeys, fieldDefaults, previewHint });
  const panel = preview.createPanel(host);
  const status = previewElement('span', 'hint');
  status.setAttribute('role', 'status');
  const retry = previewElement('button', 'secondary');
  const discard = previewElement('button', 'secondary', '放弃修改');
  retry.type = discard.type = 'button';
  const actions = previewElement('div', 'component-actions');
  actions.append(status, retry, discard);
  host.append(actions);
  retry.addEventListener('click', () => void settings.save());
  discard.addEventListener('click', () => controller.discard());
  const autosave = bindComponentAutosave(controller, { root: host, draftLabel: preview.title, actions,
    saveButton: retry, discardButton: discard, status });
  const stop = onChange && controller.subscribe(({ draft }) => onChange(draft));
  return { controller, dispose() { stop?.(); autosave.dispose(); panel.dispose(); settings.dispose(); } };
}
