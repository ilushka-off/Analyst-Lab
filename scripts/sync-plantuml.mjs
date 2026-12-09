import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';

const source = new URL('../node_modules/@plantuml/core/', import.meta.url);
const target = new URL('../frontend/src/vendor/plantuml/', import.meta.url);
const xmlSource = new URL('../node_modules/@xmldom/xmldom/', import.meta.url);
const expected = [['PlantUML', source, '1.2026.10'], ['XML DOM', xmlSource, '0.9.12']];
for (const [name, directory, version] of expected) {
  if (JSON.parse(readFileSync(new URL('package.json', directory), 'utf8')).version !== version) {
    throw new Error(`${name}: run npm ci to restore the pinned version ${version}.`);
  }
}
mkdirSync(target, { recursive: true });
for (const name of ['plantuml.js', 'viz-global.js', 'themes.js', 'openiconic.js', 'LICENSE']) {
  copyFileSync(new URL(name, source), new URL(name, target));
}
// The official C4 browser bundle is not in the core npm tarball. Keep the
// reviewed, tracked copy and verify it instead of downloading a floating build.
for (const [name, expectedHash] of [
  ['c4.min.js', '455ba941efb5b1bed8de33dd2f55db53c7be0de7f86aabe04bcbc3d1024051e7'],
  ['C4.LICENSE', '72b90d259fedc994910705546590d07ab5bc850581f89e5a4d96ee4052e6747f'],
]) {
  const hash = createHash('sha256').update(readFileSync(new URL(name, target))).digest('hex');
  if (hash !== expectedHash) throw new Error(`Unexpected ${name} checksum. Restore the reviewed asset from source control.`);
}
copyFileSync(new URL('LICENSE', xmlSource), new URL('xmldom.LICENSE', target));
await build({
  entryPoints: [fileURLToPath(new URL('lib/index.js', xmlSource))],
  outfile: fileURLToPath(new URL('xmldom.js', target)),
  bundle: true, platform: 'browser', format: 'esm', minify: true,
});
console.log('Pinned PlantUML, built-in C4, themes, icons and XML DOM copied to frontend/src/vendor/plantuml.');
