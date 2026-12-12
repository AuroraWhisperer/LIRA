import { createSceneRenderer } from './scene-renderer.js';
import { createSceneSource } from './scene-source.js';

const sceneId = new URLSearchParams(location.search).get('id');
const itemId = new URLSearchParams(location.search).get('item');
const token = new URLSearchParams(location.hash.slice(1)).get('token');
if (itemId) document.documentElement.style.setProperty('--external-frame-outline-inset', '-1');
const status = document.getElementById('sceneStatus');
let hasDisplayedScene = false;
let source = null;
const renderer = createSceneRenderer(document.getElementById('sceneOutput'), { onStatus(message, version) {
  hasDisplayedScene ||= version > 0;
  status.textContent = message;
  status.hidden = hasDisplayedScene || !message;
  source?.refreshSubscription();
} });
source = createSceneSource({ sceneId, itemId, token, renderer, onError() {
  status.textContent = '场景未发布、来源已失效或桌面端尚未就绪。';
  status.hidden = hasDisplayedScene;
} });
window.addEventListener('pagehide', () => {
  source.dispose();
  renderer.dispose();
}, { once: true });
if (sceneId && token) source.start();
else status.textContent = '请从桌面端复制完整的场景来源。';
