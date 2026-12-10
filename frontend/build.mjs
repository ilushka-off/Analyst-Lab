import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hash = data => createHash('sha256').update(data).digest('hex');
const publicExcluded = name => name === 'plantuml-worker.js' || name === 'vendor/plantuml' || name.startsWith('vendor/plantuml/');
const buildCapabilities = profile => Buffer.from(`/** Generated deployment build capabilities. */\nexport const BUILD_CAPABILITIES = Object.freeze({ profile: ${JSON.stringify(profile)}, plantuml: ${profile !== 'public'} });\n`);
const isInside = (parent, child) => { const relative = path.relative(parent, child); return !relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)); };

async function sourceFiles(directory, relative = '') {
  const files = [];
  for (const entry of (await readdir(path.join(directory, relative), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (entry.name.startsWith('.')) continue;
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`В публичных ресурсах не допускаются символические ссылки: ${name}`);
    if (entry.isDirectory()) files.push(...await sourceFiles(directory, name));
    else if (entry.isFile()) {
      const source = path.join(directory, name), before = await stat(source), data = await readFile(source), after = await stat(source);
      if (data.length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error(`Файл изменился или прочитан не полностью: ${name}`);
      files.push({ name, data, sha256: hash(data) });
    }
  }
  return files;
}

function versionedUrl(value, containingFile, names, prefix) {
  if (!value || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(value)) return null;
  let url;
  try { url = new URL(value, 'http://frontend.invalid/' + containingFile); } catch { return null; }
  let name;
  try { name = decodeURIComponent(url.pathname.slice(1)); } catch { return null; }
  if (!names.has(name) || name.endsWith('.html')) return null;
  return prefix + '/' + name.split('/').map(encodeURIComponent).join('/') + url.search + url.hash;
}

export function rewriteEntryHtml(source, containingFile, names, prefix) {
  return source.replace(/<(?:script|link)\b[^>]*>/gi, tag => tag.replace(/\b(src|href)\s*=\s*(["'])(.*?)\2/gi, (whole, attribute, quote, value) => {
    const rewritten = versionedUrl(value, containingFile, names, prefix);
    if (!rewritten) return whole;
    // This first classic script must also load when a built HTML file is opened
    // from disk, so it can recover the web route before the module graph loads.
    const recovery = prefix + '/navigation-bootstrap.js';
    const localRecovery = /^<script\b/i.test(tag) && attribute.toLowerCase() === 'src'
      && (rewritten === recovery || rewritten.startsWith(recovery + '?') || rewritten.startsWith(recovery + '#'));
    const url = localRecovery ? path.posix.relative(path.posix.dirname(containingFile), recovery.replace(/^\/+/, '')) + rewritten.slice(recovery.length) : rewritten;
    return `${attribute}=${quote}${url}${quote}`;
  }));
}

export function rewriteDocumentAssetLoaders(source, containingFile, names, prefix) {
  // Two legacy editors create a stylesheet/script relative to the document.
  // Version those resource assignments in the output while keeping navigation,
  // module imports and import.meta-relative workers unchanged.
  return source.replace(/(\.(?:src|href)\s*=\s*)(["'])(\.\/[^"']+)\2/g, (whole, assignment, quote, value) => {
    const rewritten = versionedUrl(value, containingFile, names, prefix);
    return rewritten ? `${assignment}${quote}${rewritten}${quote}` : whole;
  });
}

async function copyTree(source, target) {
  await mkdir(target, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name), to = path.join(target, entry.name);
    if (entry.isDirectory()) await copyTree(from, to);
    else if (entry.isFile()) await writeFile(to, await readFile(from));
    else throw new Error('В предыдущей сборке найдена символическая ссылка: ' + from);
  }
}

async function isPublicGraph(directory) {
  // Incompatible old graphs are discarded, never rewritten under immutable IDs.
  try {
    if (!(await readFile(path.join(directory, 'build-capabilities.js'))).equals(buildCapabilities('public'))) return false;
    for (const name of ['plantuml-worker.js', 'vendor/plantuml']) {
      try { await stat(path.join(directory, name)); return false; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return true;
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export async function buildFrontend({ projectRoot = defaultRoot, sourceDir, outDir, retainPreviousBuilds = 2, profile = 'full' } = {}) {
  if (!['full', 'public'].includes(profile)) throw new Error('Профиль сборки должен быть full или public.');
  // Real application source lives under frontend/src. The public fallback only
  // preserves isolated older build fixtures used by compatibility tests.
  let selectedSource = sourceDir;
  if (!selectedSource) {
    try { if ((await stat(path.resolve(projectRoot, 'frontend/src'))).isDirectory()) selectedSource = 'frontend/src'; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    selectedSource ||= 'public';
  }
  const source = path.resolve(projectRoot, selectedSource), output = path.resolve(projectRoot, outDir || 'frontend/dist');
  if (!isInside(path.resolve(projectRoot), output) || isInside(source, output) || isInside(output, source) || output === path.resolve(projectRoot)) throw new Error('Каталог сборки должен быть отдельным от исходников и находиться внутри проекта.');
  if (!Number.isInteger(retainPreviousBuilds) || retainPreviousBuilds < 2 || retainPreviousBuilds > 20) throw new Error('Нужно сохранять от 2 до 20 предыдущих версий ресурсов.');
  const files = (await sourceFiles(source)).filter(file => profile !== 'public' || !publicExcluded(file.name));
  if (profile === 'public') {
    const generated = { name: 'build-capabilities.js', data: buildCapabilities(profile) }; generated.sha256 = hash(generated.data);
    const index = files.findIndex(file => file.name === generated.name);
    if (index < 0) files.push(generated); else files[index] = generated;
    files.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  }
  const names = new Set(files.map(file => file.name));
  for (const entry of ['index.html', 'sql.html', 'api.html', 'lab.html', 'interview.html', 'learning.html']) if (!names.has(entry)) throw new Error('Не найдена входная страница: ' + entry);
  const fingerprint = createHash('sha256');
  fingerprint.update('analyst-static-build-v2\0').update(profile + '\0').update(await readFile(fileURLToPath(import.meta.url)));
  for (const file of files) fingerprint.update(file.name + '\0' + file.data.length + '\0').update(file.data);
  const buildId = fingerprint.digest('hex').slice(0, 24), assetPrefix = '/assets/' + buildId;
  await mkdir(path.dirname(output), { recursive: true });
  const staging = path.join(path.dirname(output), '.dist-stage-' + randomUUID()), previous = path.join(path.dirname(output), '.dist-old-' + randomUUID());
  const outputFiles = [];
  let oldMoved = false, activated = false, retainedPreviousBuilds = 0;
  try {
    await mkdir(path.join(staging, 'assets', buildId), { recursive: true });
    // Keep at least two older graphs so an already open interview can still
    // lazily load its workers, fonts or rendering engine after a local release.
    let older = [];
    try { older = (await readdir(path.join(output, 'assets'), { withFileTypes: true })).filter(entry => entry.isDirectory() && /^[a-f0-9]{24}$/.test(entry.name) && entry.name !== buildId); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const dated = await Promise.all(older.map(async entry => ({ id: entry.name, time: (await stat(path.join(output, 'assets', entry.name))).mtimeMs })));
    for (const entry of dated.sort((a, b) => b.time - a.time)) {
      if (retainedPreviousBuilds >= retainPreviousBuilds) break;
      const previousGraph = path.join(output, 'assets', entry.id);
      if (profile === 'public' && !await isPublicGraph(previousGraph)) continue;
      await copyTree(previousGraph, path.join(staging, 'assets', entry.id));
      retainedPreviousBuilds++;
    }
    for (const file of files) {
      let data = file.data;
      if (file.name.endsWith('.html')) data = Buffer.from(rewriteEntryHtml(data.toString('utf8'), file.name, names, assetPrefix));
      else if (/\.(?:m?js)$/.test(file.name) && !file.name.startsWith('vendor/')) data = Buffer.from(rewriteDocumentAssetLoaders(data.toString('utf8'), file.name, names, assetPrefix));
      const targets = [path.join(staging, file.name)];
      if (!file.name.endsWith('.html')) targets.push(path.join(staging, 'assets', buildId, file.name));
      for (const target of targets) { await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, data); }
      outputFiles.push({ path: file.name, bytes: data.length, sha256: hash(data) });
    }
    await writeFile(path.join(staging, 'asset-manifest.json'), JSON.stringify({ buildId, assetPrefix, profile, capabilities: { plantuml: profile !== 'public' }, excludedAssets: profile === 'public' ? ['plantuml-worker.js', 'vendor/plantuml/'] : [], generatedAt: new Date().toISOString(), files: outputFiles }, null, 2) + '\n');
    try { await rename(output, previous); oldMoved = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { await rename(staging, output); activated = true; }
    catch (error) { if (oldMoved) await rename(previous, output); throw error; }
    if (oldMoved) await rm(previous, { recursive: true, force: true });
    return { buildId, assetPrefix, profile, outDir: output, files: files.length, bytes: outputFiles.reduce((sum, file) => sum + file.bytes, 0), retainedPreviousBuilds };
  } finally { if (!activated) await rm(staging, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i + 1] || !['--source', '--out', '--retain-previous', '--profile'].includes(args[i])) throw new Error('Используйте --source, --out, --retain-previous или --profile с отдельным значением.');
    if (args[i] === '--source') options.sourceDir = args[i + 1];
    if (args[i] === '--out') options.outDir = args[i + 1];
    if (args[i] === '--profile') options.profile = args[i + 1];
    if (args[i] === '--retain-previous') options.retainPreviousBuilds = Number(args[i + 1]);
  }
  console.log(JSON.stringify(await buildFrontend(options)));
}
