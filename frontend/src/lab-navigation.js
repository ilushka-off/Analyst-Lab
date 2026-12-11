import './ui-affordances.js';
import './account-menu.js';
import { compactLabHeader } from './compact-lab-header.js';

if (window.parent === window) {
  const nav = document.querySelector('.lab-navigation');
  if (nav && !nav.querySelector('[data-all-labs]')) {
    const link = document.createElement('a'); link.href = window.AnalystNavigation.pageUrl('catalog').href; link.textContent = 'Все лаборатории'; link.dataset.allLabs = 'true'; nav.append(link);
  }
  if (nav && !nav.querySelector('[data-learning-link]')) {
    const link = document.createElement('a'); link.href = window.AnalystNavigation.pageUrl('learning').href; link.textContent = 'Тренировки'; link.dataset.learningLink = 'true'; nav.append(link);
  }
  const actions = document.querySelector('[data-lab-actions]') || document.querySelector('.top-actions');
  if (actions && !actions.querySelector('[data-interview-builder]')) {
    const link = document.createElement('a'); link.className = 'button outline'; link.href = window.AnalystNavigation.pageUrl('builder').href; link.textContent = 'Интервью'; link.dataset.interviewBuilder = 'true'; link.setAttribute('data-share-action', ''); actions.prepend(link);
  }
  const header = document.querySelector('.topbar');
  if (header) {
    const updateHeaderOffset = () => document.documentElement.style.setProperty('--lab-header-bottom', Math.max(0, header.getBoundingClientRect().bottom) + 'px');
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(updateHeaderOffset).observe(header);
    addEventListener('resize', updateHeaderOffset); addEventListener('scroll', updateHeaderOffset, { passive: true });
    updateHeaderOffset();
  }
  const taskMenu = document.querySelector('.er-action-menu');
  if (taskMenu) {
    document.addEventListener('click', event => { if (!taskMenu.contains(event.target) || event.target.closest('button,a')) taskMenu.open = false; });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && taskMenu.open && !document.querySelector('dialog[open]')) { taskMenu.open = false; taskMenu.querySelector('summary').focus(); }
    });
  }
  compactLabHeader();
}
