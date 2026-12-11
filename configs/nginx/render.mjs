import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(directory, '../..');
function quote(value) { if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error('Недопустимый путь конфигурации.'); return '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'; }
function listenHost(value) { const bare = value.replace(/^\[|\]$/g, ''); if (!isIP(bare)) throw new Error('NGINX_HOST должен быть IP-адресом.'); return isIP(bare) === 6 ? '[' + bare + ']' : bare; }
function upstreamAddress(value) {
  const match = /^(\[[a-f\d:]+\]|[a-z\d_.-]+):(\d{1,5})$/i.exec(value);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) throw new Error('Upstream должен иметь вид 127.0.0.1:3001 или api:3001.');
  return value;
}

export async function renderNginx({ projectRoot = defaultRoot, outDir = '.local/nginx', staticRoot = 'frontend/dist', upstream = '127.0.0.1:3001', host = '127.0.0.1', port = 8080, mediaEndpoint = 'http://127.0.0.1:9000', mediaRelayToken = process.env.MEDIA_RELAY_TOKEN || '', edgeProxyIp = '' } = {}) {
  if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) throw new Error('Порт nginx должен быть целым числом от 1 до 65535.');
  const prefix = path.resolve(projectRoot, outDir), root = path.resolve(projectRoot, staticRoot);
  if (mediaRelayToken && !/^[A-Za-z0-9_-]{43}$/.test(mediaRelayToken)) throw new Error('Invalid private media relay configuration.');
  await mkdir(prefix, { recursive: true });
  for (const subdirectory of ['runtime', 'runtime/client_body', 'runtime/proxy', 'runtime/fastcgi', 'runtime/uwsgi', 'runtime/scgi']) await mkdir(path.join(prefix, subdirectory), { recursive: true });
  let template = await readFile(path.join(directory, 'nginx.conf.template'), 'utf8');
  const media = new URL(mediaEndpoint);
  if (!['http:', 'https:'].includes(media.protocol) || media.username || media.password || !media.hostname || media.pathname !== '/' || media.search || media.hash || !/^[a-z\d.[\]:-]+$/i.test(media.host)) throw new Error('S3 endpoint должен быть HTTP(S) origin без пути и credentials.');
  template = template.replaceAll('__STATIC_ROOT__', quote(root)).replaceAll('__UPSTREAM__', upstreamAddress(upstream)).replaceAll('__HOST__', listenHost(host)).replaceAll('__PORT__', String(port)).replaceAll('__MEDIA_ENDPOINT__', media.origin).replaceAll('__MEDIA_HOST__', media.host).replaceAll('__MEDIA_TLS_NAME__', media.hostname);
  if (edgeProxyIp) {
    if (!isIP(edgeProxyIp)) throw new Error('Edge proxy must be one exact IP address.');
    template = template.replace('http {\n', `http {\n    # Only the owned host gateway can supply a client address.\n    set_real_ip_from ${edgeProxyIp};\n    real_ip_header X-Forwarded-For;\n    real_ip_recursive off;\n`);
  }
  const configPath = path.join(prefix, 'nginx.conf');
  for (const name of ['mime.types', 'proxy-api.conf', 'security-headers.conf', 'lab-access.conf', 'lab-auth-proxy.conf', 'guest-shell-auth-proxy.conf']) {
    const destination = path.join(prefix, name);
    let source = await readFile(path.join(directory, name), 'utf8');
    if (edgeProxyIp) source = source.replaceAll('proxy_set_header X-Forwarded-Proto $scheme;', 'proxy_set_header X-Forwarded-Proto https;');
    if (['proxy-api.conf', 'guest-shell-auth-proxy.conf'].includes(name)) await writeFile(path.join(prefix, name + '.template'), source, {mode:0o600});
    const content = source.replaceAll('__MEDIA_RELAY_TOKEN__', mediaRelayToken);
    await writeFile(destination, content, {mode:0o600});
    await chmod(destination,0o600);
  }
  await writeFile(configPath, template);
  return { prefix, configPath, staticRoot: root, upstream, host, port: Number(port) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), options = {};
  const keys = { '--out': 'outDir', '--root': 'staticRoot', '--upstream': 'upstream', '--host': 'host', '--port': 'port', '--media-endpoint': 'mediaEndpoint', '--edge-proxy-ip': 'edgeProxyIp' };
  for (let i = 0; i < args.length; i += 2) { if (!keys[args[i]] || args[i + 1] === undefined || (args[i + 1] === '' && args[i] !== '--edge-proxy-ip')) throw new Error('Параметры: --out, --root, --upstream, --host, --port.'); options[keys[args[i]]] = args[i + 1]; }
  console.log(JSON.stringify(await renderNginx(options)));
}
