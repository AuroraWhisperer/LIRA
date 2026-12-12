import { bindTabNavigation } from '../shared/tab-navigation.js';
// 编写人：Aurora
// 表单工具和通用组件
('use strict');

import { value, setValue, normalizeRangeValue } from '../shared/utils.js';
import { initParameterRanges } from '../shared/parameter-range.js';

/**
 * 表单服务
 * 负责表单相关的工具函数和UI控制
 */
export class FormsService {
  /**
   * 绑定 range 输入和 number 输入的双向同步，可选换算数值框的显示倍率
   */
  bindRangePair(rangeId, numberId, min, max, fallback, displayScale = 1) {
    document.getElementById(rangeId).addEventListener('input', () => {
      const rangeValue = value(rangeId);
      const displayValue =
        displayScale === 1 ? rangeValue : String(Number((Number(rangeValue) * displayScale).toFixed(6)));
      setValue(numberId, displayValue);
    });
    document.getElementById(numberId).addEventListener('input', () => {
      setValue(rangeId, normalizeRangeValue(Number(value(numberId)) / displayScale, min, max, fallback));
      this.refreshParameterRanges(document.getElementById(rangeId));
    });
  }

  refreshParameterRanges(root = document) {
    return initParameterRanges(root);
  }

  initClickMotion() {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    for (const button of document.querySelectorAll('button[data-click-motion]')) {
      const reset = button.dataset.clickMotion === 'reset';
      let icon = button.querySelector('svg');
      if (!icon) {
        const ns = 'http://www.w3.org/2000/svg';
        icon = document.createElementNS(ns, 'svg');
        icon.setAttribute('aria-hidden', 'true');
        icon.setAttribute('class', 'click-motion-icon');
        const use = document.createElementNS(ns, 'use');
        use.setAttribute('href', `/img/admin/workbench-icons.svg#${reset ? 'rotate-ccw' : 'rotate-cw'}`);
        icon.append(use);
        button.prepend(icon);
      }
      button.addEventListener('click', () => {
        const frames = reducedMotion.matches
          ? [{ opacity: 0.2 }, {}]
          : { transform: ['rotate(0deg)', reset ? 'rotate(-360deg)' : 'rotate(360deg)'], composite: 'add' };
        icon.animate(frames, { duration: 420, easing: 'ease-out' });
      });
    }
  }

  /**
   * 初始化选项卡
   */
  initTabs() {
    document.querySelectorAll('.tabs[role="tablist"]').forEach((tablist) => {
      const tabs = [...tablist.querySelectorAll('.tab')];
      const select = (selected) => {
        for (const tab of tabs) {
          const active = tab === selected;
          tab.classList.toggle('active', active);
          tab.setAttribute('aria-selected', String(active));
          tab.tabIndex = active ? 0 : -1;
          const panel = document.getElementById(tab.dataset.tab);
          panel.classList.toggle('active', active);
          panel.hidden = !active;
        }
      };
      tabs.forEach((tab) => {
        const panel = document.getElementById(tab.dataset.tab);
        tab.id ||= `${tab.dataset.tab}Tab`;
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-controls', panel.id);
        panel.setAttribute('role', 'tabpanel');
        panel.setAttribute('aria-labelledby', tab.id);
      });
      bindTabNavigation(tabs, select);
      select(tabs.find((tab) => tab.classList.contains('active')) || tabs[0]);
    });
  }
}

// 创建单例实例
export const formsService = new FormsService();
