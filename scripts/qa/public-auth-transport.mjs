/** Actual frontend auth transport against one disposable loopback CI API.
 * Private credentials arrive only on stdin. No DTO, cookie or token is printed.
 */
import { createAuthTransport } from '../../frontend/src/auth-client.js';

const ORIGIN = 'https://analyst-lab.ru';
const ROLES = ['admin', 'student', 'interviewer'];
const PATHS = new Set(['/api/account/login', '/api/account/me', '/api/account/refresh', '/api/account/logout']);
const CODES = new Set(['AUTH_INVALID_RESPONSE', 'AUTH_REQUIRED', 'AUTH_ACTOR_CHANGED', 'AUTH_REFRESH_FAILED', 'AUTH_CHECK_FAILED']);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
let stage = 'input';
const require = value => { if (!value) throw new Error('Public frontend auth transport contract failed'); };

async function privateInput() {
  const chunks = []; let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length; require(bytes <= 16384); chunks.push(chunk);
  }
  require(bytes > 0);
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  require(value && typeof value === 'object' && !Array.isArray(value) && value.origin === ORIGIN && typeof value.base === 'string');
  const base = new URL(value.base);
  require(base.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(base.hostname)
    && /^[0-9]+$/.test(base.port) && Number(base.port) >= 1024 && Number(base.port) <= 65535
    && !base.username && !base.password && base.pathname === '/' && !base.search && !base.hash);
  require(Array.isArray(value.credentials) && value.credentials.length === ROLES.length);
  const roles = new Set();
  for (const actor of value.credentials) {
    require(actor && ROLES.includes(actor.role) && !roles.has(actor.role)
      && typeof actor.email === 'string' && /^[A-Za-z0-9._+-]{1,200}@public-ci\.invalid$/.test(actor.email)
      && typeof actor.password === 'string' && actor.password.length >= 12 && actor.password.length <= 128);
    roles.add(actor.role);
  }
  return { base, credentials: value.credentials };
}

function transport(base, jar) {
  const fetcher = async (input, init = {}) => {
    require(typeof input === 'string');
    const source = new URL(input, ORIGIN);
    require(source.origin === ORIGIN && PATHS.has(source.pathname) && !source.search && !source.hash);
    const headers = new Headers(init.headers); headers.set('Origin', ORIGIN);
    if (jar.cookie) headers.set('Cookie', jar.cookie); else headers.delete('Cookie');
    const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000);
    const response = await fetch(new URL(source.pathname, base), { ...init, headers, signal, redirect: 'error' });
    const cookies = response.headers.getSetCookie();
    if (source.pathname === '/api/account/login' && response.ok || source.pathname === '/api/account/logout' && response.ok) {
      require(cookies.length === 1);
      const [pair, ...fields] = cookies[0].split(';').map(part => part.trim());
      const attributes = new Set(fields.map(part => part.toLowerCase()));
      require(attributes.has('secure') && attributes.has('httponly') && attributes.has('path=/')
        && attributes.has('samesite=lax') && !fields.some(part => part.toLowerCase().startsWith('domain=')));
      if (source.pathname === '/api/account/login') {
        require(/^analyst_session=[A-Za-z0-9_-]{43}$/.test(pair)); jar.cookie = pair;
      } else {
        require(pair === 'analyst_session=' && attributes.has('max-age=0')); jar.cookie = '';
      }
    } else require(cookies.length === 0);
    return response;
  };
  return createAuthTransport({ fetcher, origin: () => ORIGIN });
}

function sameActor(user, actor, identity) {
  require(user && user.role === actor.role && user.email === actor.email && UUID.test(user.id)
    && (!identity || user.id === identity));
  return user.id;
}

async function exercise(base, actor) {
  const jar = { cookie: '' }, client = transport(base, jar);
  let reloaded;
  try {
    stage = actor.role + '.login';
    const response = await client.fetch('/api/account/login', { method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: actor.email, password: actor.password }) });
    require(response.status === 200 && jar.cookie);
    const login = await response.json();
    const identity = sameActor(login.user, actor);
    client.acknowledge(login.user);
    stage = actor.role + '.me';
    sameActor((await client.account()).user, actor, identity);
    stage = actor.role + '.refresh';
    sameActor(await client.refresh(true), actor, identity);
    sameActor((await client.account()).user, actor, identity);
    stage = actor.role + '.bootstrap';
    reloaded = transport(base, jar);
    const bootstrapped = await reloaded.account();
    sameActor(bootstrapped.user, actor, identity);
    reloaded.acknowledge(bootstrapped.user);
    stage = actor.role + '.logout';
    const logout = await reloaded.fetch('/api/account/logout', { method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: '{}' });
    require(logout.status === 200 && jar.cookie === ''); await logout.arrayBuffer();
    require((await reloaded.account({ force: true })).user === null);
    // The earlier transport holds another access token from the same parent;
    // real logout must revoke it rather than only clear this helper's cookie.
    require((await client.account()).user === null);
  } finally { client.dispose(); reloaded?.dispose(); }
}

try {
  const { base, credentials } = await privateInput();
  for (const role of ROLES) await exercise(base, credentials.find(actor => actor.role === role));
  process.stdout.write(JSON.stringify({ accepted: true, actualFrontendTransport: true,
    admin: true, student: true, interviewer: true, loginAndMe: true, forcedRefresh: true,
    cookieBootstrap: true, logoutAndAccessRevocation: true, secureHttpOnlyCookie: true }) + '\n');
} catch (error) {
  // Error text/DTOs may carry private values. Emit only this fixed vocabulary.
  const code = CODES.has(error?.body?.code) ? error.body.code : 'AUTH_CONTRACT_FAILED';
  process.stderr.write(JSON.stringify({ accepted: false, stage, code }) + '\n');
  process.exitCode = 1;
}
