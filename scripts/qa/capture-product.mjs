#!/usr/bin/env node
/** Presentation source captures: real UI with synthetic identity/data only. */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { allowedRequest, DEFAULT_ROOT, makeServer } from './renderer-browser.mjs';

if (!process.argv.includes('--run')) {
  console.log('node scripts/qa/capture-product.mjs --run');
} else {
  const output = await mkdtemp(path.join(os.tmpdir(), 'analyst-product-captures-'));
  const { chromium } = await import(pathToFileURL(path.join(os.homedir(), 'Library/Application Support/Analyst Lab/qa-browser/node_modules/playwright/index.mjs')));
  const local = await makeServer(DEFAULT_ROOT);
  let browser, timeout; const errors = [], external = [], captures = [];
  const report = { scope: 'Real frontend screens; synthetic local API identity/catalog; local public example data', backendWorkflowVerified: false, originalProfilesAccessed: false, modelCalled: false, accepted: false, captures };
  try {
    browser = await chromium.launch({ executablePath: process.env.QA_BROWSER_EXECUTABLE || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, timeout: 20000, args: ['--disable-background-networking', '--disable-component-update', '--no-first-run'] });
    timeout = setTimeout(() => { void browser.close(); }, 180000);
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'ru-RU', timezoneId: 'Europe/Moscow', serviceWorkers: 'block' });
    await context.route('**/*', route => {
      if (!allowedRequest(route.request().url(), local.origin)) { external.push(new URL(route.request().url()).origin); return route.abort('blockedbyclient'); }
      return route.continue();
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.name + ': ' + error.message.slice(0, 200)));
    async function capture(name, fullPage = false) {
      await page.screenshot({ path: path.join(output, name + '.png'), fullPage });
      captures.push(name + '.png'); console.log(JSON.stringify({ status: 'CAPTURED', name }));
    }
    await page.goto(local.origin + '/interview.html', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.querySelectorAll('#labCards .lab-card').length === 16 && !document.querySelector('#labCards').hasAttribute('aria-busy'));
    await page.locator('[data-theme-control]').first().selectOption('light');
    await capture('catalog-16-labs', true); await capture('catalog-overview');
    await page.goto(local.origin + '/index.html?domain=bookstore&level=middle', { waitUntil: 'networkidle' });
    await page.locator('#startBtn').click();
    await page.locator('#sourceInput').fill('Table book {\n  id uuid [pk]\n  title varchar [not null]\n  price decimal [not null]\n}\n\nTable orders {\n  id uuid [pk]\n  created_at timestamp [not null]\n  status varchar [not null]\n}\n\nTable order_item {\n  id uuid [pk]\n  order_id uuid [not null]\n  book_id uuid [not null]\n  quantity int [not null]\n  unit_price decimal [not null]\n}\n\nRef: order_item.order_id > orders.id\nRef: order_item.book_id > book.id\n');
    await page.waitForFunction(() => document.querySelector('#tableCount').textContent.includes('3') && document.querySelector('#refCount').textContent.includes('2'));
    await page.locator('#fitBtn').click(); await capture('er-bookstore');
    await page.goto(local.origin + '/sql.html?domain=bookstore&dialect=sqlite', { waitUntil: 'networkidle' });
    await page.locator('#sqlStartBtn').click();
    await page.locator('#sqlInput').fill('SELECT\n  title AS "Книга",\n  current_price AS "Цена, ₽"\nFROM book\nORDER BY current_price DESC;');
    await page.locator('#sqlRunBtn').click();
    await page.waitForFunction(() => !!document.querySelector('#resultsContent table') && document.querySelector('#resultsContent').textContent.includes('Мастер и Маргарита'));
    await capture('sql-real-query');
    await page.goto(local.origin + '/api.html?domain=bookstore&level=middle', { waitUntil: 'networkidle' });
    await page.locator('#apiStartBtn').click();
    await page.locator('#apiAutoFormat').uncheck();
    await page.locator('#apiSource').fill('openapi: 3.1.0\ninfo:\n  title: Книжный каталог\n  version: 1.0.0\npaths:\n  /books:\n    get:\n      operationId: findBooks\n      summary: Найти книги\n      parameters:\n        - name: query\n          in: query\n          schema:\n            type: string\n      responses:\n        "200":\n          description: Список найденных книг\n          content:\n            application/json:\n              schema:\n                type: array\n                items:\n                  type: object\n                  required: [id, title, price]\n                  properties:\n                    id:\n                      type: string\n                      format: uuid\n                    title:\n                      type: string\n                    price:\n                      type: number\n                      minimum: 0\n');
    await page.locator('#apiValidateBtn').click();
    await page.waitForFunction(() => document.querySelector('#apiPreview').textContent.includes('/books') && document.querySelector('#apiPreview').textContent.includes('Найти книги'));
    await page.locator('#apiSource').evaluate(input => { input.scrollTop = 0; input.dispatchEvent(new Event('scroll')); });
    await capture('api-openapi-contract');
    assert.deepEqual(errors, []); assert.deepEqual(external, []); report.accepted = true;
  } catch (error) { report.failureType = error.name; report.failure = error.message.slice(0, 500); }
  finally {
    clearTimeout(timeout); await browser?.close().catch(() => {}); await new Promise(resolve => local.server.close(resolve));
    report.pageErrors = errors; report.externalOriginsAttempted = external;
    await writeFile(path.join(output, 'capture-report.json'), JSON.stringify(report, null, 2), { mode: 0o600, flag: 'wx' });
  }
  console.log(JSON.stringify({ accepted: report.accepted, output, captures }));
  process.exitCode = report.accepted ? 0 : 1;
}
