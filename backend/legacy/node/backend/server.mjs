import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSqliteD1, DEFAULT_DATABASE_PATH } from './sqlite-d1.mjs';
import { handleAccountRequest } from '../server/account-api.js';
import { handleLearningRequest } from '../server/learning-api.js';
import { handleInterviewRequest } from '../server/interview-api.js';
import { handleLiveRequest } from '../server/live-room-api.js';

export const MAX_REQUEST_BYTES = 650000;
export const MAX_LEGACY_ROOM_REQUEST_BYTES = 1050000;
export const requestBodyLimit = pathname => /^\/api\/live\/rooms(?:\/|$)/.test(pathname) ? MAX_LEGACY_ROOM_REQUEST_BYTES : MAX_REQUEST_BYTES;
const METHODS = new Set(['GET','HEAD','POST','PUT','PATCH','DELETE']);
const HOP_HEADERS = new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade','host','forwarded','x-forwarded-for','x-forwarded-host','x-forwarded-proto','x-real-ip','cf-connecting-ip']);
export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
export function normalizePublicOrigin(value = 'http://localhost:8080') {
  let parsed; try { parsed = new URL(value); } catch { throw new Error('Некорректный PUBLIC_ORIGIN.'); }
  if (!['http:','https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') throw new Error('PUBLIC_ORIGIN должен содержать только http(s), хост и порт.');
  return parsed.origin;
}
function normalizedIp(value) {
  if (typeof value !== 'string') return null;
  value = value.trim();
  if (value.startsWith('::ffff:') && isIP(value.slice(7)) === 4) return value.slice(7);
  return isIP(value) ? value : null;
}
export function parseTrustedProxies(value = '') {
  if (typeof value !== 'string' || value.length > 1024) throw new Error('Некорректный TRUST_PROXY.');
  const values = value ? value.split(',').map(item => item.trim()) : [];
  if (values.some(item => item !== 'loopback' && !normalizedIp(item))) throw new Error('TRUST_PROXY поддерживает loopback и точные IPv4/IPv6 через запятую.');
  return new Set(values.map(item => item === 'loopback' ? item : normalizedIp(item)));
}
export function verifiedClientIp(remoteAddress, forwardedFor, trustProxy = '') {
  const peer = normalizedIp(remoteAddress);
  const loopback = peer === '::1' || (isIP(peer || '') === 4 && peer.startsWith('127.'));
  const trusted = trustProxy instanceof Set ? trustProxy : parseTrustedProxies(trustProxy);
  if ((trusted.has(peer) || (trusted.has('loopback') && loopback)) && forwardedFor !== undefined) {
    const forwarded = normalizedIp(forwardedFor);
    if (!forwarded || forwardedFor.includes(',')) throw new HttpError(400, 'Некорректный адрес прокси.');
    return forwarded;
  }
  return peer || 'unknown';
}
function plainError(res, status, message, close = false) {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  const headers = { 'Content-Type': 'application/json;charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', ...(close ? { Connection: 'close' } : {}) };
  if (status === 405) headers.Allow = 'GET, HEAD, POST, PUT, PATCH, DELETE';
  res.writeHead(status, headers); res.end(JSON.stringify({ error: message }));
}
function readBody(req, maxBytes, timeoutMs) {
  const declared = req.headers['content-length'];
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) return Promise.reject(new HttpError(413, 'Слишком большой запрос.'));
  return new Promise((resolveBody, reject) => {
    const chunks = []; let size = 0;
    const timer = setTimeout(() => fail(new HttpError(408, 'Истекло время получения запроса.')), timeoutMs); timer.unref?.();
    function cleanup() { clearTimeout(timer); req.off('data', data); req.off('end', end); req.off('error', fail); req.off('aborted', aborted); }
    function fail(error) { cleanup(); req.pause(); reject(error); }
    function aborted() { fail(new HttpError(400, 'Запрос прерван.')); }
    function data(chunk) { size += chunk.length; if (size > maxBytes) { fail(new HttpError(413, 'Слишком большой запрос.')); return; } chunks.push(chunk); }
    function end() { cleanup(); resolveBody(Buffer.concat(chunks, size)); }
    req.on('data', data); req.once('end', end); req.once('error', fail); req.once('aborted', aborted);
  });
}
export function fetchHeaders(req, clientIp, publicOrigin) {
  const headers = new Headers();
  const hop = new Set([...HOP_HEADERS, ...String(req.headers.connection || '').toLowerCase().split(',').map(value => value.trim())]);
  for (const name of ['origin','cookie','authorization','sec-fetch-site']) if (hop.has(name)) throw new HttpError(400, 'Некорректные заголовки запроса.');
  for (const [name, value] of Object.entries(req.headers)) {
    if (hop.has(name) || value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else headers.set(name, value);
  }
  headers.set('host', new URL(publicOrigin).host);
  headers.set('cf-connecting-ip', clientIp);
  return headers;
}
function route(path) {
  if (/^\/api\/account(?:\/|$)/.test(path)) return handleAccountRequest;
  if (/^\/api\/learning(?:\/|$)/.test(path)) return handleLearningRequest;
  if (/^\/api\/interviews(?:\/|$)/.test(path)) return handleInterviewRequest;
  if (/^\/api\/live\/rooms(?:\/|$)/.test(path)) return handleLiveRequest;
  return null;
}
export async function writeFetchResponse(res, response, method = 'GET') {
  res.statusCode = response.status;
  for (const [name, value] of response.headers) if (name !== 'set-cookie' && !HOP_HEADERS.has(name)) res.setHeader(name, value);
  const cookies = response.headers.getSetCookie ? response.headers.getSetCookie() : response.headers.has('set-cookie') ? [response.headers.get('set-cookie')] : [];
  if (cookies.length) res.setHeader('Set-Cookie', cookies);
  res.setHeader('Cache-Control', 'private, no-store'); res.removeHeader('ETag'); res.removeHeader('Last-Modified');
  if (method === 'HEAD' || !response.body) { await response.body?.cancel(); res.end(); return; }
  await pipeline(Readable.fromWeb(response.body), res);
}
function requestDatabase(database, signal) {
  const originals = new WeakMap();
  const active = () => { if (signal.aborted) throw new HttpError(408, 'Запрос прерван.'); };
  const wrap = statement => {
    const facade = {
      bind(...values) { active(); return wrap(statement.bind(...values)); },
      first(...values) { active(); return statement.first(...values); },
      all(...values) { active(); return statement.all(...values); },
      run(...values) { active(); return statement.run(...values); },
    };
    originals.set(facade, statement); return facade;
  };
  const scoped = {
    prepare(sql) { active(); return wrap(database.prepare(sql)); },
    batch(statements) { active(); return database.batch(statements.map(statement => { const original = originals.get(statement); if (!original) throw new TypeError('Запрос подготовлен вне текущей сессии.'); return original; })); },
    withSession(mode) { active(); database.withSession?.(mode); return scoped; },
  };
  return scoped;
}

export function createApiServer({ databasePath = DEFAULT_DATABASE_PATH, migrationsDirectory, publicOrigin = 'http://localhost:8080', trustProxy = '', requestTimeoutMs = 15000, handlerTimeoutMs = 30000, database } = {}) {
  publicOrigin = normalizePublicOrigin(publicOrigin);
  const trustedPeers = parseTrustedProxies(trustProxy);
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1 || !Number.isInteger(handlerTimeoutMs) || handlerTimeoutMs < 1) throw new Error('Некорректное ограничение времени запроса.');
  const DB = database || openSqliteD1({ databasePath, ...(migrationsDirectory ? { migrationsDirectory } : {}) });
  const active = new Set();
  const server = createServer({ maxHeaderSize: 16384, requestTimeout: requestTimeoutMs, headersTimeout: Math.min(10000, requestTimeoutMs), keepAliveTimeout: 5000 }, (req, res) => {
    const work = (async () => {
      const controller = new AbortController(); let timer;
      const disconnected = () => { if (!res.writableFinished) controller.abort(); };
      res.once('close', disconnected);
      try {
        if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) throw new HttpError(400, 'Некорректный адрес запроса.');
        const url = new URL(req.url, publicOrigin);
        if (!METHODS.has(req.method)) throw new HttpError(405, 'Метод не поддерживается.');
        if (url.pathname === '/healthz') {
          if (!['GET','HEAD'].includes(req.method)) throw new HttpError(405, 'Используйте GET.');
          await writeFetchResponse(res, Response.json({ ok: true }), req.method); return;
        }
        const handler = route(url.pathname);
        if (!handler) throw new HttpError(404, 'Страница не найдена.');
        const clientIp = verifiedClientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'], trustedPeers);
        const headers = fetchHeaders(req, clientIp, publicOrigin);
        const body = await readBody(req, requestBodyLimit(url.pathname), requestTimeoutMs);
        if (['GET','HEAD'].includes(req.method) && body.length) throw new HttpError(400, 'У этого запроса не должно быть тела.');
        if (controller.signal.aborted) return;
        const request = new Request(url, { method: req.method, headers, ...(body.length ? { body } : {}), signal: controller.signal });
        timer = setTimeout(() => { controller.abort(); plainError(res, 504, 'Сервер не ответил вовремя.'); }, handlerTimeoutMs); timer.unref?.();
        const result = await handler(request, { DB: requestDatabase(DB, controller.signal), SECURITY_CLIENT_IP: clientIp });
        if (controller.signal.aborted || res.writableEnded || res.destroyed) { await result.body?.cancel(); return; }
        await writeFetchResponse(res, result, req.method);
      } catch (error) {
        plainError(res, error instanceof HttpError ? error.status : 500, error instanceof HttpError ? error.message : 'Не удалось выполнить запрос.', true);
      } finally { clearTimeout(timer); res.off('close', disconnected); }
    })();
    active.add(work); work.finally(() => active.delete(work)).catch(() => {});
  });
  server.maxHeadersCount = 100;
  server.maxRequestsPerSocket = 1000;
  server.on('clientError', (_error, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); });
  for (const name of ['connect','upgrade']) server.on(name, (_req, socket) => socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  return {
    server, DB, publicOrigin,
    async close() { await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose())); await Promise.allSettled([...active]); if (!database) await DB.close(); },
  };
}
export async function startApiServer({ host = '127.0.0.1', port = 3001, ...options } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Некорректный API_PORT.');
  const api = createApiServer(options);
  try { await new Promise((resolveStart, reject) => { api.server.once('error', reject); api.server.listen(port, host, resolveStart); }); return api; }
  catch (error) { if (!options.database) await api.DB.close(); throw error; }
}
function mainOptions(env) {
  const port = env.API_PORT === undefined ? 3001 : Number(env.API_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Некорректный API_PORT.');
  return { host: env.API_HOST || '127.0.0.1', port, databasePath: env.DATABASE_PATH || DEFAULT_DATABASE_PATH, publicOrigin: env.PUBLIC_ORIGIN || 'http://localhost:8080', trustProxy: env.TRUST_PROXY || '' };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const api = await startApiServer(mainOptions(process.env));
    process.stdout.write('Node API запущен.\n');
    let closing = false;
    for (const signal of ['SIGINT','SIGTERM']) process.on(signal, async () => { if (closing) return; closing = true; try { await api.close(); } catch { process.exitCode = 1; } });
  } catch { process.stderr.write('Не удалось запустить Node API. Проверьте конфигурацию и историю локальной базы.\n'); process.exitCode = 1; }
}
