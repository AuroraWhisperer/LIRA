import { escapeHtml, escapeAttr } from '../../shared/html-escape.js';
import { bilibiliAvatarSource } from '../../shared/bilibili-avatar.js';
import { getGuardIcon } from '../../shared/bilibili-guard-icons.js';

export const html = escapeHtml;
export const attr = escapeAttr;
import { GUARD_LABELS as levels } from '../../shared/bilibili-guard-labels.js';
export { levels };
export function rosterSkippedMessage(result) {
  if (!result.skipped) return '';
  const reasons = {
    'hidden-identity': 'B 站隐藏了身份，无法识别',
    'invalid-uid': 'B 站未提供有效 UID，无法匹配档案',
    archived: '档案已归档，本次未更新，保留原身份资料',
    suppressed: '已加入黑名单，禁止自动建档或更新',
  };
  const details = (result.skippedDetails || []).map((item) => {
    const person = item.uid
      ? item.name ? `${item.name}（UID ${item.uid}）` : `UID ${item.uid}`
      : item.rank ? `名单第 ${item.rank} 位` : '身份未知的成员';
    return `${person}：${reasons[item.reason] || '未提供跳过原因'}`;
  });
  const missing = result.skipped - details.length;
  if (missing > 0) details.push(`${missing} 位未提供跳过明细，请重新同步查看`);
  return ` 跳过明细：${details.join('；')}。`;
}

export function rosterUpdateNotices(result, prefix = '') {
  const refresh = result.profileRefresh;
  const summary = (result.total
    ? `房间 ${result.roomId}：新增 ${result.created} 份档案，更新 ${result.updated} 份。`
    : `房间 ${result.roomId} 当前没有大航海成员。`) +
    (refresh?.updated ? ` 名单外资料：更新 ${refresh.updated} 份。` : '');
  const notices = [{ message: prefix + summary, type: 'success', duration: 5000 }];
  const skipped = rosterSkippedMessage(result).trim() +
    (refresh?.skipped ? ` 名单外资料有 ${refresh.skipped} 份未应用更新，保留原资料。` : '');
  if (skipped) notices.push({ message: skipped.trim(), type: 'info', duration: 8000 });
  if (refresh?.failed) notices.push({
    message: `名单外资料有 ${refresh.failed} 份暂未查询成功，保留旧资料，可稍后手动同步。`,
    type: 'warning', duration: 8000,
  });
  return notices;
}

const beijingDate = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai' });
export function dateLabel(value) {
  if (!value) return '待补充';
  const date = new Date(value.length === 10 ? `${value}T00:00:00+08:00` : value);
  return Number.isNaN(date.getTime()) ? date.toString() : beijingDate.format(date);
}
export function memberLabel(membership, guardRoster) {
  if (guardRoster) return guardRoster.level ? `在舰 · ${levels[guardRoster.level]}` : '最近同步时未在舰';
  if (membership.status === 'active') return `在舰 · ${levels[membership.level]}`;
  if (membership.status === 'pending') return '大航海待核实';
  if (membership.status === 'expired') return '已到期';
  if (membership.observedLevel) return `曾是${levels[membership.observedLevel]} · 当前状态待确认`;
  return membership.hasHistory ? '曾经上舰 · 当前状态待确认' : '暂无大航海记录';
}
function guardIcon(level) {
  const icon = getGuardIcon(level);
  return icon
    ? `<img class="fan-status" data-guard-icon="${level}" src="${icon}" alt="${levels[level]}" title="${levels[level]}" width="32" height="32" draggable="false">`
    : '';
}
function button(action, label, extra = '') {
  return `<button type="button" data-fan-action="${action}" ${extra}>${label}</button>`;
}
export function renderPeople(profiles, selected, filtered, archived = false, expiry = { badges: [] }) {
  if (!profiles.length && archived)
    return `<div class="fan-empty lira-content-state"><h3 class="lira-content-state-title">${filtered ? '没有找到符合条件的归档档案。' : '暂无已归档档案。'}</h3>
    ${filtered ? button('clear-filter', '清除筛选') : '<p class="fan-muted">归档后的档案会保留在这里，可随时恢复到主列表。</p>'}</div>`;
  if (!profiles.length)
    return `<div class="fan-empty lira-content-state"><h3 class="lira-content-state-title">${filtered ? '没有符合条件的档案' : '暂无粉丝档案'}</h3>
    ${button(filtered ? 'clear-filter' : 'new', filtered ? '清除筛选' : '新建档案')}</div>`;
  const badges = new Map(expiry.badges.map((badge) => [badge.profileId, badge]));
  const observed = badges.size ? new Date(expiry.observedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '';
  return profiles
    .map((p) => {
      const name = p.alias || p.platformName || '未命名档案';
      const platformName = p.alias && p.platformName && p.alias !== p.platformName ? p.platformName : '';
      const badge = !p.archived && badges.get(p.id)?.level === p.currentGuardLevel ? badges.get(p.id) : null;
      const expiryTitle = badge ? `${levels[badge.level]}到期：${badge.days === 0 ? '今日到期' : `剩余${badge.days}天`}。来源：B 站，更新于${observed}（北京时间）。` : '';
      return `<button type="button" class="fan-person ${selected === p.id ? 'is-selected' : ''}" data-fan-id="${attr(p.id)}" aria-pressed="${selected === p.id}">
    <span class="fan-person-copy"><span class="fan-person-line"><span class="fan-person-name"><strong class="fan-name" data-guard-level="${attr(p.currentGuardLevel || '')}" title="${attr(name + (platformName ? `（${platformName}）` : ''))}">${html(name)}${platformName ? `<wbr><span class="fan-person-platform-name">（${html(platformName)}）</span>` : ''}</strong>${p.favorite ? '<span class="fan-favorite-star" role="img" aria-label="特别关注" title="特别关注">★</span>' : ''}</span></span>
    ${p.summary || p.tags?.length ? `<span class="fan-person-summary">${html(p.summary || p.tags.slice(0, 2).join('、'))}</span>` : ''}
    ${p.nextReminder ? `<span class="fan-person-date">${html(p.nextReminder.title)}${p.nextReminder.predicted ? '（预计）' : ''} · ${html(dateLabel(p.nextReminder.date))}</span>` : ''}
    </span>${p.currentGuardLevel ? `<span class="fan-person-badges">${badge ? `<span class="fan-expiry-badge" title="${attr(expiryTitle)}" aria-label="${attr(expiryTitle)}">剩${html(String(badge.days))}天</span>` : ''}${guardIcon(p.currentGuardLevel)}</span>` : ''}
  </button>`;
    })
    .join('');
}

function songSummary(record) {
  const data = record.data;
  const title = `《${data.songName}》${data.artist ? ` · ${data.artist}` : ''}`;
  return `<article class="fan-record fan-song-group"><div class="fan-record-top"><div class="fan-record-copy"><span class="fan-song-title">${html(title)} <span class="fan-song-count" title="累计点歌次数">（${html(String(data.count))} 次）</span></span><span class="fan-muted fan-record-meta fan-song-dates">${data.recentDates.map((date) => `<span>${html(dateLabel(date))}</span>`).join('<span class="fan-song-date-separator" aria-hidden="true">·</span>')}</span></div></div>
    ${data.note ? `<p class="fan-muted">${html(data.note)}</p>` : ''}</article>`;
}

function recordRow(record, actions = '') {
  const data = record.data;
  const title =
    record.kind === 'preference'
      ? `${data.sentiment === 'like' ? '喜欢' : '不喜欢'} ${data.label}`
      : data.body || data.name || data.label;
  return `<article class="fan-record"><div class="fan-record-top"><div class="fan-record-copy"><p class="fan-record-body">${html(title || '')}</p><span class="fan-muted fan-record-meta">${record.kind === 'anniversary' ? `${html(dateLabel(data.date))}${data.annual ? ' · 每年重复' : ''} · 记录于 ` : ''}${html(dateLabel(record.occurredAt))}${data.archived ? ' · 已收起' : ''}${data.pinned ? ' · 置顶' : ''}${data.completed ? ' · 已完成' : ''}</span></div>${button('edit-record', '编辑', `data-record-id="${attr(record.id)}"`)}</div>
    ${data.note || data.reason ? `<p class="fan-muted">${html(data.note || data.reason)}</p>` : ''}${actions}</article>`;
}

function recordHistory(records, label, render = recordRow) {
  return records.length
    ? `<details class="fan-history"><summary>${label}（${records.length}）</summary>${records.map(record => render(record)).join('')}</details>`
    : '';
}

function journal(profile) {
  const notes = profile.records.filter((r) => r.kind === 'note');
  const active = notes
    .filter((r) => !r.data.archived)
    .sort((a, b) => Number(Boolean(b.data.pinned)) - Number(Boolean(a.data.pinned)));
  return (
    (active.map(record => recordRow(record)).join('') ||
      '<div class="fan-empty lira-content-state"><p>还没有手记，点击“记一笔”记录今天聊过的事。</p></div>') +
    recordHistory(
      notes.filter((r) => r.data.archived),
      '已收起的手记',
    )
  );
}

function overview(profile) {
  const pinnedFirst = (a, b) => Number(Boolean(b.data.pinned)) - Number(Boolean(a.data.pinned));
  const topics = profile.records.filter((r) => r.kind === 'topic' && !r.data.archived).sort(pinnedFirst);
  const cautions = profile.records.filter((r) => r.kind === 'caution' && !r.data.archived).sort(pinnedFirst);
  const followups = profile.records.filter((r) => r.kind === 'followup' && !r.data.archived && !r.data.completed).sort(pinnedFirst);
  const anniversaryReminders = new Map((profile.reminders || []).filter(r => r.recordId && r.actionable).map(r => [r.recordId, r]));
  const archived = profile.records.filter(
    (r) => ['topic', 'caution', 'followup', 'anniversary'].includes(r.kind) && (r.data.archived || r.data.completed),
  );
  return `<section class="fan-section"><h4>基本资料</h4>
    <dl class="fan-facts fan-basic-facts"><div><dt>生日</dt><dd>${html(profile.birthday ? `${profile.birthday.monthDay}${profile.birthday.calendar === 'lunar' ? `（农历${profile.birthday.leapMonth ? '闰月' : ''}）` : '（公历）'}` : '待补充')}</dd></div>
    <div><dt>星座</dt><dd>${html(profile.zodiacHint || '未知')}</dd></div><div><dt>MBTI</dt><dd>${html(profile.mbti || '未知')}${profile.mbtiNote ? ` · ${html(profile.mbtiNote)}` : ''}</dd></div>
    ${formerNames(profile)}</dl></section>
    <section class="fan-section"><div class="fan-section-title"><h4>可以聊的话题</h4><div class="fan-actions">${button('new-topic', '添加话题')}${button('new-followup', '记一个约定')}</div></div>${topics.length ? topics.map(record => recordRow(record)).join('') : '<p class="fan-muted">从一次聊天开始记录。</p>'}
    ${profile.nextTopic ? `<p>下次想聊：${html(profile.nextTopic)}</p>` : ''}${followups.length ? `<div class="fan-followups"><h5>待办约定</h5>${followups.map(record => recordRow(record)).join('')}</div>` : ''}</section>
    <section class="fan-section fan-cautions"><details><summary>相处提醒${cautions.length ? ` · ${cautions.length} 条` : ''}</summary><p class="fan-muted">哪些话题不适合提起，仅自己可见。</p>${cautions.map(record => recordRow(record)).join('')}${button('new-caution', '添加相处提醒')}</details></section>
    <section class="fan-section"><h4>个人备注</h4><p class="fan-prose${profile.notes ? '' : ' fan-muted'}">${html(profile.notes || '还没有备注。')}</p></section>
    <section class="fan-section"><div class="fan-section-title"><h4>纪念日</h4>${button('new-anniversary', '添加纪念日')}</div>${profile.records
      .filter((r) => r.kind === 'anniversary' && !r.data.archived)
      .map(record => recordRow(record, reminderActions(anniversaryReminders.get(record.id))))
      .join('')}</section>${recordHistory(archived, '已完成或收起的资料')}`;
}

function formerNames(profile) {
  const selected = profile.formerName || '';
  const others = (profile.formerNames || []).filter(name => name !== selected);
  const primary = selected ? `<span class="fan-name-pill">${html(selected)}</span>` : '<span class="fan-muted">暂无</span>';
  return `<div class="fan-former-names"><dt class="fan-former-heading"><span>曾用名</span><span class="fan-actions">${button('replace-former-name', '替换')}${button('supplement-former-names', '补充', profile.archived || profile.identity?.type !== 'uid' ? 'disabled title="请先绑定 B 站 UID，归档档案需先恢复"' : '')}</span></dt><dd>${others.length
    ? `<details class="fan-former-details"><summary>${primary}<span class="fan-name-count">另 ${others.length} 个</span></summary><div class="fan-name-pills">${others.map(name => `<span class="fan-name-pill">${html(name)}</span>`).join('')}</div></details>`
    : primary}</dd></div>`;
}

function music(profile) {
  const categories = Object.entries(profile.musicStats.categories).sort((a, b) => b[1] - a[1]);
  return `<section class="fan-section"><div class="fan-section-title"><h4>喜欢 / 不喜欢</h4>${button('new-preference', '记录喜欢 / 不喜欢')}</div>
    ${profile.preferences.length ? profile.preferences.map((r) => `<article class="fan-record"><div class="fan-record-top"><strong>${r.data.sentiment === 'like' ? '喜欢' : '不喜欢'} ${html(r.data.label)}</strong>${button('edit-record', '编辑', `data-record-id="${attr(r.id)}"`)}</div><p class="fan-muted">${html(r.data.reason || '手动确认')}</p></article>`).join('') : '<p class="fan-muted">记下聊天时提到的喜欢或不喜欢的歌曲、歌手和风格。</p>'}</section>
    <section class="fan-section"><h4>最近点歌</h4><p class="fan-muted">近 ${profile.musicStats.days} 天点歌 ${profile.musicStats.count} 次。</p>
    <dl class="fan-facts">${categories.map(([name, count]) => `<div><dt>${html(name)}</dt><dd>${count} 次</dd></div>`).join('')}</dl></section>
    <section class="fan-section"><div class="fan-section-title"><h4>点过的歌</h4><div class="fan-actions">${button('new-song', '补记一次点歌')}</div></div>${profile.songs.map(songSummary).join('') || '<p class="fan-muted">还没有点歌记录，点歌后会自动记在这里。</p>'}</section>
    ${recordHistory(
      profile.records.filter((r) => r.kind === 'preference' && r.data.archived),
      '已收起的音乐记录',
    )}`;
}

function membershipDescription(data) {
  return data.type === 'interval'
    ? data.precision === 'instant'
      ? `${levels[data.level]} · ${instantLabel(data.startAt)} 起，${instantLabel(data.endAt)} 截止（不含截止时刻，北京时间）`
      : `${levels[data.level]} · ${dateLabel(data.startAt)} 至 ${dateLabel(new Date(Date.parse(data.endAt) - 1).toISOString())}（含当日）`
    : data.type === 'baseline'
      ? `截至 ${dateLabel(data.asOf)}：累计 ${data.totalDays ?? '未知'} 天，连续 ${data.continuousDays ?? '未知'} 天`
      : data.type === 'first'
        ? `首次上舰：${dateLabel(data.date)}`
        : `${dateLabel(data.observedAt)}：${data.status === 'inactive' ? '当时未在舰' : `当时为${levels[data.level]}`}`;
}

function instantLabel(value) {
  return new Date(Date.parse(value) + 8 * 3600000).toISOString().replace('T', ' ').replace('Z', '');
}

function membershipRecord(record, profile) {
  const data = record.data;
  const conflicts = data.conflicts?.map((id) => profile.records.find((r) => r.id === id)).filter(Boolean) || [];
  return `<article class="fan-record"><div class="fan-record-top"><strong>${html(membershipDescription(data))}</strong>${button('edit-record', '编辑', `data-record-id="${attr(record.id)}"`)}</div>
    <p class="fan-muted">${record.original.source === 'platform' ? '自动同步' : '手动填写'}${{ adopted: '', pending: ' · 待确认', rejected: ' · 未采用', superseded: ' · 已更新' }[data.decision] || ''}</p>
    ${data.reason ? `<p>${html(data.reason)}</p>` : ''}${data.decision === 'pending' ? `<div class="fan-conflict"><p>这次记录与之前不同，请核对后选择。确认前暂停相关的在舰时长和到期提醒，生日与平台陪伴提醒照常。</p><dl class="fan-facts"><div><dt>这次记录</dt><dd>${html(membershipDescription(data))}</dd></div><div><dt>之前记录</dt><dd>${conflicts.map((r) => `<p>${html(membershipDescription(r.data))}${r.data.reason ? `<br>${html(r.data.reason)}` : ''}</p>`).join('') || '暂无可对照的记录'}</dd></div></dl><div class="fan-actions">${button('resolve-adopt', '采用这次记录', `data-record-id="${attr(record.id)}"`)}${button('resolve-keep', '保留之前记录', `data-record-id="${attr(record.id)}"`)}</div></div>` : ''}</article>`;
}

function membership(profile) {
  const summary = profile.membership;
  const accompany = profile.guardAccompany;
  const records = profile.records.filter((r) => r.kind === 'membership');
  return `<section class="fan-section"><div class="fan-section-title"><h4>${html(memberLabel(summary, profile.guardRoster))}</h4>${button('new-membership', '添加大航海记录')}</div>
    <dl class="fan-facts"><div><dt>B 站陪伴天数</dt><dd>${accompany ? `${accompany.days} 天 · 截至 ${html(dateLabel(accompany.observedAt))}${accompany.stale ? ' · 待更新' : ''}${accompany.inactive ? ' · 已暂停预计提醒' : ''}` : '暂未提取'}</dd></div>
    <div><dt>${summary.status === 'pending' ? '上次确认到期' : '到期日期'}</dt><dd>${summary.expiry ? html(summary.expiry.date) : '待补到期时间'}</dd></div>
    <div><dt>累计在舰${summary.status === 'pending' ? '（待核实）' : ''}</dt><dd>${summary.totalDays ?? '未知'}${summary.totalDays !== null ? ` 天 · 截至 ${html(summary.totalAsOf)}` : ''}</dd></div>
    <div><dt>连续在舰${summary.status === 'pending' ? '（待核实）' : ''}</dt><dd>${summary.continuousDays ?? '未知'}${summary.continuousDays !== null ? ` 天 · 截至 ${html(summary.continuousAsOf)}` : ''}</dd></div>
    <div><dt>首次上舰</dt><dd>${html(summary.firstDate || '待确认')}</dd></div></dl>
    ${profile.guardRoster ? `<p class="fan-muted">名单更新于 ${html(dateLabel(profile.guardRoster.observedAt))}</p>` : summary.observedLevel ? `<p class="fan-muted">上次上舰记录：${html(dateLabel(summary.observedAt))}，当前是否在舰还需确认。</p>` : ''}</section>
    ${records
      .filter((r) => r.data.decision === 'pending')
      .map((r) => membershipRecord(r, profile))
      .join('')}
    ${recordHistory(
      records.filter((r) => r.data.decision !== 'pending'),
      '查看上舰记录',
      (r) => membershipRecord(r, profile),
    )}
    ${records.length ? '' : '<p class="fan-muted">不知道起止日期，也可以只填写已在舰的天数。</p>'}`;
}

export function renderDetail(profile, tab = 'overview', apiToken = '') {
  const sections = { overview, interactions: journal, music, membership };
  const content = sections[tab](profile);
  const avatarSource = bilibiliAvatarSource(profile.avatar, apiToken);
  return `<header class="fan-person-header"><div class="fan-header-info"><div class="fan-detail-identity">${avatarSource ? `<span class="fan-detail-avatar"><img src="${attr(avatarSource)}" alt="" decoding="async" draggable="false"></span>` : ''}<div class="fan-detail-identity-text"><div class="fan-detail-name"><h3 class="fan-name" data-guard-level="${attr(profile.currentGuardLevel || '')}">${html(profile.platformName || profile.alias || '未命名档案')}</h3>${guardIcon(profile.currentGuardLevel)}</div>
    <p class="fan-detail-meta fan-muted">${profile.identity ? `<span>${profile.identity.type === 'uid' ? 'UID' : 'B 站账号'} ${html(profile.identity.value)}</span>` : '<span>未关联 B 站账号</span>'}${profile.alias && profile.platformName && profile.alias !== profile.platformName ? `<span>常用称呼：${html(profile.alias)}</span>` : ''}${profile.platformObservedAt ? `<span>更新于 ${html(dateLabel(profile.platformObservedAt))}</span>` : ''}</p>
    </div></div>${profile.summary ? `<p class="fan-prose">${html(profile.summary)}</p>` : ''}</div>
    <div class="fan-header-actions">${button('back-list', '返回列表', 'class="fan-back-list"')}${button('new-note', '记一笔', 'class="primary"')}${button('favorite', profile.favorite ? '已关注' : '特别关注', `aria-pressed="${profile.favorite}"`)}${button('edit-profile', '编辑资料')}${profile.archived ? button('archive', '恢复到主列表') : ''}<details class="fan-more"><summary>更多</summary><div>${button('expand', '展开详情')}${profile.archived ? '' : button('archive', '归档档案')}${profile.identity ? button('suppress', '加入黑名单') : ''}${button('delete', '永久删除')}</div></details></div></header>
    <nav class="fan-detail-tabs" role="tablist" aria-label="档案详情">${[
      ['overview', '资料'],
      ['interactions', '手记'],
      ['music', '音乐'],
      ['membership', '大航海'],
    ]
      .map(
        ([key, label]) =>
          `<button type="button" role="tab" aria-selected="${tab === key}" data-fan-tab="${key}">${label}</button>`,
      )
      .join('')}</nav>
    <div class="fan-detail-content">${content}</div>`;
}

function reminderActions(reminder) {
  if (!reminder) return '';
  const labels = { handled: '已处理', snoozed: '稍后提醒', ignored: '忽略本次' };
  const target = `data-profile-id="${attr(reminder.profileId)}" data-reminder-key="${attr(reminder.key)}"`;
  return `<div class="fan-actions fan-reminder-actions">${Object.entries(labels).map(([state, label]) =>
    button(`reminder-${state}`, label, `${state === 'handled' ? 'class="fan-reminder-done" ' : ''}${target}`)).join('')}</div>`;
}

export function renderReminders(items) {
  const names = {
    today: '今天',
    missed: '最近 7 天已错过',
    week: '未来 7 天',
    history: '处理历史',
  };
  const groups = Object.keys(names)
    .map((group) => {
      const records = items.filter(
        (r) => r.group === group && (group === 'history' || !['handled', 'ignored'].includes(r.status)),
      );
      if (!records.length) return '';
      const people = new Map();
      for (const record of records) {
        const key = `${record.profileId}:${record.date}`;
        if (!people.has(key)) people.set(key, []);
        people.get(key).push(record);
      }
      return `<section class="fan-reminder-group" data-reminder-group="${group}"><header class="fan-reminder-heading"><h3>${names[group]}</h3><span class="fan-reminder-count">${records.length} 项</span></header><div class="fan-reminder-list">${[...people.values()]
        .map((day) => {
          const first = day[0];
          return `<article class="fan-reminder-person"><header class="fan-reminder-identity">${button('open-reminder', html(first.name), `class="fan-reminder-name" data-profile-id="${attr(first.profileId)}" title="打开档案" aria-label="打开 ${attr(first.name)} 的档案"`)}<time datetime="${attr(first.date || '')}">${html(dateLabel(first.date))}</time></header><div class="fan-reminder-items">${day.map((r) => `<div class="fan-reminder-row"><div class="fan-reminder-copy"><div class="fan-reminder-title"><strong>${html(r.title)}</strong>${r.predicted ? '<span class="fan-reminder-prediction">预计</span>' : ''}</div><p class="fan-muted">${html(r.basis || '')}${r.revisedBelowThreshold ? ' · 修订后未达标，处理历史保留' : ''}${r.status === 'snoozed' ? ` · 延至 ${html(r.until)}` : ''}${r.status === 'handled' ? ' · 已处理' : r.status === 'ignored' ? ' · 已忽略' : ''}</p></div>${group === 'history' ? '' : reminderActions(r)}</div>`).join('')}</div></article>`;
        })
        .join('')}</div></section>`;
    })
    .join('');
  return (
    groups ||
    '<div class="fan-empty lira-content-state"><h3 class="lira-content-state-title">暂时没有待办提醒</h3><p class="lira-content-state-description">生日、纪念日与大航海的重要日子会提前 7 天显示在这里。</p></div>'
  );
}
