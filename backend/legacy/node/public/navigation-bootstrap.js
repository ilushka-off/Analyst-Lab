/* This classic script runs before modules, including when an HTML file is
 * opened from disk. Application routes always belong to the web origin. */
(function () {
  'use strict';
  const localOrigin = 'http://localhost:8080';
  const routes = Object.freeze({ er: '/', sql: '/sql.html', api: '/api.html', lab: '/lab.html', catalog: '/interview.html', builder: '/interview.html#builder', learning: '/learning' });
  const pages = Object.freeze({ '': '/', 'index.html': '/', sql: '/sql.html', 'sql.html': '/sql.html', api: '/api.html', 'api.html': '/api.html', lab: '/lab.html', 'lab.html': '/lab.html', interview: '/interview.html', 'interview.html': '/interview.html', learning: '/learning', 'learning.html': '/learning' });

  function pageUrl(target, currentHref = window.location.href) {
    const current = new URL(currentHref);
    const origin = ['http:', 'https:'].includes(current.protocol) ? current.origin : localOrigin;
    if (Object.hasOwn(routes, target)) return new URL(routes[target], origin);
    const requested = new URL(target, 'https://navigation.invalid/');
    if (!['http:', 'https:', 'file:'].includes(requested.protocol)) throw new TypeError('Неизвестный адрес страницы');
    const name = requested.pathname.split('/').pop();
    if (!Object.hasOwn(pages, name)) throw new TypeError('Неизвестная страница приложения');
    const result = new URL(pages[name], origin);
    result.search = requested.search; result.hash = requested.hash;
    return result;
  }

  function localFileTarget(href) {
    const current = new URL(href);
    if (current.protocol !== 'file:') return null;
    const name = current.pathname.split('/').pop();
    const result = new URL(Object.hasOwn(pages, name) ? pages[name] : '/', localOrigin);
    result.search = current.search; result.hash = current.hash;
    return result.href;
  }

  window.AnalystNavigation = Object.freeze({ pageUrl, localFileTarget });
  const target = localFileTarget(window.location.href);
  if (target) window.location.replace(target);
}());
