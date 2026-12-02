function preparationErrorMessage(code) {
  if (code === 'LICENSE_REQUIRED' || code === 'LICENSE_NOT_AUTHORIZED')
    return '设备授权需要重新验证，请点「返回登录」。';
  if (code === 'NETWORK_UNAVAILABLE')
    return '设备授权已通过。未能联网获取礼物目录，请检查网络后点「重试」。';
  if (code === 'REQUEST_TIMEOUT' || code === 'HTTP_408')
    return '设备授权已通过。获取礼物目录超时，请点「重试」。';
  if (code === 'HTTP_429' || code === 'RATE_LIMITED' || /^HTTP_5\d\d$/.test(code))
    return '直播数据服务暂时繁忙，请稍后点「重试」。';
  if (code === 'REMOTE_CATALOG_NOT_READY' || code === 'REMOTE_CATALOG_EMPTY')
    return '服务端尚未提供可用的礼物目录，请稍后点「重试」。';
  if (code === 'REMOTE_CATALOG_SCHEMA_UNSUPPORTED')
    return '当前版本的 LIRA 无法读取礼物目录，请联系管理员。';
  if (code === 'RESPONSE_TOO_LARGE' || code === 'REMOTE_CATALOG_TOO_LARGE')
    return '礼物目录超出客户端可读取的大小，请联系管理员检查目录。';
  if (['CATALOG_INVALID', 'REMOTE_CATALOG_INVALID', 'REMOTE_CATALOG_GIFT_INVALID', 'REMOTE_CATALOG_DUPLICATE_GIFT',
    'REMOTE_CATALOG_BLIND_BOXES_INVALID', 'REMOTE_CATALOG_VERSION_MISSING'].includes(code))
    return '收到的礼物目录数据异常，请联系管理员检查目录后重试。';
  if (code === 'REMOTE_CATALOG_NOT_MODIFIED_WITHOUT_CACHE')
    return '本机缺少完整的礼物目录，服务端未返回新目录。请重试，若仍失败请联系管理员。';
  if (code === 'REMOTE_CATALOG_IMAGE_BASE_INVALID')
    return '礼物图片的服务地址无效，请联系管理员检查配置。';
  if (['REMOTE_CATALOG_CACHE_WRITE_FAILED', 'ENOSPC', 'EACCES', 'EPERM'].includes(code))
    return '本机未能保存直播数据，请检查磁盘空间和数据目录的写入权限后重试。';
  return '直播数据准备失败，请点「重试」。如果仍然失败，请联系管理员。';
}

export function createLicensePreparation({ api, onBack }) {
  const get = id => document.getElementById(id);
  const card = get('giftCatalogInitializationCard');
  const heading = get('giftCatalogInitializationHeading');
  const status = get('giftCatalogInitializationStatus');
  const retryButton = get('giftCatalogInitializationRetryBtn');
  const backButton = get('giftCatalogInitializationBackBtn');
  let accountName = '';
  let active = false;
  let retrying = false;
  let revision = 0;

  function render(snapshot = {}) {
    if (!active) return;
    const state = snapshot.ok === false && snapshot.status !== 'ready' ? 'error' : snapshot.status;
    const failed = state === 'error';
    const ready = state === 'ready';
    const value = Number(snapshot.percent);
    const percent = Number.isSafeInteger(value) ? Math.min(100, Math.max(0, value)) : 0;
    get('giftCatalogInitializationProgress').value = percent;
    get('giftCatalogInitializationPercent').textContent = `${percent}%`;
    retryButton.hidden = backButton.hidden = !failed;
    retryButton.disabled = !failed || retrying;
    card.setAttribute('aria-busy', String(!ready && !failed));
    heading.textContent = failed ? '准备未完成' : ready ? '准备完成，正在进入 LIRA'
      : accountName ? `正在准备「${accountName}」的直播数据` : '正在为你准备直播工具';
    status.hidden = !failed;
    status.className = 'license-status license-initialization-status error';
    status.textContent = failed ? preparationErrorMessage(snapshot.error) : '';
  }

  async function read(method) {
    const request = ++revision;
    try {
      const result = await api[method]();
      if (request === revision) render(result);
    } catch {
      if (request === revision) render({ status: 'error' });
    }
  }

  function show(name) {
    if (active && accountName === name) return;
    accountName = name;
    active = true;
    card.hidden = false;
    render({ status: 'running' });
    void read('getGiftCatalogState');
  }

  function hide() {
    active = false;
    retrying = false;
    revision++;
    card.hidden = true;
  }

  async function retry() {
    if (retrying || !api?.retryGiftCatalog) return;
    active = true;
    card.hidden = false;
    retrying = true;
    render({ status: 'running' });
    await read('retryGiftCatalog');
    retrying = false;
    retryButton.disabled = retryButton.hidden;
  }

  retryButton.addEventListener('click', retry);
  backButton.addEventListener('click', onBack);
  const unsubscribe = api?.onGiftCatalogStateChanged?.(snapshot => {
    revision++;
    render(snapshot);
  });
  return { show, hide, retry, dispose: unsubscribe };
}
