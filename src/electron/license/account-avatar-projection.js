'use strict';

const { DEFAULT_ACCOUNT_AVATAR, isAccountAvatar } = require('../../../public/js/shared/account-avatar.js');

function displayAccountAvatar(value) {
  return isAccountAvatar(value) ? value : DEFAULT_ACCOUNT_AVATAR;
}

function createAccountAvatarProjection({ owner, getAuthorizedIdentity, isShuttingDown, registry, onError }) {
  function isOwnerAuthorized() {
    if (!owner) return false;
    const current = getAuthorizedIdentity();
    return current?.origin === owner.origin && current.streamerId === owner.streamerId;
  }

  return readAvatar => {
    if (isShuttingDown?.() || !isOwnerAuthorized()) return;
    try {
      registry.projectActiveAvatar(owner, readAvatar, isOwnerAuthorized);
    } catch {
      onError();
      return false;
    }
  };
}

module.exports = { createAccountAvatarProjection, displayAccountAvatar };
