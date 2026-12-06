'use strict';

export function bindAudioAssistantTrackGuard({ audio, getTrackKey, bridge = window.audioAssistant }) {
  if (!bridge) return () => {};
  let trackKey = '';
  let waitingForStop = false;
  let revision = 0;

  function checkTrack() {
    if (!trackKey || getTrackKey() === trackKey) return;
    trackKey = '';
    waitingForStop = true;
    void bridge.invoke({ op: 'stop' }).catch((error) => console.warn('电音助手停止失败：', error.message));
  }

  const unsubscribe = bridge.onState((state) => {
    if (state.revision && state.revision < revision) return;
    revision = state.revision || revision;
    if (!state.running && !state.starting) waitingForStop = false;
    if (!state.ready || !state.running || !state.internalSource || waitingForStop) {
      trackKey = '';
      return;
    }
    if (trackKey) checkTrack();
    else trackKey = getTrackKey();
  });

  audio.addEventListener('loadstart', checkTrack);
  return () => {
    unsubscribe();
    audio.removeEventListener('loadstart', checkTrack);
  };
}
