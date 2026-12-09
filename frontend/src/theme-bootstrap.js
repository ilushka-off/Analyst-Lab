/* This classic, synchronous script runs before every stylesheet. Keep it external
   so the normal script-src 'self' policy also covers the first paint. */
(function () {
  'use strict';
  if (window.AnalystTheme) return;

  var key = 'analyst.theme.v1';
  var root = document.documentElement;
  var subscribers = new Set();
  var media = null;
  var parentTheme = null;
  var unsubscribeParent = null;
  var preference = 'system';
  var resolved = '';
  var persistenceFailed = false;

  function valid(value) {
    return value === 'system' || value === 'light' || value === 'dark';
  }
  function readPreference() {
    try {
      var stored = window.localStorage.getItem(key);
      return valid(stored) ? stored : 'system';
    } catch (_) {
      return preference;
    }
  }
  try { media = window.matchMedia('(prefers-color-scheme: dark)'); } catch (_) {}
  try {
    if (window.parent !== window && window.parent.location.origin === window.location.origin) {
      parentTheme = window.parent.AnalystTheme || null;
    }
  } catch (_) { /* A cross-origin host cannot supply this page's preference. */ }

  preference = readPreference();
  if (parentTheme) {
    try {
      var inherited = parentTheme.get();
      if (valid(inherited.preference)) preference = inherited.preference;
    } catch (_) { parentTheme = null; }
  }

  function snapshot() {
    return Object.freeze({ preference: preference, theme: resolved });
  }
  function apply(next, notify) {
    if (!valid(next)) return snapshot();
    var theme = next === 'system' ? (media && media.matches ? 'dark' : 'light') : next;
    var changed = next !== preference || theme !== resolved;
    preference = next;
    resolved = theme;
    root.setAttribute('data-theme', theme);
    root.setAttribute('data-theme-preference', next);
    root.style.colorScheme = theme;
    var themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) themeColor.setAttribute('content', theme === 'dark' ? '#111827' : '#f7f8fc');
    if (notify && changed) {
      var state = snapshot();
      subscribers.forEach(function (listener) {
        try { listener(state); } catch (_) { /* An editor listener must not interrupt the theme. */ }
      });
      window.dispatchEvent(new CustomEvent('analyst:theme-change', { detail: state }));
    }
    return snapshot();
  }

  var api = Object.freeze({
    get: snapshot,
    set: function (next) {
      if (!valid(next)) return snapshot();
      if (parentTheme) {
        try { parentTheme.set(next); } catch (_) {}
      }
      // A blocked/quota-full store still permits a working theme for this page.
      // Never clear storage: it also contains student drafts and other settings.
      try { window.localStorage.setItem(key, next); persistenceFailed = false; } catch (_) { persistenceFailed = true; }
      return apply(next, true);
    },
    subscribe: function (listener) {
      if (typeof listener !== 'function') return function () {};
      subscribers.add(listener);
      return function () { subscribers.delete(listener); };
    }
  });
  window.AnalystTheme = api;
  apply(preference, false);

  function systemChanged() {
    if (preference === 'system') apply('system', true);
  }
  if (media) {
    if (typeof media.addEventListener === 'function') media.addEventListener('change', systemChanged);
    else if (typeof media.addListener === 'function') media.addListener(systemChanged);
  }
  window.addEventListener('storage', function (event) {
    if (event.key !== key && event.key !== null) return;
    try { if (event.storageArea && event.storageArea !== window.localStorage) return; } catch (_) {}
    // newValue is authoritative for the storage event; getItem may be blocked.
    persistenceFailed = false;
    apply(valid(event.newValue) ? event.newValue : 'system', true);
  });
  if (parentTheme) {
    try {
      unsubscribeParent = parentTheme.subscribe(function (state) { apply(state.preference, true); });
    } catch (_) {}
  }
  window.addEventListener('pagehide', function (event) {
    if (!event.persisted && unsubscribeParent) unsubscribeParent();
  });
  window.addEventListener('pageshow', function (event) {
    // Restore after bfcache: a hidden tab may have missed storage/OS changes.
    if (!event.persisted) return;
    if (parentTheme) {
      try { apply(parentTheme.get().preference, true); return; } catch (_) {}
    }
    apply(persistenceFailed ? preference : readPreference(), true);
  });
}());
