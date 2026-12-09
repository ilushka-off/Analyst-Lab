// Install only the public, version-verified layout output from the pinned CI recipe.
import { readFileSync, writeFileSync, mkdtempSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
if (args.length !== 2 || !/^https:\/\/github\.com\/ilushka-off\/Analyst-Lab\/actions\/runs\/[0-9]+$/.test(args[1])) {
  throw new Error('Usage: install.mjs ARTIFACT_DIRECTORY VERIFIED_GITHUB_ACTIONS_RUN_URL');
}
const [artifact, runUrl] = [path.resolve(args[0]), args[1]];
const root = fileURLToPath(new URL('../../', import.meta.url));
const target = path.join(root, 'frontend/src/vendor/plantuml');
const hash = data => createHash('sha256').update(data).digest('hex');
const lockPath = fileURLToPath(new URL('./sources.lock.json', import.meta.url));
const lockBytes = readFileSync(lockPath), lock = JSON.parse(lockBytes);
if (!readFileSync(path.join(artifact, 'sources.lock.json')).equals(lockBytes)) throw new Error('CI source lock differs from the reviewed local recipe');
const recipeFiles = ['Dockerfile', 'prepare.py', 'bundle.mjs', 'verify.mjs'];
const rows = readFileSync(path.join(artifact, 'recipe-sha256.txt'), 'utf8').trim().split(/\r?\n/);
if (rows.length !== recipeFiles.length) throw new Error('Unexpected CI recipe hash list');
for (const name of recipeFiles) {
  const row = rows.find(row => row.endsWith('scripts/plantuml-layout/' + name));
  if (!row || row.split(/\s+/)[0] !== hash(readFileSync(new URL('./' + name, import.meta.url)))) throw new Error('CI recipe differs: ' + name);
}
const sourceCommit = readFileSync(path.join(artifact, 'source-commit.txt'), 'utf8').trim();
if (!/^[a-f0-9]{40}$/.test(sourceCommit)) throw new Error('Invalid CI source commit');
const build = JSON.parse(readFileSync(path.join(artifact, 'build-inputs.json')));
if (build.profile !== lock.profile || build.toolchain.image !== lock.toolchain.image || build.toolchain.esbuild !== lock.toolchain.esbuild) throw new Error('Unexpected compiler/source profile');
for (const name of Object.keys(lock.sources)) {
  if (build.sources[name]?.sha256 !== lock.sources[name].sha256) throw new Error('Unexpected source input: ' + name);
}
// Read every input and the complete current vendor state before executing or writing.
const replace = ['viz-global.js', 'viz.LICENSE', 'graphviz.LICENSE', 'expat.LICENSE'];
const replacements = new Map(replace.map(name => [name, readFileSync(path.join(artifact, name))]));
const provenance = JSON.parse(readFileSync(path.join(target, 'provenance.json')));
if (provenance.engine?.version !== '1.2026.10') throw new Error('PlantUML parser changed; review compatibility before layout install');
for (const [name, expected] of Object.entries(provenance.sha256)) {
  if (hash(readFileSync(path.join(target, name))) !== expected) throw new Error('Existing vendor asset changed: ' + name);
}
const asset = path.join(artifact, 'viz-global.js');
if (hash(replacements.get('viz-global.js')) !== build.sha256) throw new Error('Layout asset hash differs from build record');
const temporary = mkdtempSync(path.join(tmpdir(), 'analyst-layout-install-'));
let proof;
try {
  const proofFile = path.join(temporary, 'proof.json');
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./verify.mjs', import.meta.url)), asset, proofFile], {encoding:'utf8'});
  if (result.status !== 0) throw new Error('Actual compiled layout verification failed; no vendor files changed');
  proof = JSON.parse(readFileSync(proofFile));
} finally { rmSync(temporary, {recursive:true, force:true}); }
if (proof.accepted !== true || proof.assetSha256 !== build.sha256) throw new Error('Actual layout proof differs');
for (const [name, bytes] of replacements) provenance.sha256[name] = hash(bytes);
proof = {...proof, ciRunUrl:runUrl, ciSourceCommit:sourceCommit, profile:lock.profile,
  sourceLockSha256:hash(lockBytes), toolchain:lock.toolchain, sourceArchives:lock.sources,
  memoryMaximumBytes:build.memoryMaximumBytes, upstreamReview:lock.upstreamReview,
  independentRebuildEquivalenceMeasured:false};
const proofBytes = Buffer.from(JSON.stringify(proof,null,2)+'\n');
replacements.set('layout-build-proof.json', proofBytes);
provenance.sha256['layout-build-proof.json'] = hash(proofBytes);
provenance.layout = {profile:lock.profile, wrapper:'Viz.js '+lock.versions.viz, graphviz:lock.versions.graphviz,
  expat:lock.versions.expat, sourceLockSha256:hash(lockBytes), buildProof:'layout-build-proof.json',
  note:'Reviewed custom static layout build; original PlantUML parser unchanged. Compiled versions checked by exported C API. Upstream non-public/TBA issue applicability is not certified absent.'};
replacements.set('provenance.json', Buffer.from(JSON.stringify(provenance,null,2)+'\n'));
// Stage all complete files first. Each rename is atomic; the provenance is last.
const staging = mkdtempSync(path.join(target, '.layout-install-'));
try {
  for (const [name, bytes] of replacements) writeFileSync(path.join(staging, name), bytes);
  for (const name of replacements.keys()) renameSync(path.join(staging, name), path.join(target, name));
} finally { rmSync(staging, {recursive:true, force:true}); }
console.log(JSON.stringify({installed:true,assetSha256:build.sha256,actualCompiledVersions:proof.actualCompiledVersions,ciRunUrl:runUrl,vendorParserChanged:false}));
