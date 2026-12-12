import { api, showError, toast } from '../shared/utils.js';
import { stateService } from './state.js';

export function saveQueueLiveMode(mode) {
  return api('/api/settings?return=minimal', {
    queueLivePinMode: mode,
    queueLivePinModeConfigured: 'true',
  }, { notifyError: false });
}

export function initQueueLiveSettings(documentRef) {
  const select = documentRef.getElementById('queueLiveMode');
  if (!select) return;
  let saving = false;

  function render() {
    const settings = stateService.getAppState()?.settings;
    select.disabled = saving || !settings;
    if (!saving) select.value = settings?.queueLivePinModeConfigured === 'true' ? settings.queueLivePinMode : '';
  }

  select.addEventListener('change', async () => {
    if (select.disabled || !select.value) return;
    const mode = select.value;
    saving = true;
    select.disabled = true;
    try {
      await saveQueueLiveMode(mode);
      await stateService.reloadState();
      toast('点歌队列的 LIVE 设置已保存');
    } catch (error) {
      showError(error);
    } finally {
      saving = false;
      render();
    }
  });
  documentRef.defaultView.addEventListener('app:settings-state', render);
  render();
}
