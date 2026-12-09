/** Fetch public briefs for one laboratory; identity is rechecked on every read. */
import { apiRequest } from './interview-client.js';

function catalogPath(lab, exerciseId, { domainId, grade, room } = {}) {
  if (!/^[a-z][a-z-]{0,40}$/.test(lab)) throw new Error('Выберите лабораторию.');
  const query = new URLSearchParams();
  if (domainId != null) query.set('domain', domainId);
  if (grade != null) query.set('grade', grade);
  if (room != null) query.set('room', room);
  return '/api/labs/' + encodeURIComponent(lab) + '/exercises' + (exerciseId == null ? '' : '/' + encodeURIComponent(exerciseId)) + (query.size ? '?' + query : '');
}

export async function fetchLabCatalog(lab, options = {}) {
  return apiRequest(catalogPath(lab, null, options), { token: options.token, signal: options.signal });
}

export async function fetchLabExercises(lab, options = {}) {
  return (await fetchLabCatalog(lab, options)).exercises;
}

export async function fetchLabExercise(lab, exerciseId, options = {}) {
  return (await apiRequest(catalogPath(lab, exerciseId, options), { token: options.token, signal: options.signal })).exercise;
}
