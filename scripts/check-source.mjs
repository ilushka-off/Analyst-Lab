import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const files = ['frontend/src', 'backend/legacy/node/server', 'backend/legacy/node/backend', 'frontend', 'configs/nginx'].flatMap(directory => readdirSync(directory)
  .filter(name => /\.(?:js|mjs)$/.test(name)).map(name => join(directory, name)));
files.push('backend/legacy/node/scripts/run-classic.mjs');
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status || 1);
}
console.log(`Syntax checked: ${files.length} application modules.`);
