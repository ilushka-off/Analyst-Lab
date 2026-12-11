import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open, mkdtemp, mkdir, writeFile, readFile, readdir, copyFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildFrontend } from '../frontend/build.mjs';
import { renderNginx } from '../configs/nginx/render.mjs';

const sourceRoot = fileURLToPath(new URL('../frontend/src/', import.meta.url));
async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'analyst-public-plantuml-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'frontend/src/vendor/plantuml'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  const source = path.join(root, 'frontend/src');
  for (const name of ['index.html', 'sql.html', 'api.html', 'lab.html', 'interview.html', 'learning.html']) await writeFile(path.join(source, name), '<!doctype html><script type="module" src="./plantuml-renderer.js"></script>');
  for (const name of ['build-capabilities.js', 'deployment-policy.js', 'plantuml-renderer.js']) await copyFile(path.join(sourceRoot, name), path.join(source, name));
  await writeFile(path.join(source, 'plantuml-worker.js'), 'throw new Error("must never ship in public");');
  await writeFile(path.join(source, 'vendor/plantuml/viz-global.js'), 'throw new Error("must never ship in public");');
  await writeFile(path.join(source, 'vendor/plantuml/plantuml.js'), 'throw new Error("must never ship in public");');
  await writeFile(path.join(source, 'sql-worker.js'), '/* normal SQL worker */');
  return { root, source, output: path.join(root, 'frontend/dist') };
}
async function paths(root, relative = '') {
  const result = [];
  for (const item of await readdir(path.join(root, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${item.name}` : item.name;
    if (item.isDirectory()) result.push(...await paths(root, name));
    else result.push(name);
  }
  return result;
}

test('public build removes the renderer from root and every retained former full asset graph', async t => {
  const { root, source, output } = await fixture(t);
  const full = await buildFrontend({ projectRoot: root });
  await access(path.join(output, 'vendor/plantuml/viz-global.js'));
  await access(path.join(output, 'assets', full.buildId, 'plantuml-worker.js'));
  const first = await buildFrontend({ projectRoot: root, profile: 'public' });
  assert.notEqual(first.buildId, full.buildId);
  const retainedSql = await readFile(path.join(output, 'assets', first.buildId, 'sql-worker.js'));
  await writeFile(path.join(source, 'sql-worker.js'), '/* next normal SQL worker */');
  const second = await buildFrontend({ projectRoot: root, profile: 'public' });
  assert.notEqual(first.buildId, second.buildId);
  const emitted = await paths(output);
  assert.equal(emitted.some(name => name.startsWith(`assets/${full.buildId}/`)), false, 'incompatible full graph is discarded without rewriting its immutable identity');
  assert.deepEqual(await readFile(path.join(output, 'assets', first.buildId, 'sql-worker.js')), retainedSql, 'previous public resources stay byte-identical');
  assert.ok(emitted.includes(`assets/${first.buildId}/sql-worker.js`), 'previous public graph is retained');
  assert.ok(emitted.includes(`assets/${second.buildId}/sql-worker.js`));
  assert.equal(emitted.some(name => /(?:^|\/)vendor\/plantuml(?:\/|$)|(?:^|\/)plantuml-worker\.js$/.test(name)), false, 'no current or historical PlantUML payload is emitted');
  const manifest = JSON.parse(await readFile(path.join(output, 'asset-manifest.json')));
  assert.equal(manifest.profile, 'public');
  assert.equal(manifest.capabilities.plantuml, false);
  for (const file of manifest.files) assert.ok(!file.path.startsWith('vendor/plantuml/') && file.path !== 'plantuml-worker.js');
});

test('built public renderer refuses render and preload before creating a worker even with a full API policy', async t => {
  const { root, output } = await fixture(t);
  const result = await buildFrontend({ projectRoot: root, profile: 'public' });
  const policy = await import(pathToFileURL(path.join(output, 'assets', result.buildId, 'deployment-policy.js')));
  policy.installDeploymentPolicy({ registrationEnabled: false });
  const renderer = await import(pathToFileURL(path.join(output, 'assets', result.buildId, 'plantuml-renderer.js')));
  const original = globalThis.Worker; let workers = 0;
  globalThis.Worker = class { constructor() { workers++; throw new Error('worker construction is forbidden'); } };
  try {
    assert.equal(renderer.plantUmlAvailable(), false);
    await assert.rejects(renderer.renderPlantUml('@startuml\nA -> B: Событие\n@enduml'), /Предпросмотр PlantUML временно недоступен/);
    await assert.rejects(renderer.warmPlantUml(), /Предпросмотр PlantUML временно недоступен/);
    assert.equal(workers, 0);
    assert.equal(renderer.validatePlantUmlSource('@startuml\nA -> B: Событие\n@enduml').includes('Событие'), true, 'source validation remains available');
  } finally { globalThis.Worker = original; renderer.disposePlantUml(); }
});

test('full build keeps the original worker and vendor tree, and unknown build profiles are rejected', async t => {
  const { root, output } = await fixture(t);
  const built = await buildFrontend({ projectRoot: root });
  for (const prefix of ['', `assets/${built.buildId}/`]) {
    await access(path.join(output, prefix, 'plantuml-worker.js'));
    await access(path.join(output, prefix, 'vendor/plantuml/viz-global.js'));
  }
  const manifest = JSON.parse(await readFile(path.join(output, 'asset-manifest.json')));
  assert.equal(manifest.profile, 'full'); assert.equal(manifest.capabilities.plantuml, true);
  await assert.rejects(buildFrontend({ projectRoot: root, profile: 'anything' }), /Профиль сборки/);
});


test('public API capability disables a full source renderer before any worker is constructed', async t => {
  const { root, output } = await fixture(t);
  const result = await buildFrontend({ projectRoot: root });
  const policy = await import(pathToFileURL(path.join(output, 'assets', result.buildId, 'deployment-policy.js')));
  policy.installDeploymentPolicy({ registrationEnabled: false, deploymentProfile: 'public', capabilities: { customer: false, media: false, plantuml: false, xlsx: false } });
  const renderer = await import(pathToFileURL(path.join(output, 'assets', result.buildId, 'plantuml-renderer.js')));
  const original = globalThis.Worker; let workers = 0;
  globalThis.Worker = class { constructor() { workers++; throw new Error('worker construction is forbidden'); } };
  try {
    await assert.rejects(renderer.renderPlantUml('@startuml\nA -> B: Событие\n@enduml'), /Предпросмотр PlantUML временно недоступен/);
    await assert.rejects(renderer.warmPlantUml(), /Предпросмотр PlantUML временно недоступен/);
    assert.equal(workers, 0);
  } finally { globalThis.Worker = original; renderer.disposePlantUml(); }
});

test('native nginx returns 404 for current and former full PlantUML payload URLs while serving public SQL resources', async t => {
  let binary;
  for (const candidate of [process.env.NGINX_BINARY, '/opt/homebrew/bin/nginx', '/usr/local/bin/nginx', '/usr/sbin/nginx', '/usr/bin/nginx'].filter(Boolean)) {
    try { await access(candidate); binary = candidate; break; } catch { /* Try the next installed nginx. */ }
  }
  if (!binary) { t.skip('Для HTTP-проверки нужен установленный nginx.'); return; }
  const reservation = createServer();
  try { await new Promise((resolve, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', resolve); }); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('Среда не разрешает открывать локальный порт.'); return; } throw error; }
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const { root } = await fixture(t);
  const full = await buildFrontend({ projectRoot: root });
  const current = await buildFrontend({ projectRoot: root, profile: 'public' });
  const config = await renderNginx({ projectRoot: root, upstream: '127.0.0.1:9', mediaEndpoint: 'http://127.0.0.1:9', port });
  // Linux Node socketpairs cannot be reopened through /dev/stdout. A real
  // owned file FD preserves the generated production access-log configuration.
  const accessLogPath = path.join(config.prefix, 'native-access.log');
  const stdout = await open(accessLogPath, 'ax', 0o600);
  let child;
  try { child = spawn(binary, ['-e', 'stderr', '-p', config.prefix + '/', '-c', config.configPath, '-g', 'daemon off;'], { stdio: ['ignore', stdout.fd, 'pipe'] }); }
  finally { await stdout.close(); }
  let errors = ''; child.stderr.on('data', chunk => { errors += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode == null) {
      child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 2000); timer.unref();
      await once(child, 'exit'); clearTimeout(timer);
    }
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/healthz')).ok) { ready = true; break; } } catch { /* Wait for this owned process. */ }
    if (child.exitCode != null) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (!ready && /Operation not permitted/.test(errors)) { t.skip('Для запуска nginx среде нужен доступ к системным параметрам.'); return; }
  assert.ok(ready, 'nginx не запустился: ' + errors);
  for (const prefix of ['', full.assetPrefix, current.assetPrefix, '/guest-lab/00000000-0000-4000-8000-000000000001' + full.assetPrefix]) {
    for (const asset of ['/plantuml-worker.js', '/vendor/plantuml/viz-global.js', '/vendor/plantuml/plantuml.js', '/vendor/plantuml/xmldom.js']) {
      const response = await fetch(base + prefix + asset);
      assert.equal(response.status, 404, prefix + asset);
    }
  }
  for (const prefix of ['', current.assetPrefix]) {
    const response = await fetch(base + prefix + '/sql-worker.js');
    assert.equal(response.status, 200); assert.match(await response.text(), /normal SQL worker/);
  }
});
