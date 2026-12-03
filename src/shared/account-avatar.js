'use strict';

const { ACCOUNT_AVATAR_PRESETS, isAccountAvatar } = require('../../public/js/shared/account-avatar.js');

function isAccountAvatarUpload(value) {
  return isAccountAvatar(value) && !Object.hasOwn(ACCOUNT_AVATAR_PRESETS, value);
}

module.exports = { isAccountAvatar, isAccountAvatarUpload };
