import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { rewriteEntryHtml } from '../frontend/build.mjs';

const source = await readFile(new URL('../frontend/src/navigation-bootstrap.js', import.meta.url), 'utf8');
function browser(href) {
  const redirects = [];
  const window = { location: { href, replace: value => redirects.push(value) } };
  vm.runInNewContext(source, { window, URL });
  return { api: window.AnalystNavigation, redirects };
}

test('all application links use the current web origin and canonical public routes', () => {
  for (const origin of ['http://localhost:8084', 'https://labs.example.test']) {
    const page = browser(origin + '/assets/aabb/interview.html?domain=booking#builder');
    assert.deepEqual(page.redirects, []);
    for (const [target, route] of Object.entries({ er: '/', sql: '/sql.html', api: '/api.html', lab: '/lab.html', catalog: '/interview.html', builder: '/interview.html#builder', learning: '/learning', './': '/', './sql.html': '/sql.html', './api.html': '/api.html', '/interview.html': '/interview.html' })) {
      assert.equal(page.api.pageUrl(target).href, origin + route);
    }
    const sql = page.api.pageUrl('sql'); sql.searchParams.set('domain', 'booking'); sql.searchParams.set('level', 'senior');
    assert.equal(sql.href, origin + '/sql.html?domain=booking&level=senior');
  }
});

test('legacy file or build addresses cannot leak into application navigation', () => {
  const page = browser('http://localhost:8084/interview.html');
  for (const target of ['file:///private/tmp/old-checkout/frontend/src/sql.html', '/assets/old-build/sql.html', 'https://other.example.test/sql.html']) {
    assert.equal(page.api.pageUrl(target).href, 'http://localhost:8084/sql.html');
  }
  for (const target of ['javascript:alert(1)', 'data:text/html,test', '/private/config.json']) assert.throws(() => page.api.pageUrl(target), /страниц/);
});

test('opening a local entry redirects before modules and preserves query and fragment separately', () => {
  const cases = { '': '/', 'index.html': '/', 'sql.html': '/sql.html', 'api.html': '/api.html', 'lab.html': '/lab.html', 'interview.html': '/interview.html', 'learning.html': '/learning' };
  for (const [entry, route] of Object.entries(cases)) {
    const suffix = '?domain=booking&level=middle#task=j.EXAMPLE';
    const page = browser('file:///private/tmp/old-checkout/frontend/src/' + entry + suffix);
    assert.deepEqual(page.redirects, ['http://localhost:8080' + route + suffix]);
    assert.equal(page.api.pageUrl('api').href, 'http://localhost:8080/api.html');
  }
  const fragment = '#access=' + 'A'.repeat(43), search = '?room=123e4567-e89b-12d3-a456-426614174000';
  const page = browser('file:///private/tmp/old-checkout/frontend/src/interview.html' + search + fragment);
  const redirected = new URL(page.redirects[0]);
  assert.equal(redirected.pathname, '/interview.html');
  assert.equal(redirected.search, search);
  assert.equal(redirected.hash, fragment);
  assert.equal(redirected.search.includes('access'), false);
});

test('each HTML entry installs navigation recovery before modules and static lab links use root paths', async () => {
  for (const name of ['index', 'sql', 'api', 'lab', 'interview', 'learning']) {
    const html = await readFile(new URL(`../frontend/src/${name}.html`, import.meta.url), 'utf8');
    const bootstrap = '<script src="./navigation-bootstrap.js"></script>';
    assert.equal(html.split(bootstrap).length - 1, 1, name);
    assert.ok(html.indexOf(bootstrap) < html.indexOf('type="module"'), name);
    if (['index', 'sql', 'api'].includes(name)) {
      const nav = html.match(/<nav class="lab-navigation"[^>]*>(.*?)<\/nav>/s)[1];
      for (const match of nav.matchAll(/href="([^"]+)"/g)) assert.ok(match[1].startsWith('/'), `${name}: ${match[1]}`);
    }
  }
  const sql = await readFile(new URL('../frontend/src/sql.html', import.meta.url), 'utf8');
  assert.match(sql, /class="brand" href="\/sql\.html" aria-label="SQL Lab, главная"/);
  const hub = await readFile(new URL('../frontend/src/interview.html', import.meta.url), 'utf8');
  assert.match(hub, /href="\/interview\.html#builder">Интервью<\/a>/);
  assert.match(hub, /id="catalogNavLink" href="\/interview\.html"[^>]*>Лаборатории<\/a>/);
});

test('built entries can load their immutable recovery script from disk before redirecting to HTTP', async () => {
  const prefix = '/assets/example-build', names = new Set(['navigation-bootstrap.js', 'theme-bootstrap.js']);
  for (const name of ['index', 'sql', 'api', 'lab', 'interview', 'learning']) {
    const html = await readFile(new URL(`../frontend/src/${name}.html`, import.meta.url), 'utf8');
    const built = rewriteEntryHtml(html, name + '.html', names, prefix);
    const recovery = [...built.matchAll(/<script\b[^>]*src="([^"]+)"[^>]*>/g)].map(match => match[1]).find(src => src.endsWith('/navigation-bootstrap.js'));
    assert.equal(recovery, 'assets/example-build/navigation-bootstrap.js');
    const localPage = 'file:///private/tmp/old-checkout/frontend/dist/' + name + '.html?domain=booking#access=EXAMPLE';
    assert.equal(new URL(recovery, localPage).href, 'file:///private/tmp/old-checkout/frontend/dist/assets/example-build/navigation-bootstrap.js');
    assert.equal(new URL(recovery, 'https://labs.example.test/' + name + '.html').href, 'https://labs.example.test/assets/example-build/navigation-bootstrap.js');
    assert.equal(browser(localPage).redirects[0], 'http://localhost:8080' + (name === 'index' ? '/' : name === 'learning' ? '/learning' : '/' + name + '.html') + '?domain=booking#access=EXAMPLE');
    assert.match(built, /src="\/assets\/example-build\/theme-bootstrap\.js"/, 'other assets retain their existing root paths');
  }
});
