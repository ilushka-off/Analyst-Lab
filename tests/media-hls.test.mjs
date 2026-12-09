import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { mediaHlsRequest, mediaPlayback, mediaProcessingText, mediaStatusTitle, safeMediaHlsUrl } from '../frontend/src/media-utils.js';
import { mountMediaPlayer } from '../frontend/src/media-player.js';

const origin = 'http://localhost:8080', id = '123e4567-e89b-12d3-a456-426614174000';
const base = '/api/media/' + id, master = base + '/hls/master.m3u8';

test('HLS resources stay in one asset without query credentials, traversal or external hosts', () => {
  for (const resource of ['master.m3u8', 'v360/index.m3u8', 'v720/segment_00004.ts', 'v360/init.mp4', 'v360/segment0001.m4s']) {
    assert.equal(safeMediaHlsUrl(id, base + '/hls/' + resource, origin), base + '/hls/' + resource);
  }
  assert.equal(safeMediaHlsUrl(id, origin + master, origin, { masterOnly: true }), master);
  assert.equal(safeMediaHlsUrl(id, base + '/hls/v360/index.m3u8', origin, { masterOnly: true }), null);
  for (const value of ['https://other.example' + master, '//other.example' + master, 'http://user:pass@localhost:8080' + master, master + '?X-Amz-Signature=secret', master + '#key', master + '\n', base + '/hls/../hls/master.m3u8', base + '/hls/%2e%2e/hls/master.m3u8', base + '/hls/v360/../../content', base + '/hls/a\\b.ts', base + '/hls/index.html', base + '/hls/fragment.key', '/api/media/other/hls/master.m3u8', 'javascript:alert(1)', null]) assert.equal(safeMediaHlsUrl(id, value, origin), null, JSON.stringify(value));
});

test('HLS fetch never follows a redirect or forwards application secrets and keeps range', () => {
  const request = mediaHlsRequest(id, origin + base + '/hls/v360/seg000.ts', origin, {
    headers: { Range: 'bytes=0-100', Authorization: 'Bearer private', Cookie: 'private', 'X-Analyst-Media-Relay': 'private' },
  });
  assert.equal(request.credentials, 'same-origin'); assert.equal(request.mode, 'same-origin');
  assert.equal(request.redirect, 'error'); assert.equal(request.cache, 'no-store'); assert.equal(request.referrerPolicy, 'no-referrer');
  assert.equal(request.headers.get('range'), 'bytes=0-100');
  for (const name of ['Authorization', 'Cookie', 'X-Analyst-Media-Relay']) assert.equal(request.headers.get(name), null);
  assert.throws(() => mediaHlsRequest(id, 'https://storage.example/file.ts', origin), TypeError);
});

test('an invalid HLS manifest never silently falls back to another source', () => {
  assert.deepEqual(mediaPlayback(id, { kind: 'hls', url: master }, base + '/content', origin), { kind: 'hls', url: master });
  assert.deepEqual(mediaPlayback(id, undefined, base + '/content', origin), { kind: 'file', url: base + '/content' });
  assert.deepEqual(mediaPlayback(id, { kind: 'file', url: base + '/content' }, null, origin), { kind: 'file', url: base + '/content' });
  assert.equal(mediaPlayback(id, { kind: 'hls', url: 'https://storage.example/master.m3u8' }, base + '/content', origin), null);
  assert.equal(mediaPlayback(id, { kind: 'unexpected', url: base + '/content' }, base + '/content', origin), null);
});

test('AV and video phases report quarantine honestly without claiming a successful scan', () => {
  assert.equal(mediaStatusTitle({ status: 'processing', processingPhase: 'scanning', scanStatus: 'pending' }), 'Проверяем антивирусом');
  assert.equal(mediaStatusTitle({ status: 'processing', processingPhase: 'transcoding', scanStatus: 'clean' }), 'Готовим видео');
  assert.equal(mediaStatusTitle({ status: 'processing', processingPhase: 'uploading', scanStatus: 'clean' }), 'Сохраняем материал');
  assert.equal(mediaStatusTitle({ status: 'rejected', scanStatus: 'infected' }), 'Опасный файл');
  assert.equal(mediaStatusTitle({ status: 'processing', scanStatus: 'unavailable' }), 'Проверка недоступна');
  assert.match(mediaProcessingText({ processingPhase: 'scanning' }), /недоступен студентам/);
  assert.match(mediaProcessingText({ scanStatus: 'unavailable' }), /карантине/);
  assert.doesNotMatch(mediaProcessingText({ scanStatus: 'unavailable' }), /пройдена|чистый|безопасен/);
});

class Element extends EventTarget {
  constructor(tag, native) { super(); this.tagName = tag; this.children = []; this.attributes = new Map(); this.textContent = ''; this.hidden = false; this.value = ''; this.src = ''; this.native = native; this.loadCount = 0; this.pauseCount = 0; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  removeAttribute(name) { this.attributes.delete(name); if (name === 'src') this.src = ''; }
  canPlayType() { return this.native ? 'probably' : ''; }
  pause() { this.pauseCount++; }
  load() { this.loadCount++; }
}
function fakeDOM(t, native = false) {
  const previous = globalThis.document;
  globalThis.document = { createElement: tag => new Element(tag, native) };
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; });
}
function hlsFixture() {
  const instances = [];
  class Hls {
    static Events = { MANIFEST_PARSED: 'manifest', ERROR: 'error' };
    static isSupported() { return true; }
    constructor(config) { this.config = config; this.handlers = new Map(); this.levels = [{ height: 360 }, { height: 720 }]; this.destroyCount = 0; this.stopCount = 0; instances.push(this); }
    on(name, callback) { this.handlers.set(name, callback); }
    emit(name, value) { this.handlers.get(name)?.(name, value); }
    loadSource(url) { this.url = url; }
    attachMedia(video) { this.video = video; video.src = 'blob:local-media-source'; }
    stopLoad() { this.stopCount++; }
    destroy() { this.destroyCount++; }
  }
  return { instances, library: { default: Hls, FetchLoader: class {} }, Hls };
}

test('MSE player exposes auto/manual levels and cancels playback when disposed', async t => {
  fakeDOM(t); const fixture = hlsFixture();
  const player = mountMediaPlayer({ id, name: 'Lesson', playback: { kind: 'hls', url: master }, origin, loadHls: async () => fixture.library });
  await Promise.resolve();
  const instance = fixture.instances[0]; assert.ok(instance); assert.equal(instance.url, master);
  assert.equal(instance.config.enableWorker, false);
  instance.emit(fixture.Hls.Events.MANIFEST_PARSED);
  const tools = player.element.children[1], quality = tools.children[0].children[0];
  assert.equal(tools.hidden, false); assert.deepEqual(quality.children.map(option => option.textContent), ['Авто', '360p', '720p']);
  quality.value = '1'; quality.dispatchEvent(new Event('change')); assert.equal(instance.currentLevel, 1);
  const request = instance.config.fetchSetup({ url: origin + base + '/hls/v720/seg000.ts' }, {}); assert.equal(request.credentials, 'same-origin');
  player.dispose(); player.dispose(); assert.equal(instance.destroyCount, 1); assert.equal(player.video.src, '');
  await assert.rejects(instance.config.fetchSetup({ url: origin + master }, {}));
});

test('native HLS avoids loading JS and late library imports cannot resurrect a disposed player', async t => {
  fakeDOM(t, true);
  const native = mountMediaPlayer({ id, playback: { kind: 'hls', url: master }, origin, loadHls: () => { throw new Error('Should use native HLS'); } });
  assert.equal(native.video.src, master); native.dispose(); assert.equal(native.video.src, '');
  fakeDOM(t, false); const fixture = hlsFixture(); let resolve;
  const late = mountMediaPlayer({ id, playback: { kind: 'hls', url: master }, origin, loadHls: () => new Promise(done => { resolve = done; }) });
  late.dispose(); resolve(fixture.library); await Promise.resolve(); assert.equal(fixture.instances.length, 0);
});

test('access-denied or fatal HLS errors stop media once without a retry loop', async t => {
  fakeDOM(t); const fixture = hlsFixture();
  const player = mountMediaPlayer({ id, playback: { kind: 'hls', url: master }, origin, loadHls: async () => fixture.library });
  await Promise.resolve(); const instance = fixture.instances[0];
  instance.emit(fixture.Hls.Events.ERROR, { response: { code: 403 }, fatal: false });
  instance.emit(fixture.Hls.Events.ERROR, { response: { code: 403 }, fatal: true });
  assert.equal(instance.stopCount, 1); assert.equal(instance.destroyCount, 1); assert.equal(player.video.src, '');
  assert.match(player.element.children[3].textContent, /недоступно/);
});

test('vendored HLS library is pinned with its original license and recorded digest', async () => {
  const version = JSON.parse(await readFile(new URL('../frontend/src/vendor/hls/version.json', import.meta.url), 'utf8'));
  const source = await readFile(new URL('../frontend/src/vendor/hls/hls.min.mjs', import.meta.url));
  assert.equal(version.version, '1.7.4'); assert.equal(version.license, 'Apache-2.0');
  assert.equal(createHash('sha256').update(source).digest('hex'), version.sha256);
  assert.match(await readFile(new URL('../frontend/src/vendor/hls/LICENSE', import.meta.url), 'utf8'), /Apache License/);
});
