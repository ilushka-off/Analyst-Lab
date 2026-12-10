/**
 * One-time/build-time export of the existing authoritative exercise catalogue.
 * Python/Go runtime consumes the JSON; no JavaScript server is needed.
 * The assessment data is private. Never copy backend/data into frontend/dist.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { MODULES, DOMAINS, LEVELS, getExercises, buildExercise } from '../../frontend/src/assessment-catalog.js';
import { getRubric, getInterviewerMaterials } from '../legacy/node/server/assessment-rubrics.js';

const target = new URL('../data/catalog.json', import.meta.url);
const key = (...parts) => parts.join(':');
const plain = value => JSON.parse(JSON.stringify(value));

export function exportCatalog() {
  const exercisesByLabDomain = {}, defaults = {}, assessments = {};
  let exerciseCount = 0;
  for (const module of MODULES) {
    for (const domain of DOMAINS) {
      const exercises = getExercises(module.id, domain.id);
      exercisesByLabDomain[key(module.id, domain.id)] = plain(exercises);
      exerciseCount += exercises.length;
      for (const grade of LEVELS) {
        const exercise = buildExercise(module.id, domain.id, grade.id);
        if (!exercise) throw new Error(`Missing default exercise: ${key(module.id, domain.id, grade.id)}`);
        defaults[key(module.id, domain.id, grade.id)] = exercise.id;
      }
      for (const exercise of exercises) {
        for (const grade of LEVELS) {
          const rubric = getRubric(module.id, domain.id, exercise.id, grade.id);
          const materials = getInterviewerMaterials(module.id, domain.id, exercise.id, grade.id);
          if (!rubric || !materials) throw new Error(`Missing assessment data: ${key(module.id, domain.id, exercise.id, grade.id)}`);
          assessments[key(module.id, domain.id, exercise.id, grade.id)] = { rubric: plain(rubric), materials: plain(materials) };
        }
      }
    }
  }
  const payload = {
    schemaVersion: 1,
    counts: { modules: MODULES.length, domains: DOMAINS.length, grades: LEVELS.length, exercises: exerciseCount, assessments: Object.keys(assessments).length },
    modules: plain(MODULES),
    domains: DOMAINS.map(({ id, title, datasetId, summary, entities, rules }) => ({ id, title, datasetId, summary, entities: plain(entities), rules: plain(rules) })),
    grades: plain(LEVELS),
    exercisesByLabDomain,
    defaults,
    assessments,
  };
  const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return { ...payload, fingerprint };
}

const catalog = exportCatalog();
if (catalog.counts.modules !== 17 || catalog.counts.domains !== 5 || catalog.counts.grades !== 4 || catalog.counts.exercises !== 368) {
  throw new Error(`Unexpected catalogue coverage: ${JSON.stringify(catalog.counts)}`);
}
const serialized = JSON.stringify(catalog, null, 2) + '\n';
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== serialized) throw new Error('Exported catalogue differs from the authoritative source. Run node backend/tools/export_catalog.mjs.');
} else {
  await mkdir(new URL('./', target), { recursive: true });
  const temporary = new URL('./catalog.json.tmp', target);
  await writeFile(temporary, serialized);
  await rename(temporary, target);
}
console.log(JSON.stringify({ result: 'PASS', checkOnly: process.argv.includes('--check'), path: fileURLToPath(target), bytes: Buffer.byteLength(serialized), fingerprint: catalog.fingerprint, counts: catalog.counts }));
