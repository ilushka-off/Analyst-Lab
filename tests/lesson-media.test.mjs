import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MEDIA_LIMITS, formatMediaSize, mediaFileType, mediaLimits, mediaUploadForm, safeMediaContentUrl, safeMediaUploadUrl, validateMediaFile } from '../frontend/src/media-utils.js';

const origin = 'http://localhost:8080';
const id = '123e4567-e89b-12d3-a456-426614174000';
const path = '/api/media/' + id + '/content';

test('lesson content can only point to its own authenticated application endpoint', () => {
  assert.equal(safeMediaContentUrl(id, path, origin), path);
  assert.equal(safeMediaContentUrl(id, origin + path, origin), path);
  for (const unsafe of ['https://minio.example/private/video.mp4', 'https://other.example' + path, '//other.example' + path, '/api/media/another/content', path + '?X-Amz-Signature=bearer', path + '#token', 'http://student:secret@localhost:8080' + path, 'javascript:alert(1)', path + '\n', path.replace('/api/', '/\\api/'), null]) {
    assert.equal(safeMediaContentUrl(id, unsafe, origin), null, JSON.stringify(unsafe));
  }
  for (const unsafeId of ['', '../uploads', '<img src=x>', 'invalid', null]) assert.equal(safeMediaContentUrl(unsafeId, path, origin), null);
});

test('upload target permits localhost development and HTTPS without embedded credentials', () => {
  assert.equal(safeMediaUploadUrl('http://localhost:9000/lesson-quarantine'), 'http://localhost:9000/lesson-quarantine');
  assert.equal(safeMediaUploadUrl('http://127.0.0.1:9000/bucket'), 'http://127.0.0.1:9000/bucket');
  assert.equal(safeMediaUploadUrl('http://[::1]:9000/bucket'), 'http://[::1]:9000/bucket');
  assert.equal(safeMediaUploadUrl('https://storage.example/bucket'), 'https://storage.example/bucket');
  for (const unsafe of ['http://storage.example/bucket', '//storage.example/bucket', '/api/media/content', 'https://user:pass@storage.example/bucket', 'https://storage.example/bucket#secret', 'javascript:alert(1)', 'https://storage.example/\nbucket', 'https://storage.example/\\bucket', null]) assert.equal(safeMediaUploadUrl(unsafe), null, JSON.stringify(unsafe));
});

test('file selection uses the supported extension and checks category-specific exact byte limits', () => {
  const document = { name: 'Методичка.PDF', size: DEFAULT_MEDIA_LIMITS.maxDocumentBytes, type: 'application/octet-stream' };
  assert.deepEqual(validateMediaFile(document), { name: document.name, size: document.size, mimeType: 'application/pdf', kind: 'document' });
  assert.equal(validateMediaFile({ name: 'recording.mp4', size: DEFAULT_MEDIA_LIMITS.maxVideoBytes }).kind, 'video');
  assert.throws(() => validateMediaFile({ ...document, size: document.size + 1 }), /слишком большой/);
  assert.throws(() => validateMediaFile({ name: 'recording.webm', size: DEFAULT_MEDIA_LIMITS.maxVideoBytes + 1 }), /слишком большой/);
  assert.equal(validateMediaFile({ name: 'notes.md', size: 12 }).mimeType, 'text/markdown');
  assert.equal(validateMediaFile({ name: 'notes.txt', size: 12 }).mimeType, 'text/plain');
});

test('invalid file metadata is rejected before an upload session is created', () => {
  for (const file of [null, { name: '', size: 12 }, { name: 'text.html', size: 12 }, { name: 'notes.pdf.exe', size: 12 }, { name: 'report.docx', size: 12 }, { name: 'notes\n.pdf', size: 12 }, { name: 'notes\u0085.pdf', size: 12 }, { name: '../notes.pdf', size: 12 }, { name: 'path\\notes.pdf', size: 12 }, { name: 'x'.repeat(177) + '.pdf', size: 12 }, { name: 'notes.pdf', size: 0 }, { name: 'notes.pdf', size: -1 }, { name: 'notes.pdf', size: Infinity }, { name: 'notes.pdf', size: 1.5 }]) assert.throws(() => validateMediaFile(file), undefined, JSON.stringify(file));
  assert.equal(validateMediaFile({ name: 'x'.repeat(176) + '.pdf', size: 12 }).kind, 'document');
  assert.equal(validateMediaFile({ name: '😀'.repeat(176) + '.pdf', size: 12 }).kind, 'document');
  assert.equal(mediaFileType('__proto__'), null);
  assert.throws(() => validateMediaFile({ name: 'clip.mp4', size: 12 }, { allowedTypes: ['application/pdf'] }), /не разрешён/);
});

test('server limits apply to client selection without trusting malformed limit values', () => {
  assert.equal(mediaLimits({ maxVideoBytes: 512 }).maxVideoBytes, 512);
  assert.throws(() => validateMediaFile({ name: 'clip.mp4', size: 513 }, { maxVideoBytes: 512 }), /слишком большой/);
  for (const invalid of [-1, 0, '512', Infinity, 1.2]) assert.equal(mediaLimits({ maxVideoBytes: invalid }).maxVideoBytes, DEFAULT_MEDIA_LIMITS.maxVideoBytes);
  assert.deepEqual(mediaLimits(null), DEFAULT_MEDIA_LIMITS);
});

test('presigned POST sends policy fields and the file last without interpreting values as markup', () => {
  const file = new File(['some notes'], 'notes.txt', { type: 'text/plain' });
  const upload = { method: 'POST', url: 'http://localhost:9000/private', fields: { key: 'random-id/source', Policy: 'base64-policy', 'X-Amz-Signature': 'private-upload-signature', 'Content-Type': 'text/plain' } };
  const form = mediaUploadForm(upload, file);
  assert.deepEqual([...form.keys()], ['key', 'Policy', 'X-Amz-Signature', 'Content-Type', 'file']);
  assert.equal(form.get('file').name, 'notes.txt');
  assert.equal(form.get('file').size, file.size);
  assert.equal(form.get('Policy'), 'base64-policy');
});

test('malformed upload specifications fail instead of sending a file to an untrusted target', () => {
  const file = new File(['text'], 'notes.txt');
  for (const upload of [null, { method: 'PUT', url: 'http://localhost:9000/bucket', fields: { key: 'x' } }, { method: 'POST', url: 'http://other.example/bucket', fields: { key: 'x' } }, { method: 'POST', url: 'http://localhost:9000/bucket', fields: [] }, { method: 'POST', url: 'http://localhost:9000/bucket', fields: { file: 'unexpected' } }, { method: 'POST', url: 'http://localhost:9000/bucket', fields: { key: 42 } }]) assert.throws(() => mediaUploadForm(upload, file));
});

test('display sizes are bounded and readable for empty, document and video sizes', () => {
  assert.equal(formatMediaSize(0), '0 Б');
  assert.equal(formatMediaSize(512), '512 Б');
  assert.equal(formatMediaSize(1024), '1 КБ');
  assert.equal(formatMediaSize(200 * 1024 * 1024), '200 МБ');
  assert.equal(formatMediaSize(NaN), 'Размер неизвестен');
});
