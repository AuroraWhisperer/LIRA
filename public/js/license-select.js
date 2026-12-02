import { enhanceSelects } from './shared/select-menu.js';
import { ACCOUNT_AVATAR_PRESETS, DEFAULT_ACCOUNT_AVATAR, isAccountAvatar } from './shared/account-avatar.js';

const defaultAvatarSource = `/img/account-avatars/${DEFAULT_ACCOUNT_AVATAR}.webp`;

function createAccountIcon(option) {
  if (!option.value) return null;
  const avatar = isAccountAvatar(option.dataset.accountAvatar) ? option.dataset.accountAvatar : DEFAULT_ACCOUNT_AVATAR;
  const image = document.createElement('img');
  image.className = 'lira-account-select-avatar';
  image.alt = '';
  if (avatar !== DEFAULT_ACCOUNT_AVATAR) image.addEventListener('error', () => {
    option.dataset.accountAvatar = DEFAULT_ACCOUNT_AVATAR;
    image.src = defaultAvatarSource;
  }, { once: true });
  image.src = Object.hasOwn(ACCOUNT_AVATAR_PRESETS, avatar) ? `/img/account-avatars/${avatar}.webp` : avatar;
  return image;
}

enhanceSelects(document.getElementById('licenseAccountSelect'), { createOptionIcon: createAccountIcon });
