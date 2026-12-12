import { CASTLE_FIELDS } from './blindbox-castle-appearance.js';
import { escapeHtml } from './html-escape.js';

const COMPLETED_MARK = `<svg class="bb-castle-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
  <circle cx="8" cy="8" r="6.5"></circle>
  <path d="m5 8 2 2 4-4" stroke-linecap="round" stroke-linejoin="round"></path>
</svg>`;

function roundCard(draws, unit, caption, completed) {
  // Older saved captions include a trailing check; the icon replaces it.
  const label = completed ? caption.replace(/\s*✓\s*$/u, '') : caption;
  const mark = completed && caption.trim() ? COMPLETED_MARK : '';
  return `<div class="bb-castle-round${completed ? ' is-complete' : ''}">
    <div class="bb-castle-count"><strong>${draws}</strong><span>${escapeHtml(unit)}</span></div>
    <small>${escapeHtml(label)}${mark}</small>
  </div>`;
}

function badgePart(template, count) {
  const text = template.includes('{n}') ? template.replaceAll('{n}', String(count)) : `${template} ${count}`.trim();
  return `<span>${escapeHtml(text)}</span>`;
}

export function renderCastleCard(host, settings, progress, failed = false) {
  const value = key => settings[key] ?? CASTLE_FIELDS[key].default;
  for (const [key, field] of Object.entries(CASTLE_FIELDS)) {
    if (field.type === 'color' || key.endsWith('Align')) host.style.setProperty(`--${key}`, value(key));
    if (field.type === 'number') {
      const size = Number(value(key));
      host.style.setProperty(`--${key}`, `${size >= field.min && size <= field.max ? size : field.default}px`);
    }
  }
  host.dataset.badgeSide = value('blindboxCastleBadgeSide');
  const multiplier = Number(settings.blindboxCastleMultiplier);
  const remaining = Number(settings.blindboxCastlesRemaining);
  const details = [];
  if (Number.isFinite(multiplier) && multiplier > 0) details.push(badgePart(value('blindboxCastleMultiplierText'), multiplier));
  if (Number.isSafeInteger(progress?.totalDraws) && progress.totalDraws >= 0) {
    details.push(badgePart(value('blindboxCastleTotalText'), progress.totalDraws));
  }
  if ([true, 'true'].includes(settings.blindboxShowCastlesRemaining) && Number.isSafeInteger(remaining) && remaining >= 0) {
    details.push(badgePart(value('blindboxCastleRemainingText'), remaining));
  }

  const rounds = [];
  const unit = value('blindboxCastleUnit');
  for (const draws of [progress?.previousCastleDraws, progress?.lastCastleDraws]) {
    if (Number.isSafeInteger(draws) && draws > 0) {
      rounds.push(roundCard(draws, unit, value('blindboxCastleDoneLabel'), true));
    }
  }
  if (Number.isSafeInteger(progress?.openedSinceCastle) && progress.openedSinceCastle >= 0) {
    rounds.push(roundCard(progress.openedSinceCastle, unit, value('blindboxCastleActiveLabel'), false));
  }
  if (value('blindboxCastleOrder') === 'active-first') rounds.reverse();
  let status = '';
  if (!rounds.length) status = failed ? '统计暂时不可用' : '等待统计同步';
  else if (failed) status = '刷新失败，显示上次统计';
  const html = `<header class="bb-castle-head"><strong>${escapeHtml(value('blindboxCastleTitle'))}</strong>${
    details.length ? `<div class="bb-castle-details">${details.join('')}</div>` : ''
  }</header><div class="bb-castle-rounds">${rounds.join('')}${
    status ? `<small role="status">${status}</small>` : ''
  }</div>`;
  if (host.innerHTML !== html) host.innerHTML = html;
  host.hidden = false;
}
