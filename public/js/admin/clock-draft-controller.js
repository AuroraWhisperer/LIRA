import { CLOCK_APPEARANCE_KEYS, hasNativeClockProfiles, mergeClockPreviewPatch } from '../shared/clock-settings.js';
import { createComponentConfigController } from './component-config-controller.js';

// The shared controller tracks the editor of each field. Keep clock profile and effect fields
// separate there so a desktop autosave cannot also publish a pending edit from the canvas.
function clockFields(config) {
  const fields = Object.create(null);
  const native = hasNativeClockProfiles(config);
  function visit(path, value) {
    if (value && typeof value === 'object') {
      fields[path] = {};
      for (const [key, child] of Object.entries(value)) visit(`${path}.${key}`, child);
    } else fields[path] = value;
  }
  for (const [key, value] of Object.entries(config)) {
    if (key === 'styleOptions' || key === 'styleParameters') visit(key, value);
    else if (!native || !Object.hasOwn(CLOCK_APPEARANCE_KEYS, key)) fields[key] = value;
  }
  return fields;
}

function clockConfig(fields) {
  const config = Object.create(null);
  for (const [path, value] of Object.entries(fields)) {
    if (value === null) continue;
    const keys = path.split('.');
    const key = keys.pop();
    let parent = config;
    for (const part of keys) parent = parent?.[part];
    if (!parent) continue;
    if ((keys.length || key === 'styleOptions' || key === 'styleParameters') && typeof value === 'object') {
      parent[key] = Object.create(null);
    } else parent[key] = value;
  }
  return { ...config, ...config.styleOptions?.[config.style] };
}

export function createClockDraftController({ initial, read, confirm, persist }) {
  const fields = createComponentConfigController({
    initial: clockFields(initial), missingFieldValue: null,
    read: async () => clockFields(await read()),
    confirm: async () => clockFields(await confirm()),
    persist: async snapshot => clockFields(await persist(clockConfig(snapshot))),
  });
  const view = state => ({ ...state, draft: clockConfig(state.draft), saved: clockConfig(state.saved) });
  function editClockProfile(change, options) {
    const { draft } = fields.getState();
    const config = clockConfig(draft);
    const next = clockFields({ ...config, ...mergeClockPreviewPatch(config, change) });
    for (const key of Object.keys(draft)) if (!Object.hasOwn(next, key)) next[key] = null;
    fields.edit(next, options);
  }
  return { ...fields, edit: editClockProfile, editClockProfile,
    getState: () => view(fields.getState()),
    subscribe: listener => fields.subscribe(state => listener(view(state))),
    receive: config => fields.receive(clockFields(config)),
    reset: (config = initial) => fields.reset(clockFields(config)),
  };
}
