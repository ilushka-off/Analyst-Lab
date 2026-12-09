/** Exact administrator preview links. Hidden exercises remain unavailable for new work. */
import { MODULES, DOMAINS, getExercise } from './assessment-catalog.js';

const dedicatedPages = Object.freeze({ er: '/', sql: '/sql.html', api: '/api.html' });

export function trainingExercisePreview(row, user) {
  if (user?.role !== 'admin' || !row || row.hidden !== false) return null;
  if (!MODULES.some(module => module.id === row.lab) || !DOMAINS.some(domain => domain.id === row.domainId)) return null;
  if (typeof row.id !== 'string' || typeof row.level !== 'string') return null;
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(row.id) || !['junior', 'middle', 'middle_plus', 'senior'].includes(row.level)) return null;
  const known = getExercise(row.lab, row.domainId, row.id);
  if (known ? known.level !== row.level : !row.id.startsWith('custom-') || typeof row.title !== 'string' || typeof row.description !== 'string') return null;
  const params = new URLSearchParams({ domain: row.domainId, level: row.level, exercise: row.id });
  const path = dedicatedPages[row.lab] || '/lab.html';
  if (!Object.hasOwn(dedicatedPages, row.lab)) params.set('lab', row.lab);
  return path + '?' + params;
}
