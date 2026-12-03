import { createComponentConfigController } from './component-config-controller.js';
import { createComponentSaveBatch } from './component-save-batch.js';
import { getCanvasPublicationEntries } from './component-preview-publication.js';
import { requestScene, readComponentOutputSize } from './scene-api.js';
import { validateSceneDocument } from './scene-template.js';
import { createCanvasDataReader } from './canvas-data-poller.js';
import { startGiftWishesCanvasData } from './gift-wishes-canvas-data.js';
import { subscribeGiftSprintPreview, subscribeHeartBoxPreview } from './gifts/progress-canvas-data.js';
import { setBlindboxPreviewMode, subscribeBlindboxPreviewSource } from './blindbox-preview-source.js';
import { subscribeWheelPreview } from './games-wheel.js';
import { subscribeInteractionPreview } from './interaction-canvas-data.js';
import { eventBus, Events } from '../shared/event-bus.js';
import { stateService } from './state.js';
import { setNowPlayingPreviewMode, subscribeNowPlayingPreview } from './now-playing-canvas-data.js';
import { startGiftMotionCanvasData } from './gift-motion-canvas-data.js';
import { startLiveRankingsCanvasData } from './live-rankings-client.js';
import { danmakuStyleFavorites } from './danmaku-style-favorites.js';

let cached;

export async function refreshComponentPreviewPresets() {
  if (cached) await (await cached.promise).preset({ action: 'refresh' });
}

export async function prepareComponentPreviewCanvas(components, request = requestScene) {
  const danmaku = components.find(({ id }) => id === 'danmaku')?.controller;
  const owners = components.map(({ controller }) => [controller, controller.getState().generation]);
  if (cached?.request === request && cached.owners.length === owners.length
    && owners.every(([controller, generation], index) =>
      cached.owners[index][0] === controller && cached.owners[index][1] === generation)) return cached.promise;
  const entry = { owners, request };
  cached = entry;
  function assertCurrent() {
    if (owners.some(([controller, generation]) => controller.getState().generation !== generation)) {
      throw new Error('配置来源已变化，请重新打开场景编辑器。');
    }
  }
  entry.promise = (async () => {
    const scenes = await request('list');
    assertCurrent();
    const binding = await request('canvas');
    assertCurrent();
    if (!scenes.length && !binding.outputId && danmaku?.getState().loading) {
      await new Promise((resolve) => {
        const stop = danmaku.subscribe((state) => {
          if (!state.loading) queueMicrotask(() => { stop(); resolve(); });
        });
      });
      assertCurrent();
    }
    const initialCanvas = danmaku?.getState().draft.layout?.canvas || { width: 1920, height: 1080 };
    if (!scenes.length && !binding.outputId) {
      scenes.push(await request('create', { title: '直播场景', canvas: initialCanvas }));
      assertCurrent();
      Object.assign(binding, await request('canvas'));
      assertCurrent();
    }
    const empty = createComponentConfigController({ initial: { document: {
      schemaVersion: 1, id: crypto.randomUUID(), title: '暂无场景', canvas: initialCanvas, items: [],
    } } });
    const presets = new Map();
    const listeners = new Set();
    let active;
    let busy = false;
    function notify() {
      for (const listener of listeners) listener(controller.getState());
    }
    function createPreset(dto) {
      const id = dto.document.id;
      let revision = dto.revision;
      let stale = false;
      const conflictMessage = '场景已在其他入口更新，草稿已保留。点击“放弃修改”将丢弃本地未保存的修改，并读取最新场景。';
      const configController = createComponentConfigController({
        initial: { document: dto.document },
        read: async () => {
          assertCurrent();
          const next = await request('document', undefined, id);
          assertCurrent();
          revision = next.revision;
          Object.assign(binding, await request('canvas'));
          assertCurrent();
          return { document: next.document };
        },
        validate: ({ document }) => {
          assertCurrent();
          validateSceneDocument(document);
          if (document.id !== id) throw new Error('场景标识不匹配，请重新打开。');
        },
        persist: async ({ document }) => {
          assertCurrent();
          let next;
          try { next = await request('save', { id, expectedRevision: revision, document }); }
          catch (error) {
            if (error.status === 409) {
              stale = true;
              throw new Error(conflictMessage);
            }
            throw error;
          }
          assertCurrent();
          revision = next.revision;
          return { document: next.document };
        },
      });
      const getState = () => ({ ...configController.getState(), ...(stale ? { error: conflictMessage } : {}) });
      const controller = {
        ...configController,
        getState,
        subscribe(listener) {
          return configController.subscribe(state => listener({ ...state, ...(stale ? { error: conflictMessage } : {}) }));
        },
        discard() {
          const discarded = configController.discard();
          if (discarded && stale) { stale = false; void configController.reload(); }
          return discarded;
        },
      };
      controller.receive({ document: dto.document });
      return { id: 'canvas', title: '直播场景', controller,
        async delete() {
          assertCurrent();
          let result;
          try { result = await request('delete', { id, expectedRevision: revision, expectedPublishedVersion: binding.publishedVersion }); }
          catch (error) {
            if (error.status === 409) {
              const latest = await request('canvas');
              assertCurrent();
              if (latest.publishedVersion !== binding.publishedVersion) {
                Object.assign(binding, latest);
                notify();
                throw new Error('当前输出已变化，请重新确认后删除。');
              }
            }
            throw error;
          }
          assertCurrent();
          Object.assign(binding, result.canvas);
        },
        async getComponentSize(type, signal) {
          assertCurrent();
          const size = await readComponentOutputSize(type, signal);
          assertCurrent();
          return size;
        },
        async publish() {
          assertCurrent();
          const targets = getCanvasPublicationEntries([...components, { id: 'canvas', title: '直播场景', controller }]);
          const initial = controller.getState();
          let document = JSON.stringify(initial.saved.document);
          let expectedRevision = revision;
          let saving = false;
          let confirmed = !initial.dirty;
          for (const entry of targets) {
            const state = entry.controller.getState();
            if (!state.loaded || state.loading) throw new Error(`${entry.title || entry.id}尚未读取完成。`);
            if (state.saving || state.conflict) throw new Error(`${entry.title || entry.id}：正在保存或存在配置冲突，请处理后重试。`);
          }
          const stop = controller.subscribe((state) => {
            // Capture this save's normalized result once, before waiting for other
            // owners. Later clean receives or saves must not move the boundary.
            if (!confirmed && saving && !state.saving) {
              document = JSON.stringify(state.saved.document);
              expectedRevision = revision;
              confirmed = true;
            }
            saving = state.saving;
          });
          const batch = createComponentSaveBatch(targets);
          let results;
          try { results = await batch.save(targets.map(({ id }) => id)); }
          finally { batch.dispose(); stop(); }
          assertCurrent();
          for (const entry of targets) {
            const next = entry.controller.getState();
            const error = results[entry.id].error || next.error;
            if (error || !next.loaded || next.loading || next.saving || next.conflict || next.dirty
              || ['failed', 'not-submitted'].includes(results[entry.id].status)) {
              throw new Error(`${entry.title || entry.id}：${error || '仍有未保存修改或状态已变化，请再次保存并应用。'}`);
            }
          }
          if (controller.getState().generation !== initial.generation || revision !== expectedRevision
            || JSON.stringify(controller.getState().saved.document) !== document) throw new Error('场景已变化，请再次保存并应用。');
          const sharedTypes = new Set(JSON.parse(document).items.filter(item => item.appearance.mode === 'shared').map(item => item.type));
          const expectedDefaults = Object.fromEntries(targets.filter((entry) => sharedTypes.has(entry.id))
            .map((entry) => {
              const { saved } = entry.controller.getState();
              return [entry.id, entry.projectConfig?.(saved) || saved];
            }));
          let next;
          try { next = await request('canvas-publish', { id, expectedRevision: revision, expectedDefaults,
            expectedPublishedVersion: binding.publishedVersion }); }
          catch (error) {
            if (error.status === 409) { stale = true; throw new Error(conflictMessage); }
            throw error;
          }
          assertCurrent();
          binding.publishedVersion = next.publishedVersion;
          binding.activeSceneId = id;
          binding.activeSceneTitle = JSON.parse(document).title;
          notify();
          return { publishedVersion: binding.publishedVersion };
        },
        async source(selection) {
          assertCurrent();
          if (!binding.publishedVersion) throw new Error('请先保存并应用场景，再复制直播源地址。');
          const source = await request('source', undefined, binding.outputId);
          const sharedType = source.sharedTypes?.[selection?.itemId];
          const componentSizes = sharedType ? { [sharedType]: await readComponentOutputSize(sharedType) } : {};
          assertCurrent();
          return { id: binding.outputId, token: source.token, itemIds: source.itemIds,
            canvas: source.canvas, sharedType, itemSizes: source.itemSizes, componentSizes };
        },
      };
    }
    function retain(dto) {
      const preset = createPreset(dto);
      presets.set(dto.document.id, preset);
      preset.unsubscribe = preset.controller.subscribe(state => {
        preset.metadata = { id: dto.document.id, title: state.draft.document.title, dirty: state.dirty };
        notify();
      });
      return preset;
    }
    for (const record of scenes) retain(record);
    active = presets.get(binding.activeSceneId) || presets.values().next().value;
    const controller = {
      getState() {
        return { ...(active?.controller || empty).getState(),
          presets: [...presets.values()].map(preset => ({ ...preset.metadata })),
          activeSceneId: binding.publishedVersion ? binding.activeSceneId : null,
          activeSceneTitle: binding.activeSceneTitle || '' };
      },
      subscribe(listener) { listeners.add(listener); listener(controller.getState()); return () => listeners.delete(listener); },
      ...Object.fromEntries(['edit', 'save', 'prepareSave', 'discard', 'reload', 'receive', 'reset'].map(method =>
        [method, (...args) => {
          if (!active) throw new Error('请先新建场景。');
          return active.controller[method](...args);
        }])),
    };
    async function exclusive(action) {
      assertCurrent();
      if (busy || active?.controller.getState().saving) throw new Error('场景正在保存，请稍后重试。');
      busy = true;
      try { return await action(); } finally { busy = false; }
    }
    return { id: 'canvas', title: '直播场景', controller,
      setBlindboxPreviewMode,
      setNowPlayingPreviewMode,
      startActualData(emit) {
        const previewData = {};
        const receive = data => {
          Object.assign(previewData, data.previewData);
          emit({ previewData: { ...previewData } });
        };
        const opening = createCanvasDataReader({ url: '/api/opening/config',
          emit: opening => receive({ previewData: { opening } }) });
        const games = createCanvasDataReader({ games: true, url: '/api/games/session',
          emit: session => receive({ previewData: { games: { preview: true, session } } }) });
        const subscriptions = new Map();
        const sources = { 'heart-box-collection': subscribeHeartBoxPreview, 'gift-sprint': subscribeGiftSprintPreview, wheel: subscribeWheelPreview,
          blindbox: subscribeBlindboxPreviewSource,
          interactions: subscribeInteractionPreview,
          'now-playing': subscribeNowPlayingPreview,
          songlist(emitRevision) {
            const publish = revision => emitRevision({ revision });
            publish(stateService.songInvalidationVersion);
            return eventBus.on(Events.SONG_LIBRARY_CHANGED, publish);
          },
        };
        // The dashboard keeps its last snapshot across a disconnect. Wait for the new connection's snapshot before reusing it.
        let currentDashboard = !stateService.hasConnected || stateService.hasConnectionSnapshot;
        let attached = false;
        let types;
        function updateReaders() {
          opening.setActive(attached && types.has('opening'));
          games.setActive(attached && types.has('games'));
          for (const [type, subscribe] of Object.entries(sources)) {
            const stop = subscriptions.get(type);
            const visible = attached && currentDashboard && !stateService.shuttingDown && types.has(type);
            if (visible && !stop) {
              subscriptions.set(type, subscribe(value => receive({ previewData: { [type]: value } })));
            } else if (!visible && stop) {
              stop();
              subscriptions.delete(type);
              receive({ previewData: { [type]: null } });
            }
          }
        }
        const stopTypes = controller.subscribe(({ draft }) => {
          types = new Set(draft.document.items.filter(item => item.visible !== false).map(item => item.type));
          updateReaders();
        });
        const stopDisconnect = eventBus.on('ws:disconnected', () => { currentDashboard = false; updateReaders(); });
        const stopConnect = eventBus.on(Events.STATE_LOADED, ({ isConnectionSnapshot }) => {
          if (isConnectionSnapshot && !currentDashboard) { currentDashboard = true; updateReaders(); }
        });
        const stopShutdown = eventBus.on('app:shutdown', updateReaders);
        const stopWishes = startGiftWishesCanvasData(controller, receive);
        const stopGiftMotion = startGiftMotionCanvasData(controller, receive);
        const stopRankings = startLiveRankingsCanvasData(controller, receive);
        const stopFavorites = danmakuStyleFavorites.subscribe(state => receive({ previewData: { danmakuStyleFavorites: state } }));
        function setActive(value) {
          if (attached === value) return;
          attached = value;
          updateReaders();
          stopRankings.setActive(value);
        }
        return Object.assign(() => {
          stopTypes(); opening.setActive(false); games.setActive(false);
          stopDisconnect(); stopConnect(); stopShutdown();
          for (const stop of subscriptions.values()) stop();
          subscriptions.clear();
          stopWishes(); stopGiftMotion(); stopRankings(); stopFavorites();
        }, { setActive });
      },
      getComponentSize: (...args) => active?.getComponentSize(...args),
      favorite(change) { assertCurrent(); return danmakuStyleFavorites.set(change); },
      source: selection => {
        if (!active) throw new Error('请先新建场景并保存应用。');
        return active.source(selection);
      },
      publish: () => exclusive(() => {
        if (!active) throw new Error('请先新建场景。');
        return active.publish();
      }),
      preset: input => exclusive(async () => {
        if (input?.action === 'refresh') {
          const records = await request('list'); assertCurrent();
          for (const record of records) if (!presets.has(record.document.id)) retain(record);
          active ||= presets.values().next().value;
        } else if (input?.action === 'select') {
          const next = presets.get(input.id);
          if (!next) throw new Error('场景不存在，请重新打开画布。');
          active = next;
        } else if (input?.action === 'create') {
          const original = controller.getState().draft.document;
          const created = await request('create', { title: input.title, canvas: original.canvas });
          assertCurrent();
          const next = retain(created);
          if (input.duplicate) {
            const items = original.items.map(item => {
              const component = components.find(entry => entry.id === item.type);
              const draft = component?.controller.getState().draft;
              return { ...item, id: crypto.randomUUID(), appearance: item.appearance.mode === 'shared'
                ? { mode: 'independent', config: component.projectConfig?.(draft) || draft } : item.appearance };
            });
            next.controller.edit({ document: { ...created.document, items } });
          }
          active = next;
        } else if (input?.action === 'delete') {
          const id = active?.controller.getState().draft.document.id;
          if (!id) throw new Error('暂无可删除的场景。');
          if (input.id !== id) throw new Error('当前场景已变化，请重新选择后删除。');
          await active.delete();
          active.unsubscribe();
          presets.delete(id);
          active = presets.get(binding.activeSceneId) || presets.values().next().value;
        } else throw new Error('不支持的场景操作。');
        notify();
        return { id: active?.controller.getState().draft.document.id || null };
      }),
    };
  })().catch((error) => {
    if (cached === entry) cached = null;
    throw error;
  });
  return entry.promise;
}
