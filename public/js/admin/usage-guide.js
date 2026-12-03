// 编写人：Aurora
// 使用文档：目录与快捷链接平滑滚动，随滚动高亮当前章节。
'use strict';

import { initUsageGuideLightbox } from './usage-guide-lightbox.js';
import { initUsageGuideSearch } from './usage-guide-search.js';
import { initUsageGuideProgress } from './usage-guide-progress.js';
import { captureUsageGuidePosition, getUsageGuideScrollTop, restoreUsageGuidePosition, createUsageGuideSidebarTransition } from './usage-guide-layout.js';
import { createUsageGuideMotion } from './usage-guide-motion.js';

let initialized = false;

export function initUsageGuide({ showGuide } = {}) {
  if (initialized) return;
  const panel = document.getElementById('otherUsageGuideFeature');
  if (!panel) return;
  const scroller = panel.querySelector('.other-feature-panel-body');
  const toc = panel.querySelector('.usage-guide-toc');
  const tocToggle = panel.querySelector('.usage-guide-toc-toggle');
  const tocMenu = panel.querySelector('.usage-guide-toc-links');
  const tocCurrent = panel.querySelector('.usage-guide-toc-current');
  const backToTopButton = panel.querySelector('.usage-guide-back-to-top');
  const backButton = panel.querySelector('.usage-guide-go-back');
  const floatingActions = panel.querySelector('.usage-guide-floating-actions');
  // Build the second level from the chapter headings so the directory stays in sync.
  for (const chapterLink of panel.querySelectorAll('.usage-guide-toc-group > a')) {
    const section = document.getElementById(chapterLink.hash.slice(1));
    const children = document.createElement('div');
    children.className = 'usage-guide-toc-children';
    section.querySelectorAll(':scope > h4').forEach((heading, index) => {
      if (!heading.id) heading.id = `${section.id}-subsection-${index + 1}`;
      const link = document.createElement('a');
      link.href = `#${heading.id}`;
      link.textContent = heading.textContent.trim();
      link.dataset.usageGuideLink = '';
      link.dataset.usageGuideSection = section.id;
      children.append(link);
    });
    chapterLink.after(children);
  }
  const links = Array.from(panel.querySelectorAll('[data-usage-guide-link]'));
  if (!scroller || !toc || !tocToggle || !tocMenu || !tocCurrent || !links.length) return;

  const reduceMotionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const motion = createUsageGuideMotion(scroller, reduceMotionQuery);
  const sections = Array.from(panel.querySelectorAll('.usage-guide-section[id]'));
  if (!sections.length) return;

  let sectionOffset = 110;
  let compactToc = true;
  let tocAtTop = null;
  let tocTimer = null;
  let navigationRevision = 0;
  const navigationHistory = [];
  const updateReadingPosition = initUsageGuideProgress(panel, sections, navigateToTarget, reduceMotionQuery);

  function updateTocAvailableHeight() {
    const scrollerBottom =
      window.getComputedStyle(scroller).overflowY === 'auto'
        ? scroller.getBoundingClientRect().bottom
        : window.innerHeight;
    const available = Math.min(scrollerBottom, window.innerHeight) - toc.getBoundingClientRect().bottom - 12;
    toc.style.setProperty('--usage-guide-toc-max-height', `${Math.max(0, available)}px`);
    if (tocAtTop) {
      panel.style.setProperty('--usage-guide-toc-space', `${tocMenu.getBoundingClientRect().height}px`);
    }
  }

  function setTocOpen(open) {
    window.clearTimeout(tocTimer);
    // 页首目录随面板一起显示，其他面板上的点击只关闭临时浮出的目录。
    const expanded = compactToc && (tocAtTop || (open && !panel.hidden));
    if (expanded && !panel.hidden) updateTocAvailableHeight();
    if (!expanded && compactToc && tocMenu.contains(document.activeElement)) {
      tocToggle.focus({ preventScroll: true });
    }
    toc.classList.toggle('is-open', expanded);
    tocToggle.setAttribute('aria-expanded', String(expanded));
    tocMenu.inert = compactToc && !expanded;
  }

  function scheduleToc(open) {
    window.clearTimeout(tocTimer);
    if (!compactToc || tocAtTop || (open && toc.classList.contains('is-open'))) return;
    tocTimer = window.setTimeout(() => setTocOpen(open), open ? 200 : 300);
  }

  function updateTocScrollState() {
    if (panel.hidden) return;
    const atTop = !panel.classList.contains('usage-guide-render-all')
      && compactToc && scroller.scrollTop <= 8 && scroller.getBoundingClientRect().top >= -8;
    if (atTop === tocAtTop) return;
    tocAtTop = atTop;
    toc.classList.toggle('is-at-top', atTop);
    setTocOpen(false);
  }

  toc.addEventListener('pointerenter', (event) => {
    if (event.pointerType !== 'touch') scheduleToc(true);
  });
  toc.addEventListener('pointerleave', (event) => {
    if (event.pointerType !== 'touch' && !tocMenu.contains(document.activeElement)) scheduleToc(false);
  });
  toc.addEventListener('focusin', () => window.clearTimeout(tocTimer));
  toc.addEventListener('focusout', (event) => {
    if (!toc.contains(event.relatedTarget)) scheduleToc(false);
  });
  // 点击供键盘和触屏使用；鼠标悬停无需点击。
  tocToggle.addEventListener('click', () => setTocOpen(!toc.classList.contains('is-open')));
  toc.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && compactToc && toc.classList.contains('is-open')) {
      event.preventDefault();
      setTocOpen(false);
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (!toc.contains(event.target)) setTocOpen(false);
  });

  function updateTocLayout(updateReading = true) {
    if (panel.hidden) return;
    const tocStyle = window.getComputedStyle(toc);
    const nextCompactToc = tocStyle.flexDirection !== 'column';
    if (nextCompactToc !== compactToc) {
      compactToc = nextCompactToc;
      setTocOpen(false);
    }
    updateTocScrollState();
    const scrollerStyle = window.getComputedStyle(scroller);
    const scrollerPadding = scrollerStyle.overflowY === 'auto' ? parseFloat(scrollerStyle.paddingTop) : 0;
    sectionOffset =
      tocStyle.flexDirection === 'column'
        ? 24
        : toc.getBoundingClientRect().height + parseFloat(tocStyle.top) + scrollerPadding + 12;
    panel.style.setProperty('--usage-guide-scroll-offset', `${sectionOffset}px`);
    if (toc.classList.contains('is-open')) updateTocAvailableHeight();
    if (updateReading) updateActiveOnScroll();
  }

  function setActiveLink(id) {
    links.forEach((link) => {
      const active = link.hash.slice(1) === id;
      link.classList.toggle('active', active);
      if (toc.contains(link)) {
        if (active) {
          link.setAttribute('aria-current', 'location');
          const title = link.textContent.trim();
          if (tocCurrent.textContent !== title) {
            tocCurrent.textContent = title;
            tocCurrent.title = title;
          }
        } else {
          link.removeAttribute('aria-current');
        }
      }
    });
  }

  function updateActiveOnScroll() {
    if (panel.hidden) return;
    const scrollerTop = scroller.getBoundingClientRect().top;
    if (floatingActions) {
      floatingActions.hidden = !navigationHistory.length && scroller.scrollTop <= 160 && scrollerTop >= -160;
      backToTopButton.disabled = scroller.scrollTop <= 8 && scrollerTop >= -8;
      if (backButton) {
        backButton.inert = !navigationHistory.length;
        floatingActions.classList.toggle('has-history', navigationHistory.length > 0);
      }
    }
    // 吸顶目录下方的判定线：越过该线的最近一个章节视为当前章节
    const marker = Math.max(0, scrollerTop) + sectionOffset + 1;
    let current = sections[0];
    for (const section of sections) {
      if (section.getBoundingClientRect().top <= marker) current = section;
      else break;
    }
    // 内部滚动到底（桌面布局）或窗口滚动到底（窄屏布局）时，直接标记最后一节
    const scrollerAtBottom =
      scroller.scrollHeight - scroller.clientHeight > 4 &&
      scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
    const doc = document.documentElement;
    // 桌面布局里窗口本身不可滚动（scrollHeight == innerHeight），此时跳过窗口判底，
    // 否则任何滚动都会被误判为「到底」，把高亮锁死在最后一节
    const windowAtBottom =
      doc.scrollHeight > window.innerHeight + 4 && window.innerHeight + window.scrollY >= doc.scrollHeight - 4;
    if (scrollerAtBottom || windowAtBottom) current = sections[sections.length - 1];
    setActiveLink(current.id);
    updateReadingPosition(current, marker, scrollerAtBottom || windowAtBottom);
  }

  let scrollTicking = false;
  function onScroll() {
    if (scrollTicking) return;
    scrollTicking = true;
    window.requestAnimationFrame(() => {
      scrollTicking = false;
      updateTocScrollState();
      if (toc.classList.contains('is-open')) updateTocAvailableHeight();
      updateActiveOnScroll();
    });
  }

  function rememberPosition() {
    if (!backButton) return;
    navigationHistory.push({
      position: captureUsageGuidePosition(scroller, sections, sectionOffset),
      focus: panel.contains(document.activeElement) ? document.activeElement : null,
    });
    backButton.inert = false;
    floatingActions.hidden = false;
    floatingActions.classList.add('has-history');
  }

  function cancelNavigation() {
    navigationRevision += 1;
    motion.cancel();
    panel.classList.remove('usage-guide-render-all');
  }

  function moveToPosition(position, onArrive) {
    cancelNavigation();
    const revision = navigationRevision;
    panel.classList.add('usage-guide-render-all');
    updateTocScrollState();
    setTocOpen(false);
    window.requestAnimationFrame(() => {
      if (revision !== navigationRevision) return;
      motion.move(() => {
        updateTocLayout(false);
        return getUsageGuideScrollTop(scroller, position, sectionOffset);
      }, () => {
        panel.classList.remove('usage-guide-render-all');
        restoreUsageGuidePosition(scroller, position, sectionOffset);
        updateTocLayout();
        onArrive?.();
      });
    });
  }

  function navigateToTarget(target, sectionId, focusTarget = false, onArrive) {
    rememberPosition();
    for (let details = target.closest('details'); details; details = details.parentElement.closest('details')) {
      details.open = true;
    }
    setActiveLink(sectionId);
    // Align the first line, not an article's padding above its heading.
    target = target.querySelector('.usage-guide-section-title, .usage-guide-feature-head strong') || target;
    target.classList.add('usage-guide-navigation-target');
    const context = target.matches('.usage-guide-search-match')
      ? target.closest('article')?.querySelector('.usage-guide-feature-head strong') : null;
    moveToPosition({ target, fraction: 0, context }, () => {
      if (focusTarget) {
        target.setAttribute('tabindex', '-1');
        target.focus({ preventScroll: true });
      }
      onArrive?.();
    });
  }

  document.addEventListener('click', (event) => {
    const link = event.target.closest('[data-usage-guide-link]');
    if (!link) return;
    const target = document.getElementById(link.hash.slice(1));
    if (!target || !panel.contains(target)) return;
    event.preventDefault();
    if (!panel.contains(link)) showGuide?.();
    navigateToTarget(target, link.getAttribute('data-usage-guide-section') || target.closest('.usage-guide-section')?.id || target.id);
  });

  initUsageGuideSearch(panel, navigateToTarget);
  initUsageGuideLightbox(panel);

  backButton?.addEventListener('click', () => {
    const previous = navigationHistory.pop();
    if (!previous) return;
    for (let details = previous.position?.target.closest('details'); details; details = details.parentElement.closest('details')) {
      details.open = true;
    }
    moveToPosition(previous.position, () => {
      const focus = previous.focus?.isConnected && previous.focus.getClientRects().length
        && !previous.focus.closest('[inert]') && previous.focus !== backToTopButton
        ? previous.focus : previous.position?.target || scroller;
      if (focus.tabIndex < 0) focus.setAttribute('tabindex', '-1');
      focus.focus({ preventScroll: true });
    });
  });

  backToTopButton?.addEventListener('click', () => {
    rememberPosition();
    moveToPosition(null);
  });

  function interruptNavigation() {
    if (!panel.classList.contains('usage-guide-render-all')) return;
    cancelNavigation();
    updateTocLayout();
  }
  scroller.addEventListener('wheel', interruptNavigation, { passive: true });
  scroller.addEventListener('touchstart', interruptNavigation, { passive: true });
  scroller.addEventListener('pointerdown', (event) => {
    if (event.target === scroller) interruptNavigation();
  });
  scroller.addEventListener('keydown', (event) => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)
      && !event.target.closest('input, textarea, select, button, [contenteditable="true"]')) interruptNavigation();
  });

  scroller.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('scroll', onScroll, { passive: true });
  setActiveLink(sections[0].id);
  updateTocLayout();
  const tocObserver = new ResizeObserver(() => updateTocLayout());
  tocObserver.observe(toc);
  tocObserver.observe(tocMenu);
  sections.forEach((section) => tocObserver.observe(section));

  // 绑定重新打开交互式引导按钮
  const reopenTourBtn = document.getElementById('reopenInteractiveTourBtn');
  if (reopenTourBtn) {
    reopenTourBtn.addEventListener('click', () => {
      if (window.liraTour) {
        window.liraTour.reset();
      }
    });
  }

  initialized = true;
  const transitionSidebar = createUsageGuideSidebarTransition({
    panel,
    scroller,
    sections,
    updateLayout: updateTocLayout,
    getOffset: () => sectionOffset,
    reduceMotion: reduceMotionQuery,
  });
  return (apply) => {
    cancelNavigation();
    return transitionSidebar(apply);
  };
}
