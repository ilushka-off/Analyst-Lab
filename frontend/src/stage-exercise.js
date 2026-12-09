/** Resolve a saved stage from its public snapshot, without invoking a factory for a custom domain. */
import { getExercise, getModule, buildExercise } from './assessment-catalog.js';
import { getDomain } from './domains.js';
import { installRoomCatalog } from './catalog-registry.js';
export function resolveStageExercise(payload) {
  if (!payload || !getModule(payload.lab)) throw new Error('Лаборатория этапа не поддерживается.');
  installRoomCatalog({ domainId: payload.domainId, domainSnapshot: payload.domainSnapshot, stages: [payload] });
  if (!getDomain(payload.domainId)) throw new Error('Предметная область этапа не найдена.');
  const selected = payload.exerciseSnapshot || getExercise(payload.lab, payload.domainId, payload.exerciseId)
    || (!payload.exerciseId ? buildExercise(payload.lab, payload.domainId, payload.level) : undefined);
  if (!selected) throw new Error('Снимок задания недоступен. Откройте сохранённую работу заново.');
  return { ...selected,
    ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
    ...(typeof payload.description === 'string' ? { description: payload.description } : {}),
    ...(typeof payload.starter === 'string' && (payload.starter || (payload.lab !== 'broker' && !selected.id.startsWith('custom-'))) ? { starter: payload.starter } : {}),
    ...(Number.isFinite(payload.minutes) ? { minutes: payload.minutes } : {}),
    untimed: payload.untimed === true,
  };
}
