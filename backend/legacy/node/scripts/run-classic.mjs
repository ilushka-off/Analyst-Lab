import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { renderNginx } from '../deploy/nginx/render.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const binary = process.env.NGINX_BINARY || 'nginx';
const port = Number(process.env.NGINX_PORT || 8080), apiPort = Number(process.env.API_PORT || 3001);
if (![port, apiPort].every(value => Number.isInteger(value) && value >= 1024 && value <= 65535) || port === apiPort) throw new Error('Choose different unprivileged NGINX_PORT and API_PORT.');
const check = spawnSync(binary, ['-v'], { encoding: 'utf8' });
if (check.error || check.status !== 0) throw new Error('nginx is required. Install nginx or use docker compose up --build. NGINX_BINARY can select its path.');
if (process.argv.includes('--build') || !existsSync(resolve(root, 'frontend/dist/asset-manifest.json'))) {
  const built = spawnSync(process.execPath, ['frontend/build.mjs'], { cwd: root, stdio: 'inherit' });
  if (built.status !== 0) process.exit(built.status || 1);
}
const config = await renderNginx({ projectRoot: root, outDir: resolve(root, '.local/nginx'), staticRoot: resolve(root, 'frontend/dist'), upstream: '127.0.0.1:' + apiPort, host: process.env.NGINX_HOST || '127.0.0.1', port });
const checked = spawnSync(binary, ['-p', config.prefix + '/', '-c', config.configPath, '-e', 'stderr', '-t'], { stdio: 'inherit' });
if (checked.status !== 0) process.exit(checked.status || 1);
const children = new Set(); let stopping = false;
function stop(code = 0) {
  if (stopping) return; stopping = true;
  for (const child of children) child.kill('SIGTERM');
  process.exitCode = code;
  const timer = setTimeout(() => { for (const child of children) child.kill('SIGKILL'); }, 5000); timer.unref();
}
function start(command, args, env = process.env) {
  const child = spawn(command, args, { cwd: root, env, stdio: 'inherit' }); children.add(child);
  child.once('error', () => { console.error('Unable to start a local service.'); stop(1); });
  child.once('exit', code => { children.delete(child); if (!stopping) stop(code || 1); }); return child;
}
process.once('SIGINT', () => stop()); process.once('SIGTERM', () => stop());
const origin = process.env.PUBLIC_ORIGIN || 'http://localhost:' + port;
start(process.execPath, ['backend/server.mjs'], { ...process.env, API_HOST: '127.0.0.1', API_PORT: String(apiPort), PUBLIC_ORIGIN: origin, TRUST_PROXY: 'loopback' });
let healthy = false;
for (let attempt = 0; attempt < 100 && !stopping; attempt++) {
  try { const result = await fetch('http://127.0.0.1:' + apiPort + '/healthz', { signal: AbortSignal.timeout(500) }); if (result.ok) { healthy = true; break; } } catch { /* Wait for the process we just started. */ }
  await new Promise(resolve => setTimeout(resolve, 100));
}
if (!healthy || stopping) stop(1);
else { start(binary, ['-p', config.prefix + '/', '-c', config.configPath, '-e', 'stderr', '-g', 'daemon off;']); console.log('Analyst Lab: ' + origin + '/learning (nginx + separate API, localhost)'); }
