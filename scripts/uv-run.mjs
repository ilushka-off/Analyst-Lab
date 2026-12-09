/** Resolve uv without activating a manually managed virtual environment. */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, lstatSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const candidates = [process.env.UV_BINARY, ...String(process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, process.platform === 'win32' ? 'uv.exe' : 'uv')), path.join(os.homedir(), '.local/bin/uv'), '/opt/homebrew/bin/uv'].filter(Boolean);
const command = candidates.find(name => existsSync(name));
if (!command) throw new Error('uv 0.13.13 is required. Install it from Astral, add it to PATH or set UV_BINARY; see docs/uv-local-install.md.');
const environment = { ...process.env };
const localEnvironment = path.join(root,'.local/uv-environment.json');
if (existsSync(path.join(root,'.local/installation.json'))) {
  const ownEnvironment = path.join(root,'backend/.venv');
  if (existsSync(ownEnvironment) && lstatSync(ownEnvironment).isSymbolicLink()) throw new Error('Profile uv environment cannot be a symlink to another installation.');
  environment.UV_PROJECT_ENVIRONMENT = ownEnvironment;
}
if (!environment.UV_PROJECT_ENVIRONMENT && existsSync(localEnvironment)) environment.UV_PROJECT_ENVIRONMENT = JSON.parse(readFileSync(localEnvironment, 'utf8')).path;
const result = spawnSync(command, ['run', '--project', 'backend', '--locked', ...process.argv.slice(2)], { cwd: root, stdio: 'inherit', env: environment });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
