'use strict';

import { createPixelOpening } from './opening-pixel.js';
import { BUNNY_OPENING_DEFAULTS, MOONLIT_OPENING_DEFAULTS, resolveOpeningAppearance } from '../shared/opening-appearance.js';
import { OPENING_DEFAULTS } from '../shared/opening-settings.js';
import { createMoonFanOpening } from './opening-moon-fan.js';
import { createMediaEventPlayer } from './component-media.js';
import { createComponentPreviewClient, isComponentPreview } from './component-preview-client.js';
import { createOverlaySocket } from './socket-client.js';

const DEFAULTS = OPENING_DEFAULTS;
const ACCESS_REVOKED = Symbol('opening-access-revoked');
const RENDER_FIELDS = [...Object.keys(DEFAULTS), ...Object.keys(BUNNY_OPENING_DEFAULTS)];

const MAX_LENGTHS = Object.freeze({
  title: 20,
  subtitle: 40,
  name: 32,
  footer: 48,
});
const QUALITY_LIMITS = Object.freeze({
  high: Object.freeze({ notes: 6, particles: 24, eq: 56 }),
  normal: Object.freeze({ notes: 4, particles: 12, eq: 40 }),
  low: Object.freeze({ notes: 0, particles: 0, eq: 0 }),
});
const TRACK_MOTION_VALUES = new Set(['heart', 'barber', 'progress']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/gu;
const NOTE_GLYPHS = ['♪', '♫', '♩', '♬', '♪', '♫'];
const NOTE_DURATIONS = [7, 9, 11, 13];

function cleanText(value, maxLength) {
  return Array.from(
    String(value ?? '')
      .replace(CONTROL_CHARS, '')
      .trim(),
  )
    .slice(0, maxLength)
    .join('');
}

function parseBoolean(value, fallback) {
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  return fallback;
}

function parseVolume(value, fallback = DEFAULTS.volume) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : fallback;
}

function normalizeFooter(value) {
  const footer = cleanText(value, MAX_LENGTHS.footer);
  return footer && footer !== 'SINGING LIVE' ? footer : DEFAULTS.footer;
}

function normalizeTrackMotion(value) {
  const candidate = String(value ?? '').trim();
  return TRACK_MOTION_VALUES.has(candidate) ? candidate : DEFAULTS.trackMotion;
}

function normalizeStyle(value) {
  return ['pixel-cassette', 'moonlit-fan', 'bunny-loading'].includes(value) ? value : DEFAULTS.style;
}

function parseConfig(search = typeof location === 'undefined' ? '' : location.search) {
  const params = new URLSearchParams(search);
  const quality = params.get('quality');
  const audio = params.get('audio');
  const title = cleanText(params.get('title'), MAX_LENGTHS.title);
  const subtitle = cleanText(params.get('subtitle'), MAX_LENGTHS.subtitle);
  const name = cleanText(params.get('name'), MAX_LENGTHS.name);
  return {
    enabled: parseBoolean(params.get('enabled'), DEFAULTS.enabled),
    style: normalizeStyle(params.get('style')),
    title: title || DEFAULTS.title,
    subtitle: subtitle || DEFAULTS.subtitle,
    name,
    footer: normalizeFooter(params.get('footer')),
    quality: Object.hasOwn(QUALITY_LIMITS, quality) ? quality : DEFAULTS.quality,
    trackMotion: normalizeTrackMotion(params.get('trackMotion')),
    showNotes: parseBoolean(params.get('showNotes'), DEFAULTS.showNotes),
    showEq: parseBoolean(params.get('showEq'), DEFAULTS.showEq),
    audio: audio === 'browser' || audio === 'none' ? audio : DEFAULTS.audio,
    volume: parseVolume(params.get('volume'), DEFAULTS.volume),
    audioUrl: DEFAULTS.audioUrl,
    audioName: DEFAULTS.audioName,
    debug: parseBoolean(params.get('debug'), DEFAULTS.debug),
  };
}

function titleSizeForLength(length) {
  const safeLength = Math.max(1, Number(length) || 1);
  return Math.max(3.4, Math.min(5.4, 39 / Math.max(safeLength, 7)));
}

function setText(id, value) {
  const element = document.getElementById(id);
  if (element && element.textContent !== value) element.textContent = value;
}

function createNodes(config) {
  const notes = document.getElementById('openingNotes');
  const particles = document.getElementById('openingParticles');
  const eq = document.getElementById('openingEq');
  notes?.replaceChildren();
  particles?.replaceChildren();
  eq?.replaceChildren();
  const limits = QUALITY_LIMITS[config.quality];

  for (let index = 0; index < limits.notes; index += 1) {
    const note = document.createElement('span');
    note.textContent = NOTE_GLYPHS[index % NOTE_GLYPHS.length];
    note.style.setProperty('--note-x', `${16 + ((index * 17) % 72)}%`);
    note.style.setProperty('--note-y', `${18 + ((index * 23) % 57)}%`);
    note.style.setProperty('--note-delay', `${-(index * 1.1)}s`);
    note.style.setProperty('--note-duration', `${NOTE_DURATIONS[index % NOTE_DURATIONS.length]}s`);
    note.style.setProperty('--note-drift', `${index % 2 ? -0.83 : 0.83}cqw`);
    note.style.setProperty('--note-rotation', `${index % 2 ? -8 : 8}deg`);
    notes?.append(note);
  }

  for (let index = 0; index < limits.particles; index += 1) {
    const particle = document.createElement('span');
    particle.style.setProperty('--particle-x', `${8 + ((index * 29) % 84)}%`);
    particle.style.setProperty('--particle-y', `${12 + ((index * 31) % 72)}%`);
    particle.style.setProperty('--particle-size', `${0.1 + (index % 3) * 0.05}cqw`);
    particle.style.setProperty('--particle-delay', `${-(index % 9)}s`);
    particle.style.setProperty('--particle-duration', `${6 + (index % 5)}s`);
    particles?.append(particle);
  }

  for (let index = 0; index < limits.eq; index += 1) {
    const bar = document.createElement('span');
    const envelope = Math.sin((index / (limits.eq - 1)) * Math.PI);
    bar.style.setProperty('--eq-height', `${0.14 + envelope * (0.3 + 0.48 * Math.sin(index * 1.7) ** 2)}`);
    bar.style.setProperty('--eq-duration', `${2.4 + (index % 5) * 0.34}s`);
    bar.style.setProperty('--eq-delay', `${-(index * 0.22)}s`);
    eq?.append(bar);
  }
}

function createOpeningRuntime() {
  const stage = document.getElementById('openingStage');
  const audio = document.getElementById('openingAudio');
  const debug = document.getElementById('openingDebug');
  const trackSvg = document.getElementById('openingTrackSvg');
  const viewport = document.querySelector('.opening-viewport');
  const nameRow = document.getElementById('openingNameRow');
  const avatar = document.getElementById('openingAvatar');
  const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  let config = null;
  let disposed = false;
  let pixel = null;
  let moonFan = null;
  let bunny = null;
  let bunnyModule = null;
  let createBunny = null;
  let playbackActive = true;

  const updateMotion = () => {
    if (!config) return;
    const paused = !config.enabled || document.hidden;
    stage.classList.toggle('is-paused', paused);
    stage.classList.toggle('is-reduced-motion', Boolean(reducedMotion?.matches));
    if (config.style === 'pixel-cassette' && !pixel) {
      pixel = createPixelOpening(document.getElementById('openingPixel'));
    }
    pixel?.update({
      ...config,
      active: config.enabled && config.style === 'pixel-cassette',
      paused,
      reducedMotion: Boolean(reducedMotion?.matches),
    });
    if (config.style === 'moonlit-fan' && !moonFan) {
      moonFan = createMoonFanOpening(document.getElementById('openingMoonFan'));
    }
    moonFan?.update({
      ...config,
      active: config.enabled && config.style === 'moonlit-fan',
      paused,
      reducedMotion: Boolean(reducedMotion?.matches),
    });
    if (config.enabled && config.style === 'bunny-loading') {
      if (createBunny) {
        bunny ??= createBunny(stage);
        bunny.update(config, paused || !playbackActive || reducedMotion?.matches);
      } else {
        bunnyModule ??= import('./opening-bunny.js').then(module => {
          if (disposed) return;
          createBunny = module.createBunnyOpening;
          updateMotion();
        }, error => console.warn('[opening-overlay] bunny stage unavailable', error));
      }
    } else if (bunny) {
      bunny.dispose();
      bunny = null;
    }
    if (paused || config.style !== 'classic' || reducedMotion?.matches || config.quality === 'low') {
      trackSvg?.pauseAnimations?.();
    } else {
      trackSvg?.unpauseAnimations?.();
    }
  };
  const updateAudio = () => {
    if (!audio) return;
    const audioUrl = config.enabled && config.audio === 'browser' ? safeAudioUrl(config.audioUrl) : '';
    audio.volume = parseVolume(config.volume);
    if ((audio.getAttribute('src') || '') === audioUrl) return;
    if (debug) debug.hidden = true;
    if (!audioUrl) {
      audio.pause();
      audio.currentTime = 0;
      audio.removeAttribute('src');
      audio.load();
      return;
    }
    audio.src = audioUrl;
    audio.load();
    audio.play().catch((error) => {
      if (disposed || audio.getAttribute('src') !== audioUrl) return;
      console.warn('[opening-overlay] audio playback unavailable', error);
      if (config.debug && debug) {
        debug.hidden = false;
        debug.textContent = '网页音频未自动播放，画面已继续运行';
      }
    });
  };

  document.addEventListener('visibilitychange', updateMotion);
  reducedMotion?.addEventListener?.('change', updateMotion);

  return {
    apply(nextConfig, active = true) {
      if (disposed || (config && playbackActive === active && RENDER_FIELDS.every(key => config[key] === nextConfig[key]))) return;
      playbackActive = active;
      const previous = config;
      config = nextConfig;
      setText('openingTitle', config.title);
      setText('openingSubtitle', config.subtitle);
      setText('openingName', config.name);
      setText('openingFooter', config.footer);
      stage.style.setProperty('--opening-title-size', `${titleSizeForLength(Array.from(config.title).length)}cqw`);
      stage.dataset.trackMotion = config.trackMotion;
      stage.dataset.style = config.style;
      if (previous?.quality !== config.quality) {
        if (previous) stage.classList.remove(`quality-${previous.quality}`);
        stage.classList.add(`quality-${config.quality}`);
        createNodes(config);
      }
      stage.classList.toggle('show-notes', config.showNotes);
      stage.classList.toggle('show-eq', config.showEq);
      stage.classList.toggle('is-disabled', !config.enabled);
      viewport?.classList.toggle('opening-disabled', !config.enabled);
      document.documentElement.classList.toggle('opening-disabled', !config.enabled);
      document.body.classList.toggle('opening-disabled', !config.enabled);
      if (nameRow) nameRow.hidden = config.name.length === 0;
      const characterUrl = config.style === 'bunny-loading' ? '' : safeCharacterUrl(config.characterUrl);
      stage.classList.toggle('no-character', !characterUrl);
      if (avatar && (avatar.getAttribute('src') || '') !== characterUrl) {
        avatar.hidden = !characterUrl;
        if (characterUrl) avatar.src = characterUrl;
        else avatar.removeAttribute('src');
      }
      if (config.enabled && (!previous?.enabled || previous.style !== config.style || previous.trackMotion !== config.trackMotion)) {
        trackSvg?.setCurrentTime?.(0);
      }
      updateMotion();
      updateAudio();
    },
    dispose() {
      disposed = true;
      document.removeEventListener('visibilitychange', updateMotion);
      reducedMotion?.removeEventListener?.('change', updateMotion);
      trackSvg?.pauseAnimations?.();
      pixel?.dispose();
      moonFan?.dispose();
      bunny?.dispose();
      if (audio) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
    },
  };
}

function safeAudioUrl(value) {
  const candidate = String(value || '');
  if (candidate === DEFAULTS.audioUrl || candidate.startsWith('/opening-media/')) return candidate;
  return DEFAULTS.audioUrl;
}

function safeCharacterUrl(value) {
  const candidate = String(value || '');
  if (candidate === DEFAULTS.characterUrl || candidate.startsWith('/opening-character/')) return candidate;
  return DEFAULTS.characterUrl;
}

async function loadSavedConfig(signal) {
  try {
    const response = await fetch('/api/opening/config', { cache: 'no-store', signal });
    if ([401, 403, 423].includes(response.status)) return ACCESS_REVOKED;
    if (!response.ok) return null;
    const payload = await response.json();
    return payload && payload.ok && payload.data ? payload.data : null;
  } catch (_) {
    return null;
  }
}

function mergeConfig(
  remote,
  query,
  params = new URLSearchParams(typeof location === 'undefined' ? '' : location.search),
  appearance = {},
) {
  const source = resolveOpeningAppearance(remote,
    params.has('style') ? { ...appearance, style: normalizeStyle(query.style) } : appearance);
  const style = normalizeStyle(source.style);
  const defaults = style === 'moonlit-fan' ? { ...DEFAULTS, ...MOONLIT_OPENING_DEFAULTS } : DEFAULTS;
  const textWithDefault = (key) => style === 'moonlit-fan' && typeof source[key] === 'string'
    ? cleanText(source[key], MAX_LENGTHS[key]) : cleanText(source[key], MAX_LENGTHS[key]) || defaults[key];
  const merged = { ...DEFAULTS, ...(style === 'bunny-loading' ? BUNNY_OPENING_DEFAULTS : {}), ...source, ...query };
  if (!params.has('enabled')) merged.enabled = Boolean(source.enabled ?? DEFAULTS.enabled);
  merged.style = style;
  if (!params.has('title')) merged.title = textWithDefault('title');
  if (!params.has('subtitle')) merged.subtitle = textWithDefault('subtitle');
  if (!params.has('name')) merged.name = cleanText(source.name, MAX_LENGTHS.name);
  if (!params.has('footer')) merged.footer = style === 'moonlit-fan'
    ? textWithDefault('footer') : normalizeFooter(source.footer);
  if (!params.has('quality'))
    merged.quality = Object.hasOwn(QUALITY_LIMITS, source.quality) ? source.quality : DEFAULTS.quality;
  merged.trackMotion = normalizeTrackMotion(params.has('trackMotion') ? query.trackMotion : source.trackMotion);
  if (style === 'moonlit-fan') {
    if (!params.has('showNotes')) merged.showNotes = source.showNotes !== false;
    if (!params.has('showEq')) merged.showEq = source.showEq !== false;
  } else {
    merged.showNotes = true;
    merged.showEq = true;
  }
  if (!params.has('audio')) merged.audio = source.audio === 'none' ? 'none' : DEFAULTS.audio;
  if (!params.has('volume')) merged.volume = parseVolume(source.volume);
  merged.audioUrl = safeAudioUrl(source.audioUrl || DEFAULTS.audioUrl);
  merged.audioName = cleanText(source.audioName, 160) || DEFAULTS.audioName;
  merged.characterUrl = safeCharacterUrl(source.characterUrl || DEFAULTS.characterUrl);
  merged.pixelCharacterUrl = safeCharacterUrl(source.pixelCharacterUrl || DEFAULTS.pixelCharacterUrl);
  return merged;
}

function initOpeningOverlay() {
  let runtime = createOpeningRuntime();
  if (isComponentPreview()) {
    let appearance = {};
    let data = null;
    let mediaPlayer = null;
    let enabled = false;
    let replayTimer = null;
    let mediaGeneration = 0;
    let playbackActive = true;
    const stopMedia = () => {
      mediaGeneration += 1;
      window.clearTimeout(replayTimer);
      mediaPlayer?.stop();
      enabled = false;
    };
    const playMedia = async () => {
      const player = mediaPlayer;
      const generation = mediaGeneration;
      try { await player.ready(); } catch { return; } // Preparation reports the resource error to the parent.
      if (generation !== mediaGeneration || !enabled) return;
      await player.play({ userName: data.name || '' });
      if (generation === mediaGeneration && enabled && data?.preview) replayTimer = window.setTimeout(playMedia, 1000);
    };
    const render = () => {
      if (appearance.mediaStyle) {
        runtime.apply({ ...DEFAULTS, enabled: false });
        if (data?.preview) mediaPlayer.setMuted(data.previewMuted === true);
        if (!data?.enabled) stopMedia();
        else if (!enabled) { enabled = true; void playMedia(); }
      } else runtime.apply(mergeConfig(data, parseConfig(''), new URLSearchParams(), appearance), playbackActive);
    };
    createComponentPreviewClient({
      onConfig: (config) => {
        stopMedia();
        if (appearance.resourceStyle?.id !== config?.resourceStyle?.id) {
          runtime.dispose(); runtime = createOpeningRuntime();
        }
        appearance = config || {}; mediaPlayer?.dispose();
        mediaPlayer = appearance.mediaStyle ? createMediaEventPlayer(appearance.mediaStyle) : null;
        render();
        return mediaPlayer?.ready();
      },
      onData: (config) => { data = config; render(); },
      onPlaybackActive: (active) => {
        playbackActive = active;
        if (!appearance.mediaStyle) render();
      },
      onDispose: () => { stopMedia(); mediaPlayer?.dispose(); runtime.dispose(); },
    });
    return;
  }
  const queryConfig = parseConfig();
  let remoteConfig = null;
  let previewConfig = null;
  let pollTimer = null;
  let controller = null;
  let stopped = false;
  let visible = false;
  let misses = 0;

  const render = () => {
    if (!visible && !previewConfig) {
      runtime.apply({ ...DEFAULTS, name: '', title: '', subtitle: '', audio: 'none', enabled: false });
      return;
    }
    runtime.apply(previewConfig
      ? mergeConfig({ ...remoteConfig, ...previewConfig }, queryConfig, new URLSearchParams())
      : mergeConfig(remoteConfig, queryConfig));
  };
  // The independent browser source polls settings. Its scoped socket delivers
  // account shutdown immediately, including while audio is playing between polls.
  const lifecycle = window.parent === window && typeof globalThis.WebSocket === 'function'
    ? createOverlaySocket({ onWorkspaceEnd() {
      stopped = true;
      window.clearTimeout(pollTimer);
      controller?.abort();
      visible = false;
      remoteConfig = null;
      render();
    } }) : null;
  lifecycle?.start();

  const refreshConfig = async () => {
    if (stopped || previewConfig) return;
    controller = new AbortController();
    const request = controller;
    const timeout = window.setTimeout(() => request.abort(), 5000);
    try {
      const saved = await loadSavedConfig(request.signal);
      if (!stopped) {
        if (saved === ACCESS_REVOKED || (!saved && ++misses >= 2)) {
          remoteConfig = null;
          visible = false;
        } else if (saved && !request.signal.aborted) {
          remoteConfig = saved;
          visible = true;
          misses = 0;
        }
        render();
      }
    } finally {
      window.clearTimeout(timeout);
      controller = null;
      if (!stopped && !previewConfig) pollTimer = window.setTimeout(refreshConfig, 1000);
    }
  };

  const receivePreview = (event) => {
    if (
      window.parent === window ||
      event.source !== window.parent ||
      event.origin !== new URL(location.href).origin
    )
      return;
    if (event.data?.type === 'lira:opening-preview-config') {
      if (!event.data.config || typeof event.data.config !== 'object' || Array.isArray(event.data.config)) return;
      previewConfig = event.data.config;
    } else if (event.data?.type === 'lira:opening-preview-volume') {
      previewConfig = {
        ...(previewConfig || mergeConfig(remoteConfig, queryConfig)),
        volume: parseVolume(event.data.volume),
      };
    } else return;
    window.clearTimeout(pollTimer);
    render();
  };
  window.addEventListener('message', receivePreview);
  window.addEventListener(
    'pagehide',
    () => {
      stopped = true;
      lifecycle?.dispose();
      window.clearTimeout(pollTimer);
      controller?.abort();
      window.removeEventListener('message', receivePreview);
      runtime.dispose();
    },
    { once: true },
  );
  void refreshConfig();
}

if (typeof document !== 'undefined') initOpeningOverlay();

export {
  DEFAULTS,
  MAX_LENGTHS,
  QUALITY_LIMITS,
  TRACK_MOTION_VALUES,
  cleanText,
  normalizeFooter,
  normalizeTrackMotion,
  parseConfig,
  titleSizeForLength,
  parseVolume,
  safeAudioUrl,
  safeCharacterUrl,
  mergeConfig,
};
