import { previewElement } from './component-preview-elements.js';
import { appendSceneParameterControl } from './scene-extra-parameter-layout.js';

export function createNowPlayingPreviewControl(subscribe, setMode) {
  const label = previewElement('label');
  label.append(previewElement('span', 'desktop-lyric-control-copy', '预览内容'));
  const input = previewElement('select');
  input.setAttribute('aria-label', '预览内容');
  input.dataset.previewParameter = 'previewMode';
  for (const [mode, text] of [['live', '当前歌曲'], ['sample', '示例歌曲']]) {
    const option = previewElement('option', '', text);
    option.value = mode;
    input.append(option);
  }
  appendSceneParameterControl(label, input);
  let confirmed;
  const dispose = subscribe(display => {
    const mode = display?.previewData?.['now-playing']?.mode;
    input.disabled = !mode;
    if (mode && mode !== confirmed) input.value = mode;
    confirmed = mode;
  });
  input.addEventListener('change', () => {
    void setMode(input.value).catch(() => { if (confirmed) input.value = confirmed; });
  });
  return { label, dispose };
}
