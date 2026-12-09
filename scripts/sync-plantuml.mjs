import { copyFileSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { build, version as esbuildVersion } from 'esbuild';

const source = new URL('../node_modules/@plantuml/core/', import.meta.url);
const target = new URL('../frontend/src/vendor/plantuml/', import.meta.url);
const xmlSource = new URL('../node_modules/@xmldom/xmldom/', import.meta.url);
const expected = [['PlantUML', source, '1.2026.10'], ['XML DOM', xmlSource, '0.9.12']];
for (const [name, directory, version] of expected) {
  if (JSON.parse(readFileSync(new URL('package.json', directory), 'utf8')).version !== version) {
    throw new Error(`${name}: run npm ci to restore the pinned version ${version}.`);
  }
}
const hashFile = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const provenance = JSON.parse(readFileSync(new URL('provenance.json', target), 'utf8'));
const layout = provenance.layout;
const recordedLayoutHash = provenance.sha256?.['viz-global.js'];
const profile = layout?.profile ?? 'plantuml-core-distribution';
let preserveLayout = false, verified = false;
if (profile === 'plantuml-core-distribution') {
  verified = provenance.engine?.package === '@plantuml/core' && provenance.engine?.version === '1.2026.10'
    && layout?.wrapper === 'Viz.js 3.24.0' && layout?.graphviz === '14.1.1' && layout?.expat === '2.7.3'
    && /^[a-f0-9]{64}$/.test(recordedLayoutHash ?? '')
    && hashFile(new URL('viz-global.js', source)) === recordedLayoutHash
    && hashFile(new URL('viz-global.js', target)) === recordedLayoutHash;
} else if (profile === 'analyst-viz-3.31-expat-2.11') {
  const lockFile = new URL('./plantuml-layout/sources.lock.json', import.meta.url);
  const lock = JSON.parse(readFileSync(lockFile));
  const proofFile = new URL('layout-build-proof.json', target);
  const proof = JSON.parse(readFileSync(proofFile));
  verified = lock.profile === profile && layout.wrapper === 'Viz.js ' + lock.versions.viz
    && layout.graphviz === lock.versions.graphviz && layout.expat === lock.versions.expat
    && provenance.engine?.package === '@plantuml/core' && provenance.engine?.version === '1.2026.10'
    && layout.sourceLockSha256 === hashFile(lockFile) && proof.sourceLockSha256 === hashFile(lockFile)
    && proof.accepted === true && proof.profile === profile
    && proof.actualCompiledVersions?.graphviz === layout.graphviz && proof.actualCompiledVersions?.expat === layout.expat
    && proof.assetSha256 === recordedLayoutHash && hashFile(new URL('viz-global.js', target)) === recordedLayoutHash
    && hashFile(proofFile) === provenance.sha256?.['layout-build-proof.json'];
  preserveLayout = true;
}
if (!verified) {
  throw new Error('PlantUML layout provenance differs from a reviewed profile. No PlantUML assets were copied. Review source, compiled versions, licenses and SHA-256 together; do not overwrite a custom layout with npm core.');
}
// Official C4 is a separately reviewed source snapshot, never a floating download.
for (const [name, expectedHash] of [
  ['c4.min.js', '455ba941efb5b1bed8de33dd2f55db53c7be0de7f86aabe04bcbc3d1024051e7'],
  ['C4.LICENSE', '72b90d259fedc994910705546590d07ab5bc850581f89e5a4d96ee4052e6747f'],
]) {
  if (hashFile(new URL(name, target)) !== expectedHash) throw new Error(`Unexpected ${name} checksum. Restore the reviewed asset from source control.`);
}
if (process.argv.includes('--check-layout')) {
  console.log('PlantUML reviewed layout profile and source/target SHA-256 verified; no files changed.');
} else {
  mkdirSync(target, { recursive: true });
  for (const name of ['plantuml.js', ...(preserveLayout ? [] : ['viz-global.js']), 'themes.js', 'openiconic.js', 'LICENSE']) copyFileSync(new URL(name, source), new URL(name, target));
  copyFileSync(new URL('LICENSE', xmlSource), new URL('xmldom.LICENSE', target));
  await build({entryPoints:[fileURLToPath(new URL('lib/index.js',xmlSource))],outfile:fileURLToPath(new URL('xmldom.js',target)),bundle:true,platform:'browser',format:'esm',minify:true});
  if (preserveLayout && (hashFile(new URL('viz-global.js',target)) !== recordedLayoutHash || hashFile(new URL('layout-build-proof.json',target)) !== provenance.sha256['layout-build-proof.json'])) throw new Error('Custom layout changed during synchronization; provenance was not updated.');
  for (const name of ['plantuml.js', ...(preserveLayout ? [] : ['viz-global.js']), 'themes.js', 'openiconic.js', 'LICENSE', 'xmldom.LICENSE', 'xmldom.js']) provenance.sha256[name]=hashFile(new URL(name,target));
  provenance.xmlDom={...provenance.xmlDom,version:'0.9.12',bundler:'esbuild '+esbuildVersion};
  writeFileSync(new URL('provenance.json.next',target),JSON.stringify(provenance,null,2)+'\n');
  renameSync(new URL('provenance.json.next',target),new URL('provenance.json',target));
  console.log(`Pinned PlantUML, C4, themes, icons and XML DOM synchronized; ${preserveLayout ? 'verified custom layout preserved' : 'core layout copied'}.`);
}
