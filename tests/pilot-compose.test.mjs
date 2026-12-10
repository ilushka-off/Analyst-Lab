import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const configuration = JSON.parse(await readFile(new URL('configs/pilot/compose.yml', root), 'utf8'));
const { services, networks, volumes } = configuration;
const source = value => JSON.stringify(value);
const mib = value => {
  const parsed = /^(\d+)(m|g)$/.exec(value);
  assert(parsed, 'Every persistent service needs an explicit memory limit');
  return Number(parsed[1]) * (parsed[2] === 'g' ? 1024 : 1);
};

test('pilot publishes one loopback HTTP listener and keeps data/API networks private', () => {
  assert.deepEqual(Object.keys(services).sort(), ['api', 'nginx', 'postgres', 'redis']);
  assert.deepEqual(services.nginx.ports, ['127.0.0.1:${PILOT_PORT:-8180}:8080']);
  for (const [name, service] of Object.entries(services)) {
    assert.equal(service.network_mode, undefined, name);
    assert.equal(service.privileged, undefined, name);
    if (name !== 'nginx') {
      assert.equal(service.ports, undefined, name);
      assert.deepEqual(Object.keys(service.networks), ['backplane']);
    }
  }
  assert.equal(networks.backplane.internal, true);
  assert.equal(services.api.environment.TRUST_PROXY, services.nginx.networks.backplane.ipv4_address);
  assert.equal(services.nginx.build.args.API_UPSTREAM, services.api.networks.backplane.ipv4_address + ':3001');
  assert.equal(services.api.environment.PUBLIC_ORIGIN, '${PILOT_PUBLIC_ORIGIN:-http://localhost:${PILOT_PORT:-8180}}');
  assert(!source(configuration).includes('0.0.0.0:'));
});

test('pilot disables unavailable capabilities without giving the API owner or storage credentials', () => {
  const environment = services.api.environment;
  assert.equal(environment.ANALYST_DEPLOYMENT_PROFILE, '${PILOT_DEPLOYMENT_PROFILE:-pilot}');
  assert.equal(environment.MEDIA_ENABLED, '0');
  assert.equal(environment.REGISTRATION_ENABLED, '0');
  assert.equal(environment.ANALYST_TELEMETRY_ENABLED, '0');
  assert.match(environment.DATABASE_URL, /^postgresql:\/\/analyst_app:/);
  assert(!source(environment).includes('${POSTGRES_PASSWORD'));
  assert(!Object.keys(environment).some(name => /^(?:S3_|MINIO_|OTEL_)/.test(name)));
  assert.equal(services.nginx.build.args.S3_ENDPOINT_INTERNAL, 'http://127.0.0.1:9');
  assert(!source(configuration).match(/host\.docker\.internal|host-gateway|network_mode|docker\.sock/));
  assert.deepEqual(Object.keys(services.api.depends_on).sort(), ['postgres', 'redis']);
});

test('pilot has a bounded 4 GB host budget and retains process/log safeguards', () => {
  assert(Object.values(services).reduce((sum, service) => sum + mib(service.mem_limit), 0) <= 2048,
    'Reserve at least 2 GiB of a 4 GiB host for OS, cache, backup and maintenance');
  assert(Object.values(services).reduce((sum, service) => sum + service.cpus, 0) <= 2);
  for (const [name, service] of Object.entries(services)) {
    assert.equal(service.read_only, true, name);
    assert.deepEqual(service.cap_drop, ['ALL'], name);
    assert.deepEqual(service.security_opt, ['no-new-privileges:true'], name);
    assert.equal(service.restart, 'unless-stopped', name);
    assert(service.pids_limit >= 16 && service.pids_limit <= 128, name);
    assert.equal(service.logging.driver, 'json-file', name);
    assert.equal(service.logging.options['max-size'], '5m', name);
    assert.equal(service.logging.options['max-file'], '3', name);
    assert(Array.isArray(service.tmpfs) && service.tmpfs.every(mount => mount.includes('noexec,nosuid')), name);
    if (name !== 'postgres') assert.equal(service.cap_add, undefined, name);
  }
  assert.deepEqual(services.postgres.cap_add.sort(), ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID']);
  assert(services.postgres.command.includes('max_connections=30'));
  assert.equal(services.api.environment.DB_POOL_MAX, '5');
});

test('pilot persists only PostgreSQL, initializes new volumes with the full schema and labels every owned resource', () => {
  assert.deepEqual(Object.keys(volumes), ['analyst-pilot-postgres-data']);
  assert(services.postgres.volumes.includes('analyst-pilot-postgres-data:/var/lib/postgresql'));
  assert(services.postgres.volumes.includes('../postgres/01-init.sh:/docker-entrypoint-initdb.d/01-analyst.sh:ro'));
  assert(services.postgres.volumes.includes('../../backend/migrations:/opt/analyst/migrations:ro'));
  for (const resource of [...Object.values(services), ...Object.values(volumes), ...Object.values(networks)]) {
    assert.equal(resource.labels['org.analyst.pilot.installation'], '${PILOT_INSTALLATION_ID:?Run pilot.py prepare first}');
    assert.equal(resource.labels['org.analyst.pilot.root-sha256'], '${PILOT_ROOT_SHA256:?Run pilot.py prepare first}');
  }
  assert.equal(services.redis.restart, 'unless-stopped');
  assert.equal(services.postgres.stop_grace_period, '30s');
});

test('pilot uses the existing patched runtime recipes and password-protected cache initialization', async () => {
  assert.equal(services.postgres.build.dockerfile, '${PILOT_POSTGRES_DOCKERFILE:-configs/docker/postgres.Dockerfile}');
  assert.equal(services.api.build.dockerfile, 'configs/docker/backend-reduced.Dockerfile');
  assert.equal(services.nginx.build.dockerfile, 'configs/docker/frontend.Dockerfile');
  assert.deepEqual(services.redis.entrypoint, ['/bin/sh', '/opt/analyst/redis-entrypoint.sh']);
  const postgresRecipe = await readFile(new URL('configs/docker/postgres.Dockerfile', root), 'utf8');
  const backendRecipe = await readFile(new URL(services.api.build.dockerfile, root), 'utf8');
  assert.match(postgresRecipe, /analyst-parser-install\.sh/);
  assert.match(backendRecipe, /! command -v ffmpeg/);
  assert.match(backendRecipe, /AS public/);
  assert.equal(services.api.build.target, '${PILOT_BACKEND_TARGET:-reduced}');
  assert.equal(services.api.build.args.ANALYST_BUILD_PROFILE, '${PILOT_BUILD_PROFILE:-full}');
  assert.equal(services.nginx.build.args.ANALYST_BUILD_PROFILE, '${PILOT_BUILD_PROFILE:-full}');
  assert.equal(services.nginx.build.args.EDGE_PROXY_IP, '${PILOT_EDGE_PROXY_IP:-}');
  assert.match(services.redis.image, /^redis:8\.12\.1-alpine@sha256:[a-f0-9]{64}$/);
  const init = await readFile(new URL('configs/postgres/01-init.sh', root), 'utf8');
  assert.match(init, /NEW empty volume/);
  assert.match(init, /009_catalog_imports/);
  assert.match(init, /CREATE ROLE analyst_app LOGIN/);
});
