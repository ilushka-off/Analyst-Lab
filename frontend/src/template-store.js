/** Saved interview templates belong to an account on this browser. */
const LEGACY_KEY = 'analyst-lab:templates:v2';
const LIMIT = 20;
const keyFor = accountId => {
  if (typeof accountId !== 'string' || !accountId || accountId.length > 128) throw new Error('Войдите в учётную запись перед сохранением шаблона.');
  return 'analyst-lab:templates:v3:' + accountId;
};
function valid(entry) {
  return entry && typeof entry === 'object' && Number.isFinite(entry.savedAt)
    && entry.config && typeof entry.config === 'object'
    && typeof entry.config.title === 'string' && entry.config.title.length <= 160
    && Array.isArray(entry.config.stages) && entry.config.stages.length >= 1 && entry.config.stages.length <= 10
    && entry.config.stages.every(stage => stage && typeof stage.lab === 'string' && typeof stage.title === 'string' && typeof stage.description === 'string');
}
function read(storage, key) {
  try {
    const raw = storage.getItem(key);
    if (!raw || raw.length > 4000000) return [];
    const values = JSON.parse(raw);
    return Array.isArray(values) ? values.filter(valid).slice(0, LIMIT) : [];
  } catch { return []; }
}
function unique(values) {
  const seen = new Set();
  return values.filter(valid).filter(entry => {
    const key = JSON.stringify(entry.config);
    if (seen.has(key)) return false;
    seen.add(key); return true;
  }).slice(0, LIMIT);
}
export function loadAccountTemplates(storage, accountId) { return accountId ? read(storage, keyFor(accountId)) : []; }
export function saveAccountTemplates(storage, accountId, values) {
  const entries = unique(values); storage.setItem(keyFor(accountId), JSON.stringify(entries)); return entries;
}
export function removeAccountTemplate(storage, accountId, entry) {
  const match = JSON.stringify(entry);
  return saveAccountTemplates(storage, accountId, loadAccountTemplates(storage, accountId).filter(value => JSON.stringify(value) !== match));
}
export function hasLegacyTemplates(storage) { return read(storage, LEGACY_KEY).length > 0; }
export function importLegacyTemplates(storage, accountId) {
  const current = loadAccountTemplates(storage, accountId);
  return saveAccountTemplates(storage, accountId, [...current, ...read(storage, LEGACY_KEY)]);
}
