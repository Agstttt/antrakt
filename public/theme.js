'use strict';
(() => {
  const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
  let preference = null;
  let transitionTimer;
  try {
    const stored = localStorage.getItem('antrakt-theme');
    if (['light', 'dark'].includes(stored)) preference = stored;
  } catch {
    /* Theme works without browser storage. */
  }
  function apply(theme) {
    document.documentElement.dataset.theme = theme;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', theme === 'dark' ? '#111018' : '#f8f8fc');
    const button = document.querySelector('#theme-toggle');
    if (button) {
      const dark = theme === 'dark';
      button.setAttribute('aria-label', dark ? 'Включить светлую тему' : 'Включить тёмную тему');
      button.setAttribute('title', dark ? 'Светлая тема' : 'Тёмная тема');
      button.setAttribute('aria-pressed', String(dark));
      button.innerHTML = dark
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 14A8.5 8.5 0 0 1 10 3.5 8.5 8.5 0 1 0 20.5 14Z"/></svg>';
    }
  }
  apply(preference || (systemTheme.matches ? 'dark' : 'light'));
  systemTheme.addEventListener('change', event => {
    if (!preference) apply(event.matches ? 'dark' : 'light');
  });
  document.addEventListener('DOMContentLoaded', () => {
    apply(document.documentElement.dataset.theme);
    document.querySelector('#theme-toggle').addEventListener('click', () => {
      preference = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem('antrakt-theme', preference);
      } catch {
        /* Preserve the selection for this page. */
      }
      document.documentElement.classList.add('theme-changing');
      clearTimeout(transitionTimer);
      apply(preference);
      transitionTimer = setTimeout(() => document.documentElement.classList.remove('theme-changing'), 500);
    });
  });
})();
