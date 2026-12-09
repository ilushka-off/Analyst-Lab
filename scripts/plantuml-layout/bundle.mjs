import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { build, version as esbuildVersion } from 'esbuild';

const args = process.argv.slice(2);
if (args.length !== 3) throw new Error('Usage: bundle.mjs PREPARED_DIRECTORY BACKEND_JS OUTPUT_DIRECTORY');
const [prepared, backend, output] = args.map(value => path.resolve(value));
const lock = JSON.parse(await readFile(path.join(prepared, 'sources.lock.json')));
if (esbuildVersion !== lock.toolchain.esbuild) throw new Error('Restore the pinned esbuild version first.');
await mkdir(output, { recursive: false });
const entry = `import Module from ${JSON.stringify(backend)};\nimport Viz from ${JSON.stringify(path.join(prepared, 'viz/packages/viz/src/viz.js'))};\nexport const graphvizVersion = ${JSON.stringify(lock.versions.graphviz)};\nexport async function instance() {\n const module = await Module();\n const viz = new Viz(module);\n const expat = module.ccall('analyst_expat_version', 'string', [], []);\n if (expat !== 'expat_${lock.versions.expat}' || viz.graphvizVersion !== graphvizVersion) throw new Error('Compiled layout dependency version mismatch');\n Object.defineProperty(viz, 'dependencyVersions', {value: Object.freeze({graphviz: viz.graphvizVersion, expat: expat.slice(6)})});\n return viz;\n}\n`;
const target = path.join(output, 'viz-global.js');
await build({ stdin: { contents: entry, resolveDir: prepared, sourcefile: 'analyst-layout-entry.mjs' },
  outfile: target, bundle: true, minify: true, format: 'iife', globalName: '__analystLayout', target: 'es2022',
  footer: {js: 'globalThis.Viz = __analystLayout;'}, legalComments: 'inline', define: { 'import.meta.url': 'ANALYST_LAYOUT_MODULE_URL' },
  banner: {js: `/*! Analyst Lab layout: Viz.js ${lock.versions.viz}; Graphviz ${lock.versions.graphviz}; Expat ${lock.versions.expat}. See provenance.json and bundled notices. */\nvar ANALYST_LAYOUT_MODULE_URL=typeof document!=="undefined"&&document.baseURI?new URL("viz-global.js",document.baseURI).href:"file:///analyst/viz-global.js";`}
});
const bytes = await readFile(target);
await writeFile(path.join(output, 'build-inputs.json'), JSON.stringify({schemaVersion: 1, profile: lock.profile,
  versions: lock.versions, sources: lock.sources, toolchain: {...lock.toolchain, actualNode: process.version},
  memoryMaximumBytes: 268435456, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length,
  upstreamReview: lock.upstreamReview, reproducibility: 'Pinned recipe; independent rebuild equivalence not yet measured'}, null, 2));
