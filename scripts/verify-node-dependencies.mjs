/** Verify the pinned developer/vendor graph without invoking a retired framework. */
import { accessSync, constants, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function verifyNodeDependencies(projectRoot) {
  const root = path.resolve(projectRoot);
  const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  for (const [name, version] of Object.entries(dependencies)) {
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) || !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(version)) {
      throw new Error('Developer dependencies must use exact versions.');
    }
    const installed = JSON.parse(readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8'));
    if (installed.version !== version) throw new Error('Pinned dependency version differs: ' + name);
  }
  if (dependencies.esbuild) accessSync(path.join(root, 'node_modules/.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild'), process.platform === 'win32' ? constants.F_OK : constants.X_OK);
  return { dependencies: Object.keys(dependencies).length, pinned: true };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(verifyNodeDependencies(process.argv[2] || process.cwd()))); }
  catch { console.error('Pinned browser/build dependencies are missing or inconsistent; run npm run install:ci.'); process.exitCode = 69; }
}
