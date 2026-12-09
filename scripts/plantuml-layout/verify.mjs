import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const [assetArg, proofArg] = process.argv.slice(2);
if (!assetArg || !proofArg) throw new Error('Usage: verify.mjs VIZ_GLOBAL_JS OUTPUT_PROOF_JSON');
const asset = path.resolve(assetArg);
globalThis.window = globalThis;
globalThis.document = {baseURI: pathToFileURL(path.dirname(asset) + '/').href, currentScript: null};
globalThis.fetch = () => Promise.reject(new Error('Runtime network refused during layout verification'));
globalThis.XMLHttpRequest = class {constructor(){throw new Error('Runtime network refused')}};
await import(pathToFileURL(asset));
const viz = await globalThis.Viz.instance();
assert.deepEqual(viz.dependencyVersions, {graphviz: '16.1.0', expat: '2.11.0'});
const svg = viz.renderString('digraph G { node [shape=plain]; a [label=<<TABLE><TR><TD>Заказ</TD></TR></TABLE>>]; b [label="Склад"]; a -> b; }', {format:'svg', engine:'dot'});
assert.match(svg, /<svg/); assert.match(svg, /Заказ/); assert.match(svg, /Склад/);
const bytes = await readFile(asset);
const proof = {schemaVersion:1, accepted:true, scope:'compiled-layout-version-and-normal-render-smoke',
  actualCompiledVersions:viz.dependencyVersions, svgBytes:Buffer.byteLength(svg), runtimeNetworkAllowed:false,
  assetSha256:createHash('sha256').update(bytes).digest('hex'), assetBytes:bytes.length,
  blanketSecurityCertification:false};
await writeFile(proofArg, JSON.stringify(proof,null,2));
console.log(JSON.stringify(proof));
