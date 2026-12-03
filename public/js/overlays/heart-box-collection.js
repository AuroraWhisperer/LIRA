import { renderHeartBoxCollection } from '../shared/heart-box-collection.js';
import { createGiftWishFeed } from '../shared/gift-wish-client.js';
import { readSceneAppearanceSettings } from '../shared/scene-appearance-settings-reader.js';
import { createOverlaySocket } from './socket-client.js';
import { mountSceneExtraClient } from './scene-extra-client.js';

const stage = document.getElementById('heartBoxCollectionStage');
const status = document.getElementById('heartBoxOverlayStatus');
const query = new URLSearchParams(location.search);
let displayStyle = query.get('displayStyle') === 'compact' ? 'compact' : 'task';
let backgroundStyle = query.get('backgroundStyle') || 'white';
let showRewards = !['false', '0'].includes(query.get('showRewards'));
let data;
let revision;
let observer;
function render() {
  renderHeartBoxCollection(stage, data, { displayStyle, backgroundStyle, showRewards });
}
const feed = createGiftWishFeed({
  path: '/api/gifts/heart-box-collection',
  onData(value) {
    data = revision === undefined || value.viewRevision === revision ? value : null;
    render();
    if (!status.hidden) status.hidden = true;
  },
  onError(error) {
    data = null;
    render();
    status.textContent = error.message;
    status.hidden = query.get('preview') !== '1';
  },
});
const socket = createOverlaySocket({
  onMessage(message) {
    if (message.type !== 'snapshot') return;
    const settings = message.state?.settings;
    const appearance = readSceneAppearanceSettings('heart-box-collection', settings);
    const nextRewards = settings && !query.has('showRewards') ? appearance.showRewards ?? true : showRewards;
    const nextBackground = settings && !query.has('backgroundStyle') ? appearance.backgroundStyle ?? 'white' : backgroundStyle;
    const nextRevision = Object.hasOwn(message.state?.gifts || {}, 'viewRevision') ? message.state.gifts.viewRevision : revision;
    const previous = revision === undefined ? data?.viewRevision : revision;
    revision = nextRevision;
    const sourceChanged = nextRevision !== undefined && nextRevision !== previous;
    if (!sourceChanged && nextRewards === showRewards && nextBackground === backgroundStyle) return;
    showRewards = nextRewards;
    backgroundStyle = nextBackground;
    if (sourceChanged) {
      data = null;
      if (revision === null) feed.stop();
      else if (previous !== undefined) void feed.start();
    }
    render();
  },
  onWorkspaceEnd() { feed.stop(); },
});
const component = mountSceneExtraClient('heart-box-collection', {
  onConfig(config) {
    displayStyle = config.displayStyle;
    backgroundStyle = config.backgroundStyle;
    showRewards = config.showRewards !== false;
    render();
  },
  onData(value) { data = value; render(); },
  onDispose() { observer?.disconnect(); },
});
if (component) {
  observer = new ResizeObserver(() => {
    if (!stage.hidden) component.resize({ width: Math.round(innerWidth), height: Math.ceil(stage.getBoundingClientRect().height) });
  });
  observer.observe(stage);
} else {
  feed.start();
  socket.start();
}
window.addEventListener('pagehide', () => { feed.stop(); socket.dispose(); observer?.disconnect(); });
