import { MODULES } from './assessment-catalog.js';

const moduleTitles = new Map(MODULES.map(module => [module.id, module.title]));
const statuses = new Set(['notStarted', 'inProgress', 'finished']);
const sorts = new Set(['updated-desc', 'updated-asc', 'title']);
const collator = new Intl.Collator('ru', { sensitivity: 'base', numeric: true });

function rows(runs) {
  return Array.isArray(runs) ? runs.filter(run => run && typeof run === 'object') : [];
}

function searchText(value) {
  return String(value ?? '').normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е');
}

function title(run) {
  return run.title || moduleTitles.get(run.lab) || 'Практическое задание';
}

function updatedAt(run) {
  const value = run.updatedAt;
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const timestamp = Number(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

/** Personal practice uses completion timestamps, never homework review states. */
export function practiceRunStatus(run) {
  if (run?.finishedAt != null) return 'finished';
  return run?.startedAt != null ? 'inProgress' : 'notStarted';
}

export function summarizePracticeRuns(runs) {
  const result = { total: 0, notStarted: 0, inProgress: 0, finished: 0 };
  for (const run of rows(runs)) {
    result.total++;
    result[practiceRunStatus(run)]++;
  }
  return result;
}

/** Search public exercise briefs while retaining catalog order and row identity. */
export function filterPracticeExercises(exercises, query = '') {
  const terms = searchText(query).trim().split(/\s+/).filter(Boolean);
  return rows(exercises).filter(exercise => {
    const text = searchText([exercise.title, exercise.description, exercise.lab, moduleTitles.get(exercise.lab)].filter(Boolean).join(' '));
    return terms.every(term => text.includes(term));
  });
}

/**
 * Filters owned practice metadata without changing the source array or rows.
 * Search terms match the work title, lab id and public lab title. Missing or
 * invalid update timestamps sort last in either date direction. Ties use title,
 * id and original order, so refreshing the same response does not shuffle rows.
 */
export function filterPracticeRuns(runs, { query = '', lab = '', status = '', sort = 'updated-desc' } = {}) {
  const terms = searchText(query).trim().split(/\s+/).filter(Boolean);
  const selectedStatus = statuses.has(status) ? status : '';
  const selectedSort = sorts.has(sort) ? sort : 'updated-desc';
  return rows(runs).map((run, index) => ({ run, index, updatedAt: updatedAt(run) }))
    .filter(({ run }) => {
      if (lab && run.lab !== lab) return false;
      if (selectedStatus && practiceRunStatus(run) !== selectedStatus) return false;
      const text = searchText([run.title, run.lab, moduleTitles.get(run.lab)].filter(Boolean).join(' '));
      return terms.every(term => text.includes(term));
    })
    .sort((a, b) => {
      if (selectedSort !== 'title') {
        if (a.updatedAt === null && b.updatedAt !== null) return 1;
        if (a.updatedAt !== null && b.updatedAt === null) return -1;
        if (a.updatedAt !== b.updatedAt) return selectedSort === 'updated-asc' ? a.updatedAt - b.updatedAt : b.updatedAt - a.updatedAt;
      }
      return collator.compare(title(a.run), title(b.run))
        || collator.compare(String(a.run.id ?? ''), String(b.run.id ?? ''))
        || a.index - b.index;
    })
    .map(({ run }) => run);
}
