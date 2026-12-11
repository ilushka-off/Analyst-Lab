import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAINS, getDomain, isDomainId } from '../frontend/src/domains.js';
import { getExercises, getExercise, buildExercise, getLegacyStarter } from '../frontend/src/assessment-catalog.js';
import { installRuntimeCatalog, registerDomainSnapshot, normalizeDomainSnapshot } from '../frontend/src/catalog-registry.js';
import { resetRuntimeCatalog, refreshRuntimeCatalog, ensureRuntimeCatalog, getActiveDomains, installRoomCatalog, bootstrapRuntimeCatalog } from '../frontend/src/runtime-catalog.js';
import { resolveStageExercise } from '../frontend/src/stage-exercise.js';
import { EmbeddedSession } from '../frontend/src/embedded-session.js';
import { encodePayload, decodePayload, validatePayload } from '../frontend/src/codec.js';
import { encodeApiPayload, decodeApiPayload, validateApiPayload } from '../frontend/src/api-share.js';
import { getApiExercise } from '../frontend/src/api-data.js';
import { trainingExercisePreview } from '../frontend/src/training-preview.js';
const domain = { id: 'custom-hospital', title: 'Клиника', summary: 'Запись на приём и медицинское оборудование.', entities: ['Приём', 'Кабинет'], rules: ['Один кабинет не принимает два приёма одновременно.'] };
const labs = ['er', 'api', 'sequence', 'requirements', 'review', 'integration', 'state', 'bpmn', 'architecture', 'debug', 'test-design', 'change-impact', 'observability', 'data-flow', 'broker'];
const exercise = lab => ({ id: 'custom-clinic-' + lab.replaceAll('-', '_'), lab, domainId: domain.id, level: 'middle_plus', title: 'Конкурентное бронирование кабинета', description: 'Опишите поведение при одновременной записи на один кабинет. Обработайте повтор запроса и предложите проверку результата.', minutes: 20, starter: lab === 'er' ? 'Table visits {\n id uuid [pk]\n}' : lab === 'api' ? 'openapi: 3.1.0\npaths: {}' : '', format: ({ er: 'dbml', api: 'yaml', sequence: 'plantuml', integration: 'yaml', state: 'json', bpmn: 'xml', architecture: 'plantuml', 'data-flow': 'plantuml', broker: 'json' })[lab] || 'markdown', checklist: ['Проверен конфликт записи.'], changeRequest: 'Добавилось несколько филиалов.' });
const catalog = (rows = labs.map(exercise), metadata = domain) => ({ domains: [metadata], importedExercises: rows });
const stage = lab => ({ id: 'stage-one', lab, exerciseId: exercise(lab).id, level: 'middle_plus', title: exercise(lab).title, description: exercise(lab).description, minutes: 20, exerciseSnapshot: exercise(lab) });
test.afterEach(() => resetRuntimeCatalog());

test('all importable labs use public imported rows, while built-in factories remain isolated', () => {
  const reference = DOMAINS;
  installRuntimeCatalog(catalog());
  assert.strictEqual(DOMAINS, reference);
  assert.equal(getActiveDomains().length, 6);
  assert.equal(isDomainId(domain.id), true);
  assert.deepEqual(normalizeDomainSnapshot(getDomain(domain.id)), domain);
  for (const lab of labs) {
    assert.deepEqual(getExercises(lab, domain.id), [exercise(lab)], lab);
    assert.equal(buildExercise(lab, domain.id, 'junior'), undefined, lab);
    assert.deepEqual(buildExercise(lab, domain.id, 'middle_plus'), exercise(lab));
    assert.deepEqual(getExercise(lab, domain.id, exercise(lab).id), exercise(lab));
    assert.equal(getLegacyStarter(lab, domain.id, exercise(lab).id), '');
  }
  assert.deepEqual(getExercises('sql', domain.id), []);
  assert.deepEqual(getExercises('customer', domain.id), []);
  assert.deepEqual(getExercises('sequence', 'missing-domain'), []);
  assert.equal(getExercise('er', domain.id, 'er-bookstore-middle'), undefined);
  assert.equal(getExercises('er', 'bookstore').length, 4);
  const value = getExercise('er', domain.id, exercise('er').id); value.checklist[0] = 'changed';
  assert.equal(getExercise('er', domain.id, value.id).checklist[0], 'Проверен конфликт записи.');
});

test('imports can extend an existing domain without changing another laboratory or built-in ids', () => {
  const extra = { ...exercise('api'), domainId: 'bookstore' };
  installRuntimeCatalog({ domains: [], importedExercises: [extra] });
  assert.equal(DOMAINS.length, 5);
  assert.equal(getExercises('api', 'bookstore').length, 5);
  assert.equal(getExercises('er', 'bookstore').length, 4);
  assert.equal(getExercise('api', 'bookstore', extra.id).description, extra.description);
});

test('archive removes new selections but frozen ER/API/generic stages keep their exact brief and materials', () => {
  installRuntimeCatalog(catalog());
  const review = { ...stage('review'), exerciseSnapshot: { ...exercise('review'), reviewMaterials: [{ title: 'Исходный контракт', source: 'ошибочный контракт' }] } };
  const config = { domainId: domain.id, domainSnapshot: domain, stages: [stage('er'), stage('api'), review] };
  installRoomCatalog(config);
  installRuntimeCatalog(catalog([], { ...domain, archived: true }));
  assert.equal(DOMAINS.some(item => item.id === domain.id), false);
  assert.deepEqual(getExercises('er', domain.id), []);
  assert.equal(getDomain(domain.id).title, 'Клиника');
  assert.equal(getExercise('er', domain.id, exercise('er').id).description, exercise('er').description);
  assert.equal(getApiExercise(exercise('api').id, domain.id).description, exercise('api').description);
  const resolved = resolveStageExercise({ ...review, domainId: domain.id, domainSnapshot: domain, title: 'Условие сохранённой работы' });
  assert.equal(resolved.id, exercise('review').id);
  assert.equal(resolved.title, 'Условие сохранённой работы');
  assert.equal(resolved.reviewMaterials[0].source, 'ошибочный контракт');
  assert.throws(() => resolveStageExercise({ ...review, exerciseSnapshot: undefined, exerciseId: 'missing', domainId: domain.id }), /Снимок задания недоступен/);
  assert.throws(() => installRoomCatalog({ ...config, stages: [{ ...stage('er'), exerciseId: 'another-task' }] }), /не соответствует/);
});

test('ER and API self-contained links survive catalog removal without changing old wire formats', async () => {
  installRuntimeCatalog(catalog());
  const er = { version: 1, kind: 'answer', task: { id: 'clinic-work', title: exercise('er').title, description: exercise('er').description, duration: 20, domainId: domain.id, exerciseId: exercise('er').id, level: 'middle_plus', domainSnapshot: domain }, answer: { code: 'Table visits {\n id uuid [pk]\n}', notes: 'Моё решение', positions: {}, startedAt: null, finishedAt: null } };
  const api = { version: 1, kind: 'api-answer', task: { id: 'clinic-api-work', title: exercise('api').title, description: exercise('api').description, minutes: 20, domainId: domain.id, exerciseId: exercise('api').id, level: 'middle_plus', domainSnapshot: domain }, answer: { source: 'openapi: 3.1.0\npaths: {}', format: 'yaml', notes: '', startedAt: null, finishedAt: null } };
  const erLink = await encodePayload(er), apiLink = await encodeApiPayload(api);
  resetRuntimeCatalog(); assert.equal(getDomain(domain.id), undefined);
  const restoredEr = await decodePayload(erLink), restoredApi = await decodeApiPayload(apiLink);
  assert.deepEqual(restoredEr, validatePayload(er));
  assert.deepEqual(restoredApi, validateApiPayload(api));
  registerDomainSnapshot(restoredEr.task.domainSnapshot);
  assert.equal(getDomain(domain.id).title, domain.title);
  assert.equal(DOMAINS.length, 5, 'historical metadata is never offered for a new selection');
  assert.throws(() => validatePayload({ ...er, task: { ...er.task, domainSnapshot: { ...domain, id: 'different' } } }), /снимок/);
  assert.throws(() => validateApiPayload({ ...api, task: { ...api.task, domainSnapshot: { ...domain, rules: ['x'.repeat(2001)] } } }), /снимок/);
});

for (const lab of ['er', 'api']) test(`embedded ${lab} registers frozen metadata before decoding its task`, async t => {
  const bridge = Object.create(EmbeddedSession.prototype);
  let loaded;
  Object.assign(bridge, { lab, _ready: false, _applying: false, _configured: false, _resolve() {}, getState: () => ({}), onLoad: value => { loaded = value; } });
  await bridge.configure({ ...stage(lab), stageId: 'stage-one', taskId: 'clinic-room-stage', domainId: domain.id, domainSnapshot: domain, role: 'observer', readOnly: true, artifact: null });
  t.after(() => clearTimeout(bridge._deadlineTimer));
  assert.equal(loaded.taskPayload.task.domainId, domain.id);
  assert.deepEqual(loaded.taskPayload.task.domainSnapshot, domain);
  assert.equal(getExercise(lab, domain.id, exercise(lab).id).description, exercise(lab).description);
  assert.equal(bridge.writable, false);
  assert.equal(loaded.state.snapshot.answer[lab === 'er' ? 'code' : 'source'], exercise(lab).starter);
});

test('administrator preview keeps the imported domain, exercise, grade and editor route', () => {
  installRuntimeCatalog(catalog());
  for (const lab of ['er', 'api', 'sequence', 'broker']) {
    const url = new URL(trainingExercisePreview({ ...exercise(lab), hidden: false }, { role: 'admin' }), 'https://school.test');
    assert.equal(url.searchParams.get('domain'), domain.id);
    assert.equal(url.searchParams.get('exercise'), exercise(lab).id);
    assert.equal(url.searchParams.get('level'), 'middle_plus');
    assert.equal(url.pathname, lab === 'er' ? '/' : lab === 'api' ? '/api.html' : '/lab.html');
  }
});

test('catalog refresh is atomic and responses from before logout cannot restore old rows', async () => {
  let resolve;
  const stale = refreshRuntimeCatalog({ request: () => new Promise(done => { resolve = done; }) });
  resetRuntimeCatalog(); resolve(catalog());
  assert.equal(await stale, false);
  assert.equal(DOMAINS.length, 5);
  let calls = 0;
  const request = async (path, options) => { calls++; assert.equal(path, '/api/catalog?room=room-one'); assert.equal(options.token, 'capability'); return catalog(); };
  await refreshRuntimeCatalog({ room: 'room-one', token: 'capability', request });
  await ensureRuntimeCatalog({ room: 'room-one', token: 'capability', request });
  assert.equal(calls, 1);
  assert.equal(DOMAINS.length, 6);
  assert.throws(() => installRuntimeCatalog(catalog([{ ...exercise('api'), lab: 'sql' }])), /некорректное импортированное/);
  assert.equal(getExercises('api', domain.id).length, 1, 'a malformed response does not partially replace the catalog');
  resetRuntimeCatalog(); assert.equal(isDomainId(domain.id), false);
});

test('standalone bootstrap loads metadata before a custom route is interpreted; guest frames wait for their parent', async t => {
  const previous = globalThis.location;
  globalThis.location = { href: 'https://school.test/lab.html?lab=sequence&domain=custom-hospital' };
  t.after(() => { globalThis.location = previous; });
  let calls = 0;
  await bootstrapRuntimeCatalog({ request: async () => { calls++; return catalog(); } });
  assert.equal(calls, 1);
  assert.equal(isDomainId(new URL(location.href).searchParams.get('domain')), true);
  resetRuntimeCatalog();
  globalThis.location = { href: 'https://school.test/guest-lab/room-one/er?embed=1&domain=custom-hospital' };
  await bootstrapRuntimeCatalog({ request: async () => { throw new Error('guest frame must not request the unscoped catalog'); } });
  assert.equal(isDomainId(domain.id), false);
});


test('room-scoped bootstrap retains an archived snapshot before the room configure message arrives', async () => {
  const row = { ...exercise('api'), snapshot: true };
  await refreshRuntimeCatalog({ room: 'saved-room', request: async () => catalog([row], { ...domain, archived: true }) });
  assert.equal(getDomain(domain.id).title, domain.title);
  assert.equal(DOMAINS.some(item => item.id === domain.id), false);
  assert.deepEqual(getExercises('api', domain.id), []);
  assert.equal(getExercise('api', domain.id, row.id).description, row.description);
  assert.equal(getApiExercise(row.id, domain.id).id, row.id);
});
