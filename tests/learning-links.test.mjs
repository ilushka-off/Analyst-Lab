import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { safeLearningReturnTo, safeLearningLabReturnTo, safeLearningVideo, updateLearningLabLinks } from '../frontend/src/learning-utils.js';

const origin = 'http://localhost:8791';

test('account return paths keep interview parameters and forbid origin/protocol changes', () => {
  assert.equal(safeLearningReturnTo('/interview?room=abc&account=1#stage-2', origin), '/interview?room=abc&account=1#stage-2');
  assert.equal(safeLearningReturnTo('/learning#lesson-a', origin), '/learning#lesson-a');
  for (const unsafe of [null, '', 'interview', 'https://evil.example/x', origin + '/learning', '//evil.example', '/\\evil.example/x', '/foo\nbar', '/foo\rbar', '/foo\tbar', '/foo bar', 'javascript:alert(1)', '/'.repeat(4001)]) {
    assert.equal(safeLearningReturnTo(unsafe, origin), null, JSON.stringify(unsafe));
  }
});

test('lesson videos allow HTTPS without embedded credentials or control characters', () => {
  assert.equal(safeLearningVideo('https://video.example/watch?id=12#time=3'), 'https://video.example/watch?id=12#time=3');
  for (const unsafe of ['', null, '/video', 'http://video.example', '//video.example', 'javascript:alert(1)', 'data:text/html,test', 'https://student:secret@video.example', 'https://video.example/\nwatch']) {
    assert.equal(safeLearningVideo(unsafe), null, JSON.stringify(unsafe));
  }
});

test('login preserves an inherited invitation fragment for the exact valid interview room without putting it into the query', () => {
  const room = '123e4567-e89b-12d3-a456-426614174000', fragment = '#access=' + 'A'.repeat(43);
  for (const pathname of ['/interview', '/interview.html']) {
    const target = pathname + '?room=' + room + '&mode=guest';
    const restored = safeLearningLabReturnTo(target, origin, fragment), url = new URL(restored, origin);
    assert.equal(restored, target + fragment);
    assert.equal(url.search, '?room=' + room + '&mode=guest');
    assert.equal(url.hash, fragment);
    assert.equal(url.search.includes('access'), false);
    assert.equal((url.pathname + url.search).includes('A'.repeat(43)), false, 'the capability must not reach an HTTP request target');
  }
});

test('invitation fragment recovery ignores malformed fragments and unrelated or ambiguous targets', () => {
  const room = '123e4567-e89b-12d3-a456-426614174000', target = '/interview?room=' + room, fragment = '#access=' + 'A'.repeat(43);
  for (const hash of [null, '', '#lesson-a', '#access=' + 'A'.repeat(42), '#access=' + 'A'.repeat(44), fragment + '&other=1', '#access=' + 'A'.repeat(42) + '/', '#access=%41' + 'A'.repeat(42)]) assert.equal(safeLearningLabReturnTo(target, origin, hash), target);
  for (const value of ['/lab?room=' + room, '/learning#lesson-a', '/interview', '/interview?room=invalid', target + '&room=' + room, target + '#stage-2']) assert.equal(safeLearningLabReturnTo(value, origin, fragment), value);
  for (const value of ['https://evil.example/interview?room=' + room, '//evil.example/interview?room=' + room, '/\\evil.example/interview?room=' + room]) assert.equal(safeLearningLabReturnTo(value, origin, fragment), null);
  const existing = target + '#access=' + 'B'.repeat(43);
  assert.equal(safeLearningLabReturnTo(existing, origin, fragment), existing, 'an explicit target fragment must never be replaced');
});

test('login preserves bounded ER, SQL and API task/answer fragments and legacy live invitations only in their fragment', () => {
  const paths = ['/', '/index.html', '/sql', '/sql.html', '/api', '/api.html'];
  const room = '123e4567-e89b-12d3-a456-426614174000';
  for (const pathname of paths) {
    const target = pathname + '?domain=booking&level=middle';
    for (const fragment of ['#task=j.ABC_-123', '#task=z.ABC_-123', '#answer=j.ABC_-123', '#answer=z.ABC_-123', '#live=' + room + '.candidate.' + 'A'.repeat(43), '#live=' + room + '.observer.' + 'B'.repeat(43)]) {
      const restored = safeLearningLabReturnTo(target, origin, fragment), url = new URL(restored, origin);
      assert.equal(restored, target + fragment);
      assert.equal(url.search, '?domain=booking&level=middle');
      assert.equal(url.hash, fragment);
      assert.equal(url.searchParams.has('task'), false); assert.equal(url.searchParams.has('answer'), false); assert.equal(url.searchParams.has('live'), false);
    }
  }
  const boundary = '#task=j.' + 'A'.repeat(199998);
  assert.ok(safeLearningLabReturnTo('/sql', origin, boundary).endsWith(boundary), 'the codec MAX_TOKEN boundary is inclusive and includes j./z.');
  assert.equal(safeLearningLabReturnTo('/sql', origin, boundary + 'A'), '/sql');
});

test('legacy fragment recovery rejects extra fields, invalid alphabets, incorrect roles and path mismatches without decoding', () => {
  const room = '123e4567-e89b-12d3-a456-426614174000', live = '#live=' + room + '.candidate.' + 'A'.repeat(43);
  for (const fragment of ['#task=j.', '#task=x.ABC', '#task=j.ABC&role=teacher', '#answer=z.ABC/DEF', '#task=j.%41', '#task=j.<script>', live + '&other=1', live.replace('.candidate.', '.admin.'), live.replace(room, 'invalid'), live.slice(0, -1), live + 'A']) {
    assert.equal(safeLearningLabReturnTo('/sql?domain=booking', origin, fragment), '/sql?domain=booking');
  }
  for (const target of ['/learning', '/learning#lesson-a', '/lab?lab=sequence', '/interview?room=' + room]) assert.equal(safeLearningLabReturnTo(target, origin, '#task=j.ABC'), target);
  assert.equal(safeLearningLabReturnTo('/api#existing', origin, live), '/api#existing');
  assert.equal(safeLearningLabReturnTo('https://evil.example/sql', origin, '#task=j.ABC'), null);
});

test('all public learning links to the labs default to login with a safe catalog return target', async () => {
  const html = await readFile(new URL('../frontend/src/learning.html', import.meta.url), 'utf8');
  const anchors = [...html.matchAll(/<a\b[^>]*>/g)].map(match => match[0]);
  const labLinks = anchors.filter(tag => /\bdata-labs-link\b/.test(tag));
  assert.equal(labLinks.length, 3, 'brand, header navigation and landing action must use the same gate');
  assert.equal(anchors.some(tag => /href="\/interview(?:["?#])/.test(tag)), false, 'no-JavaScript markup must not link directly to the lab catalog');
  for (const tag of labLinks) {
    const href = /href="([^"]+)"/.exec(tag)?.[1], url = new URL(href, origin);
    assert.equal(url.pathname, '/learning');
    assert.equal(safeLearningReturnTo(url.searchParams.get('returnTo'), origin), '/interview');
  }
  assert.match(html, /id="exploreLabsLink"[^>]*>Войти, чтобы открыть лаборатории →<\/a>/);
});

test('confirmed login unlocks all lab links and logout restores the login target without changing the brand', () => {
  const links = [false, false, true].map(cta => ({
    attributes: {}, textContent: cta ? 'Initial action' : 'Existing brand or header',
    setAttribute(name, value) { this.attributes[name] = value; },
    hasAttribute(name) { return name === 'data-labs-cta' && cta; },
  }));
  const root = { querySelectorAll(selector) { assert.equal(selector, '[data-labs-link]'); return links; } };
  for (const signedIn of [false, true, false]) {
    updateLearningLabLinks(root, signedIn);
    for (const link of links) assert.equal(link.attributes.href, signedIn ? '/interview' : '/learning?returnTo=%2Finterview');
    assert.equal(links[2].textContent, signedIn ? 'Посмотреть лаборатории →' : 'Войти, чтобы открыть лаборатории →');
    assert.equal(links[0].textContent, 'Existing brand or header');
  }
});
