import { copyFileSync, cpSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
mkdirSync(new URL('../frontend/src/vendor/', import.meta.url), { recursive: true });
for (const [source, target] of [
  ['dist/sql-wasm.js', 'sql-wasm.js'],
  ['dist/sql-wasm.wasm', 'sql-wasm.wasm'],
  ['LICENSE', 'sql.js.LICENSE']
]) {
  copyFileSync(new URL(`../node_modules/sql.js/${source}`, import.meta.url), new URL(`../frontend/src/vendor/${target}`, import.meta.url));
}
const pgSource = new URL('../node_modules/@electric-sql/pglite/dist/', import.meta.url);
const pgTarget = new URL('../frontend/src/vendor/pglite/', import.meta.url);
mkdirSync(pgTarget, { recursive: true });
for (const name of readdirSync(pgSource)) {
  if (/\.(js|wasm|data)$/.test(name)) copyFileSync(new URL(name, pgSource), new URL(name, pgTarget));
}
copyFileSync(new URL('../node_modules/@electric-sql/pglite/LICENSE', import.meta.url), new URL('LICENSE', pgTarget));
cpSync(new URL('../node_modules/yaml/browser/dist/', import.meta.url), new URL('../frontend/src/vendor/yaml/', import.meta.url), { recursive: true });
copyFileSync(new URL('../node_modules/yaml/LICENSE', import.meta.url), new URL('../frontend/src/vendor/yaml/LICENSE', import.meta.url));
const formatterTarget = new URL('../frontend/src/vendor/sql-formatter/', import.meta.url);
mkdirSync(formatterTarget, { recursive: true });
copyFileSync(new URL('../node_modules/sql-formatter/dist/sql-formatter.min.js', import.meta.url), new URL('sql-formatter.min.js', formatterTarget));
copyFileSync(new URL('../node_modules/sql-formatter/LICENSE', import.meta.url), new URL('LICENSE', formatterTarget));
const mermaidSource = new URL('../node_modules/mermaid/dist/', import.meta.url);
const mermaidTarget = new URL('../frontend/src/vendor/mermaid/', import.meta.url);
function copyModules(source, target) {
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.isDirectory()) copyModules(new URL(entry.name + '/', source), new URL(entry.name + '/', target));
    else if (entry.name.endsWith('.mjs')) copyFileSync(new URL(entry.name, source), new URL(entry.name, target));
  }
}
copyModules(mermaidSource, mermaidTarget);
writeFileSync(new URL('mermaid.js', mermaidTarget), "export { default } from './mermaid.esm.min.mjs';\n");
copyFileSync(new URL('../node_modules/mermaid/LICENSE', import.meta.url), new URL('LICENSE', mermaidTarget));
const bpmnTarget = new URL('../frontend/src/vendor/bpmn/', import.meta.url);
mkdirSync(bpmnTarget, { recursive: true });
copyFileSync(new URL('../node_modules/bpmn-js/dist/bpmn-modeler.production.min.js', import.meta.url), new URL('bpmn-modeler.js', bpmnTarget));
cpSync(new URL('../node_modules/bpmn-js/dist/assets/', import.meta.url), new URL('assets/', bpmnTarget), { recursive: true });
copyFileSync(new URL('../node_modules/bpmn-js/LICENSE', import.meta.url), new URL('LICENSE', bpmnTarget));
await import('./sync-plantuml.mjs');
console.log('Pinned SQL, YAML, formatter, Mermaid, PlantUML and BPMN browser runtimes copied to frontend/src/vendor.');
