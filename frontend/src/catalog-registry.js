/** Runtime public catalog. Kept separate from built-in exercise factories. */
const BUILTIN_IDS = new Set(['bookstore', 'booking', 'delivery', 'learning', 'warehouse']);
const IMPORT_LABS = new Set(['er', 'api', 'sequence', 'requirements', 'review', 'integration', 'state', 'bpmn', 'architecture', 'debug', 'test-design', 'change-impact', 'observability', 'data-flow', 'broker']);
const GRADES = new Set(['junior', 'middle', 'middle_plus', 'senior']);
let domains = new Map(), exercises = new Map(), snapshotDomains = new Map(), snapshotExercises = new Map();
const listeners = new Set();
const key = (lab, domainId, id) => JSON.stringify([lab, domainId, id]);
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
const text = (value, limit) => typeof value === 'string' && value.length <= limit;
const clone = value => JSON.parse(JSON.stringify(value));
function notify() { for (const listener of listeners) listener(); }

/** A bounded public snapshot lets saved work outlive package archival. */
export function normalizeDomainSnapshot(value, expectedId = value?.id) {
  if (!plain(value) || !id(value.id) || value.id !== expectedId || !text(value.title, 100) || !value.title.trim()
      || !text(value.summary ?? '', 6000)) return undefined;
  const strings = (items, max, length) => Array.isArray(items) && items.length <= max && items.every(item => text(item, length));
  if (!strings(value.rules ?? [], 100, 1000) || !strings(value.entities ?? [], 100, 1000)) return undefined;
  const normalized = { id: value.id, title: value.title, summary: value.summary ?? '', entities: [...(value.entities ?? [])], rules: [...(value.rules ?? [])] };
  return new TextEncoder().encode(JSON.stringify(normalized)).length <= 20000 ? normalized : undefined;
}
function normalizeExercise(value) {
  if (!plain(value) || !id(value.id) || !id(value.domainId) || !IMPORT_LABS.has(value.lab) || !GRADES.has(value.level)
      || !text(value.title, 100) || !value.title.trim() || !text(value.description, 6000) || !value.description.trim()
      || !Number.isInteger(value.minutes) || value.minutes < 1 || value.minutes > 180
      || !text(value.starter ?? '', 100000)) return undefined;
  // The server exposes only public task fields; copy rather than retaining response objects.
  const item = { id: value.id, domainId: value.domainId, lab: value.lab, level: value.level,
    title: value.title, description: value.description, minutes: value.minutes,
    starter: value.starter ?? '', format: value.format ?? 'markdown', checklist: [], changeRequest: '' };
  if (Array.isArray(value.checklist) && value.checklist.length <= 100 && value.checklist.every(x => text(x, 2000))) item.checklist = [...value.checklist];
  if (text(value.changeRequest, 6000)) item.changeRequest = value.changeRequest;
  for (const field of ['caseMaterials', 'reviewMaterials']) if (Array.isArray(value[field]) && value[field].length <= 50
    && value[field].every(x => plain(x) && text(x.title, 200) && text(x.source, 100000))) item[field] = clone(value[field]);
  for (const field of ['untimed', 'packageId', 'packageVersion']) if (['boolean', 'string', 'number'].includes(typeof value[field])) item[field] = value[field];
  return item;
}
export function installRuntimeCatalog(data) {
  if (!plain(data) || !Array.isArray(data.domains) || !Array.isArray(data.importedExercises)) throw new Error('Сервер вернул неполный каталог лабораторий.');
  const nextDomains = new Map(), nextExercises = new Map(), nextSnapshots = new Map(snapshotExercises);
  for (const value of data.domains) {
    if (BUILTIN_IDS.has(value?.id)) continue;
    const domain = normalizeDomainSnapshot(value);
    if (!domain) throw new Error('В каталоге некорректная предметная область.');
    nextDomains.set(domain.id, { ...domain, imported: true, archived: value.archived === true });
  }
  for (const value of data.importedExercises) {
    const item = normalizeExercise(value);
    if (!item || (!BUILTIN_IDS.has(item.domainId) && !nextDomains.has(item.domainId))) throw new Error('В каталоге некорректное импортированное задание.');
    if (value.snapshot === true) nextSnapshots.set(key(item.lab, item.domainId, item.id), item);
    else if (!nextDomains.get(item.domainId)?.archived) nextExercises.set(key(item.lab, item.domainId, item.id), item);
  }
  domains = nextDomains; exercises = nextExercises; snapshotExercises = nextSnapshots; notify();
}
export function resetCatalogRegistry() { domains.clear(); exercises.clear(); snapshotDomains.clear(); snapshotExercises.clear(); notify(); }
export function subscribeCatalog(listener) { listeners.add(listener); return () => listeners.delete(listener); }
export function registeredDomains({ activeOnly = false } = {}) { return [...domains.values()].filter(item => !activeOnly || !item.archived); }
export function registeredDomain(domainId) { return domains.get(domainId) || snapshotDomains.get(domainId); }
export function importedExercises(lab, domainId, level) { return [...exercises.values()].filter(item => item.lab === lab && item.domainId === domainId && (!level || item.level === level)).map(clone); }
export function importedExercise(lab, domainId, exerciseId) { const item = exercises.get(key(lab, domainId, exerciseId)) || snapshotExercises.get(key(lab, domainId, exerciseId)); return item ? clone(item) : undefined; }
export function registerDomainSnapshot(value) {
  const domain = normalizeDomainSnapshot(value);
  if (!domain) throw new Error('Некорректный снимок предметной области.');
  if (!BUILTIN_IDS.has(domain.id)) snapshotDomains.set(domain.id, { ...domain, imported: true, archived: true });
  return domain;
}
export function installRoomCatalog(config) {
  if (!plain(config)) return;
  if (config.domainSnapshot) registerDomainSnapshot(config.domainSnapshot);
  for (const stage of config.stages ?? []) {
    if (!stage?.exerciseSnapshot) continue;
    const item = normalizeExercise(stage.exerciseSnapshot);
    if (!item || item.id !== stage.exerciseId || item.lab !== stage.lab || item.domainId !== config.domainId) throw new Error('Снимок задания не соответствует сохранённой работе.');
    snapshotExercises.set(key(item.lab, item.domainId, item.id), item);
  }
}
export const isBuiltinDomain = domainId => BUILTIN_IDS.has(domainId);
