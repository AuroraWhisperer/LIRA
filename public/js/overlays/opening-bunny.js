import { drawBunnyStage } from './opening-bunny-stage.js';
import { BUNNY_FPS, BUNNY_LOOP_SECONDS, bunnyPetFrame } from './opening-bunny-track.js';

const UPLOAD = /^\/opening-character\/[\w-][\w.-]*\.(?:apng|png|jpe?g|gif|webp|avif|mp4|m4v|webm)$/i;
const VIDEO = /\.(mp4|m4v|webm)$/i;
const PETS = ['rabbit', 'cat', 'dog'];

function uploaded(url) {
  return typeof url === 'string' && UPLOAD.test(url) ? url : '';
}

// Animated uploads use the browser's image player. Show a still in its place
// while paused, including when the image finishes loading in a staged scene.
function setImagePaused(image, paused) {
  const still = image.nextElementSibling;
  image.onload = null;
  if (!paused) {
    still?.remove();
    image.style.display = '';
  } else if (!image.complete) {
    image.onload = () => setImagePaused(image, true);
  } else if (!still && image.naturalWidth) {
    const poster = document.createElement('canvas');
    const scale = Math.min(1, 1920 / image.naturalWidth, 1080 / image.naturalHeight);
    poster.width = Math.max(1, Math.round(image.naturalWidth * scale));
    poster.height = Math.max(1, Math.round(image.naturalHeight * scale));
    poster.getContext('2d').drawImage(image, 0, 0, poster.width, poster.height);
    image.after(poster);
    image.style.display = 'none';
  }
}

function release(media) {
  if (!media) return;
  if (media.tagName === 'VIDEO') media.pause();
  else {
    media.onload = null;
    media.nextElementSibling?.remove();
  }
  media.removeAttribute('src');
  if (media.tagName === 'VIDEO') media.load();
  media.remove();
}

function setSlot(slot, url) {
  const previous = slot.firstElementChild;
  if ((previous?.getAttribute('src') || '') === url) return;
  release(previous);
  if (!url) return;
  const media = document.createElement(VIDEO.test(url) ? 'video' : 'img');
  if (media.tagName === 'VIDEO') {
    media.muted = true;
    media.playsInline = true;
    media.loop = true;
    media.preload = 'auto';
  } else {
    media.alt = '';
  }
  media.src = url;
  slot.append(media);
}

export function createBunnyOpening(stage) {
  const layer = document.createElement('div');
  layer.className = 'opening-bunny';
  layer.setAttribute('role', 'img');
  layer.setAttribute('aria-label', '兔耳开播等待动画，宠物随进度条移动');
  layer.innerHTML = `
    <canvas class="opening-bunny-stage" width="1920" height="1080"></canvas>
    <div class="opening-bunny-logo"></div>
    <div class="opening-bunny-pet"></div>
    <svg width="0" height="0" aria-hidden="true">
      <defs><filter id="opening-bunny-green" x="0%" y="0%" width="100%" height="100%" color-interpolation-filters="sRGB">
        <feColorMatrix type="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  2.4 -4.8 2.4 1 0"/>
        <feComposite in2="SourceGraphic" operator="in"/>
      </filter></defs>
    </svg>`;
  stage.append(layer);
  const ctx = layer.querySelector('canvas').getContext('2d', { alpha: false });
  const logo = layer.querySelector('.opening-bunny-logo');
  const pet = layer.querySelector('.opening-bunny-pet');
  let request = null;
  let startedAt = 0;
  let elapsedMs = 0;
  let lastFrame = -1;

  function paint() {
    const frame = Math.floor(elapsedMs * BUNNY_FPS / 1000);
    if (frame === lastFrame) return;
    lastFrame = frame;
    const seconds = frame / BUNNY_FPS;
    drawBunnyStage(ctx, seconds);
    const [x, y, width, height, angle] = bunnyPetFrame(seconds);
    pet.style.left = `${x / 1920 * 100}%`;
    pet.style.top = `${y / 1080 * 100}%`;
    pet.style.width = `${width / 1920 * 100}%`;
    pet.style.height = `${height / 1080 * 100}%`;
    pet.style.transform = `translate(-50%, -50%) rotate(${angle}deg)`;
  }
  function tick(now) {
    elapsedMs = Math.max(0, now - startedAt) % (BUNNY_LOOP_SECONDS * 1000);
    paint();
    request = requestAnimationFrame(tick);
  }
  function cancelFrame() {
    if (request === null) return;
    cancelAnimationFrame(request);
    request = null;
  }

  return {
    update(config, paused) {
      const petName = PETS.includes(config.bunnyPet) ? config.bunnyPet : 'rabbit';
      setSlot(pet, config.bunnyPet === 'custom' ? uploaded(config.bunnyPetUrl) : `/img/overlays/opening-bunny/${petName}.webp`);
      setSlot(logo, config.bunnyLogo === 'custom' ? uploaded(config.bunnyLogoUrl) : '');
      pet.toggleAttribute('data-original-rabbit', config.bunnyPet !== 'custom' && petName === 'rabbit');
      pet.classList.toggle('is-green-keyed', config.bunnyPet === 'custom' && config.bunnyPetGreen === true);
      logo.classList.toggle('is-green-keyed', config.bunnyLogo === 'custom' && config.bunnyLogoGreen === true);
      logo.style.left = `${config.bunnyLogoX}%`;
      logo.style.top = `${config.bunnyLogoY}%`;
      logo.style.width = `${config.bunnyLogoScale / 2}%`;
      logo.style.transform = `translate(-50%, -50%) rotate(${Number(config.bunnyLogoAngle)}deg)`;
      for (const media of layer.querySelectorAll('video, img[src^="/opening-character/"]')) {
        if (media.tagName === 'IMG') setImagePaused(media, paused);
        else if (paused) media.pause();
        else if (media.paused) void media.play().catch(() => {});
      }
      paint();
      if (paused) cancelFrame();
      else if (request === null) {
        startedAt = performance.now() - elapsedMs;
        request = requestAnimationFrame(tick);
      }
    },
    dispose() {
      cancelFrame();
      for (const media of layer.querySelectorAll('video, img')) release(media);
      layer.remove();
    },
  };
}
