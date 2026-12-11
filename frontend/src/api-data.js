import { DOMAINS } from './domains.js';
import { getExercises, getExercise, buildExercise } from './assessment-catalog.js';

/** Public exercise briefs. Starters intentionally contain no API operations. */
export const API_STARTER = `openapi: 3.1.0
info:
  title: Новый API
  version: 1.0.0
paths: {}
`;

export const API_EXERCISES = DOMAINS.map(domain => domain.apiExercise).filter(Boolean);

// Kept for old links and ?exercise=profile; never displayed as a sixth domain.
export const LEGACY_API_EXERCISES = [
  {
    id: 'profile',
    title: 'API профиля клиента',
    minutes: 15,
    description: 'Опишите контракт работы с профилем клиента в OpenAPI 3.1.\n\nНужно получить профиль по идентификатору и частично обновить его. Профиль содержит идентификатор, имя, email и телефон. Идентификатор изменять нельзя. Если поле не передано при обновлении, его значение сохраняется; отдельно определите, какие поля можно очистить через null.\n\nВыберите методы и пути, разделите схемы чтения и обновления, задайте ограничения полей и ответы. Предусмотрите отсутствие профиля, некорректный email и попытку изменения недоступного поля. Реализовывать сервер не нужно.',
    checklist: [
      'Есть получение профиля и отдельная операция частичного обновления.',
      'Схема обновления не требует передачи всех полей профиля.',
      'Идентификатор недоступен для изменения; чтение и запись описаны последовательно.',
      'Различаются отсутствие поля в запросе и явный null, заданы правила очистки.',
      'Успешные ответы и ошибки описаны со схемами и подходящими HTTP-статусами.',
    ],
    starterYaml: API_STARTER.replace('Новый API', 'Профиль клиента'),
  }
];

export function getApiExercise(id, domainId) {
  if (id === 'profile' && (domainId === undefined || domainId === 'bookstore')) return { ...LEGACY_API_EXERCISES[0], level: 'middle' };
  if (domainId !== undefined) {
    const item = getExercise('api', domainId, id);
    return item ? { ...item, starterYaml: item.starter || '' } : undefined;
  }
  const domains = domainId === undefined ? DOMAINS : DOMAINS.filter(item => item.id === domainId);
  for (const domain of domains) {
    const item = getExercises('api', domain.id).find(item => item.id === id);
    if (item) return { ...item, starterYaml: '' };
  }
  return undefined;
}

export function getApiExercises(domainId, level) {
  return getExercises('api', domainId).filter(item => !level || item.level === level).map(item => ({ ...item, starterYaml: '' }));
}

export function getDefaultApiTask(domainId = 'bookstore', exerciseId, level = 'middle') {
  const item = getApiExercise(exerciseId, domainId) || buildExercise('api', domainId, level);
  if (!item) throw new Error('Предметная область API-задания не поддерживается.');
  const task = { id: `api-${item.id}-v1`, title: item.title, description: item.description, minutes: item.minutes, exerciseId: item.id, domainId };
  // Keep the historic metadata shape for default middle/profile drafts.
  if (item.level !== 'middle') task.level = item.level;
  return task;
}

export const DEFAULT_API_TASK = getDefaultApiTask();

/** Small syntax example, unrelated to the domain exercise solutions. */
export const API_HELP_EXAMPLE = `openapi: 3.1.0
info:
  title: Список задач
  version: 1.0.0
paths:
  /tasks:
    get:
      summary: Получить задачи
      operationId: listTasks
      responses:
        '200':
          description: Список задач
          content:
            application/json:
              schema:
                type: array
                items:
                  $ref: '#/components/schemas/Task'
components:
  schemas:
    Task:
      type: object
      required: [id, title]
      properties:
        id:
          type: string
          format: uuid
        title:
          type: string
        completed:
          type: boolean
`;
