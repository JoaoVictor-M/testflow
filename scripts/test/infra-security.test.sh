#!/bin/sh
# Behavior tests for Compose isolation, build-context exclusions, backend least privilege,
# persistent allowlist across container recreation, MongoDB least-privilege auth and legacy
# database upgrade with MONGO_AUTH_POLICY=legacy-no-auth (all on disposable test resources).
set -eu
cd "$(dirname "$0")/../.."
node_image=$(sed -n 's/^NODE_IMAGE=//p' scripts/check.sh)
worktree=$(basename "$PWD" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9\n_-' '-')
project="testflow-teste-${worktree}"
build_tag="testflow-teste-${worktree}-context:prod"

mkdir -p .cache
tmp=$(mktemp -d "$PWD/.cache/testflow-infra-XXXXXX")
inspect_container=
compose_auth() {
  docker compose --env-file "$tmp/stack.env" -p "$project" -f docker-compose.yml -f "$tmp/auth.yml" "$@"
}
compose_legacy() {
  docker compose --env-file "$tmp/legacy.env" -p "$project" -f docker-compose.yml -f "$tmp/legacy.yml" "$@"
}
cleanup() {
  result=$?
  trap - EXIT INT TERM
  if [ -n "$inspect_container" ]; then
    docker rm "$inspect_container" >/dev/null 2>&1 || true
  fi
  if [ -f "$tmp/legacy.yml" ]; then
    compose_legacy down -v --rmi local --remove-orphans >/dev/null 2>&1 || true
  fi
  if [ -f "$tmp/auth.yml" ]; then
    compose_auth down -v --rmi local --remove-orphans >/dev/null 2>&1 || true
  fi
  docker image rm -f "$build_tag" >/dev/null 2>&1 || true
  rm -rf "$tmp"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 1. Rendered Compose configurations never publish MongoDB, never collide on container/project names,
# keep backend-service hardened and mount persistent config storage on production.
docker compose --env-file /dev/null -f docker-compose.yml config --format json >"$tmp/prod.json"
docker compose --env-file /dev/null -f docker-compose.yml -f docker-compose.dev.yml config --format json >"$tmp/dev.json"
docker compose --env-file /dev/null -f docker-compose.yml -f docker-compose.teste.yml config --format json >"$tmp/test.json"

docker run --rm -i --user "$(id -u):$(id -g)" -v "$tmp:/fixture:ro" "$node_image" node - <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');

for (const name of ['prod', 'dev', 'test']) {
    const config = JSON.parse(fs.readFileSync(`/fixture/${name}.json`, 'utf8'));
    const services = config.services;
    assert.ok(services['mongodb-service'], `${name}: mongodb-service must exist`);
    assert.equal((services['mongodb-service'].ports || []).length, 0, `${name}: MongoDB must never publish ports`);
    for (const [serviceName, service] of Object.entries(services)) {
        assert.equal(service.container_name, undefined, `${name}/${serviceName}: must not pin container_name`);
    }
    const backend = services['backend-service'];
    assert.equal(backend.read_only, true, `${name}: backend-service must be read_only`);
    assert.ok((backend.cap_drop || []).includes('ALL'), `${name}: backend-service must drop ALL capabilities`);
    assert.ok(
        (backend.security_opt || []).includes('no-new-privileges:true'),
        `${name}: backend-service must set no-new-privileges:true`
    );
    if (name === 'prod') {
        assert.equal(backend.environment.PORT, '3000', 'prod: internal backend PORT must stay fixed at 3000');
        assert.ok(
            (backend.volumes || []).some((v) => v.type === 'volume' && v.source === 'backend-config' && v.target === '/var/lib/testflow'),
            'prod: backend-service must persist /var/lib/testflow on named volume backend-config'
        );
        assert.ok(
            !(backend.tmpfs || []).some((t) => String(t).startsWith('/var/lib/testflow')),
            'prod: /var/lib/testflow must not be mounted as tmpfs'
        );
    }
}
console.log('ok - Compose layers keep MongoDB unexposed, collision-free, backend hardened and config persistent');
NODE

# 2. Build context excludes secret/log variants and ships runtime files owned by root:root.
mkdir -p "$tmp/ctx"
cp -R testflow-app/. "$tmp/ctx/"
rm -rf "$tmp/ctx/node_modules" "$tmp/ctx/coverage"
mkdir -p "$tmp/ctx/logs" "$tmp/ctx/secrets" "$tmp/ctx/certificados"
for forbidden in .env.local .env.production extra.env debug.log logs/app.log tls.key cert.pem secrets/token.txt backup.tar.age dump.sql config/.env.local config/debug.log config/secret.key; do
  printf 'synthetic-secret-marker\n' >"$tmp/ctx/$forbidden"
done

docker build --quiet --target prod -t "$build_tag" "$tmp/ctx" >/dev/null
inspect_container=$(docker create "$build_tag" none)
docker export -o "$tmp/image.tar" "$inspect_container"
tar -tf "$tmp/image.tar" >"$tmp/files.txt"

for forbidden in .env.local .env.production extra.env debug.log logs/app.log tls.key cert.pem secrets/token.txt backup.tar.age dump.sql config/.env.local config/debug.log config/secret.key; do
  if grep -qx "app/$forbidden" "$tmp/files.txt"; then
    echo "infra-security: forbidden build-context file shipped in backend image: app/$forbidden" >&2
    exit 1
  fi
done
for required in app/index.js app/server.js app/setup-code.js app/recovery-code.js app/config/runtime.js app/config/allowlist.json; do
  if ! grep -qx "$required" "$tmp/files.txt"; then
    echo "infra-security: required runtime file missing from backend image: $required" >&2
    exit 1
  fi
done
server_owner=$(docker run --rm --entrypoint stat "$build_tag" -c '%u:%g' /app/server.js)
[ "$server_owner" = "0:0" ] || { echo "infra-security: expected /app/server.js owner 0:0, got $server_owner" >&2; exit 1; }
echo 'ok - backend build context excludes secret/log variants and keeps code owned by root'

# 3. MongoDB with synthetic root + least-privilege app credentials, authenticated backend startup
# and allowlist persistence across container recreation.
root_user="root_$(openssl rand -hex 4)"
root_pass="$(openssl rand -hex 20)"
app_user="app_$(openssl rand -hex 4)"
app_pass="$(openssl rand -hex 20)"
jwt_secret="$(openssl rand -hex 32)"
admin_pass="Aa1@$(openssl rand -hex 16)"
admin_hash=$(printf '%s' "$admin_pass" | docker run --rm -i "$build_tag" \
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(require('bcryptjs').hashSync(s,10)))")

umask 077
printf '%s\n' \
  "MONGO_INITDB_ROOT_USERNAME=$root_user" \
  "MONGO_INITDB_ROOT_PASSWORD=$root_pass" \
  "MONGO_APP_USERNAME=$app_user" \
  "MONGO_APP_PASSWORD=$app_pass" \
  "JWT_SECRET=$jwt_secret" \
  "MONGO_URI=mongodb://${app_user}:${app_pass}@mongodb-service:27017/testflow-db?authSource=testflow-db" \
  "MONGO_ALLOWED_HOSTS=mongodb-service" \
  "MONGO_AUTH_POLICY=required" \
  "FRONTEND_URL=https://auth.example.test/testflow" \
  "CORS_ALLOWED_ORIGINS=https://partner.example.test" >"$tmp/stack.env"

cat >"$tmp/auth.yml" <<'EOF'
services:
  mongodb-service:
    restart: "no"
    volumes: !override
      - ./mongo/mongo-init.js:/docker-entrypoint-initdb.d/mongo-init.js:ro
    tmpfs:
      - /data/db
      - /data/configdb
    healthcheck:
      test: ["CMD", "mongosh", "--quiet", "--eval", "db.adminCommand('ping').ok"]
      interval: 2s
      timeout: 5s
      retries: 30
      start_period: 5s
  evidence-init:
    profiles: [skip]
  backend-service:
    restart: "no"
    volumes: !override
      - backend-config:/var/lib/testflow
    tmpfs:
      - /evidencias_testes:uid=1000,gid=1000,mode=0700
    depends_on: !override
      mongodb-service:
        condition: service_healthy
EOF

compose_auth down -v --remove-orphans >/dev/null 2>&1 || true
if ! compose_auth up -d --build --wait --wait-timeout 120 mongodb-service backend-service; then
  compose_auth logs --no-color mongodb-service backend-service >&2 || true
  exit 1
fi

# Unauthenticated reads/writes must be rejected by MongoDB.
if compose_auth exec -T mongodb-service mongosh --quiet "mongodb://127.0.0.1:27017/testflow-db" \
  --eval 'db.auth_probe.insertOne({ ok: true })' >/dev/null 2>&1; then
  echo 'infra-security: unauthenticated write to MongoDB should have failed' >&2
  exit 1
fi

# Application credential can read/write testflow-db, but cannot access other databases or admin commands.
compose_auth exec -T mongodb-service mongosh --quiet \
  "mongodb://${app_user}:${app_pass}@127.0.0.1:27017/testflow-db?authSource=testflow-db" \
  --eval '
    db.auth_probe.insertOne({ _id: "ok", value: 1 });
    if (db.auth_probe.findOne({ _id: "ok" }).value !== 1) quit(1);
    db.auth_probe.drop();
  ' >/dev/null

if compose_auth exec -T mongodb-service mongosh --quiet \
  "mongodb://${app_user}:${app_pass}@127.0.0.1:27017/other-db?authSource=testflow-db" \
  --eval 'db.forbidden.insertOne({ ok: true })' >/dev/null 2>&1; then
  echo 'infra-security: app user must not write to other databases' >&2
  exit 1
fi

if compose_auth exec -T mongodb-service mongosh --quiet \
  "mongodb://${app_user}:${app_pass}@127.0.0.1:27017/admin?authSource=testflow-db" \
  --eval 'db.adminCommand({ serverStatus: 1 })' >/dev/null 2>&1; then
  echo 'infra-security: app user must not run admin serverStatus' >&2
  exit 1
fi

# A new installation has no account: the operator issues a code inside the read-only container.
setup_code=$(compose_auth exec -T backend-service node setup-code.js)

# Backend connects with required auth policy, serves /ready 200, runs as non-root, keeps /app read-only,
# registers the first administrator and saves allowlist to the persistent volume.
compose_auth exec -T -e "PROBE_ADMIN_PASS=$admin_pass" -e "PROBE_SETUP_CODE=$setup_code" backend-service node -e '
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  (async () => {
    assert.notEqual(process.getuid(), 0);
    assert.throws(() => fs.writeFileSync("/app/fail.txt", "x"), (e) => e.code === "EROFS" || e.code === "EACCES");
    fs.writeFileSync("/evidencias_testes/probe.txt", "ok");
    fs.unlinkSync("/evidencias_testes/probe.txt");
    const ready = await fetch("http://127.0.0.1:3000/ready");
    assert.equal(ready.status, 200);
    const setup = await fetch("http://127.0.0.1:3000/api/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test", password: process.env.PROBE_ADMIN_PASS, code: process.env.PROBE_SETUP_CODE }),
    });
    assert.equal(setup.status, 201);
    const login = await fetch("http://127.0.0.1:3000/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: process.env.PROBE_ADMIN_PASS }),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json();
    const saved = await fetch("http://127.0.0.1:3000/api/config/allowlist", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ mantis: "https://mantis.example.test/" }),
    });
    assert.equal(saved.status, 200);
  })().catch((e) => { console.error(e); process.exit(1); });
'

# Recreate backend-service container and verify the saved allowlist survives.
compose_auth up -d --force-recreate --no-deps --wait --wait-timeout 90 backend-service >/dev/null
compose_auth exec -T -e "PROBE_ADMIN_PASS=$admin_pass" backend-service node -e '
  const assert = require("node:assert/strict");
  (async () => {
    const login = await fetch("http://127.0.0.1:3000/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: process.env.PROBE_ADMIN_PASS }),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json();
    const resp = await fetch("http://127.0.0.1:3000/api/config/allowlist", {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(resp.status, 200);
    assert.deepEqual(await resp.json(), { mantis: "https://mantis.example.test/" });
  })().catch((e) => { console.error(e); process.exit(1); });
'

# None of the synthetic secrets may appear in container logs.
logs=$(compose_auth logs --no-color mongodb-service backend-service 2>&1)
for secret in "$root_pass" "$app_pass" "$jwt_secret" "$admin_pass" "$setup_code"; do
  if printf '%s\n' "$logs" | grep -qF "$secret"; then
    echo 'infra-security: synthetic credential leaked into container logs' >&2
    exit 1
  fi
done
compose_auth down -v --remove-orphans >/dev/null 2>&1
echo 'ok - MongoDB auth, least-privilege app credential and persistent allowlist across recreation passed'

# 4. Upgrade path on an existing persistent MongoDB volume created without an application user:
# default (MONGO_AUTH_POLICY absent) fails with clear guidance; MONGO_AUTH_POLICY=legacy-no-auth
# reads the pre-existing document after container recreation.
printf '%s\n' \
  "JWT_SECRET=$jwt_secret" \
  "MONGO_URI=mongodb://mongodb-service:27017/testflow-db" \
  "MONGO_ALLOWED_HOSTS=mongodb-service" \
  "FRONTEND_URL=https://legacy.example.test/testflow" >"$tmp/legacy.env"

cat >"$tmp/legacy.yml" <<'EOF'
services:
  mongodb-service:
    restart: "no"
    healthcheck:
      test: ["CMD", "mongosh", "--quiet", "--eval", "db.adminCommand('ping').ok"]
      interval: 2s
      timeout: 5s
      retries: 30
      start_period: 5s
  evidence-init:
    profiles: [skip]
  backend-service:
    restart: "no"
    volumes: !override
      - backend-config:/var/lib/testflow
    tmpfs:
      - /evidencias_testes:uid=1000,gid=1000,mode=0700
    depends_on: !override
      mongodb-service:
        condition: service_healthy
EOF

# Phase A: legacy installation initializes a persistent volume without MongoDB auth/app user
# and stores a document and the administrator that older releases seeded, without email.
if ! compose_legacy up -d --wait --wait-timeout 90 mongodb-service; then
  compose_legacy logs --no-color mongodb-service >&2 || true
  exit 1
fi
compose_legacy exec -T mongodb-service mongosh --quiet "mongodb://127.0.0.1:27017/testflow-db" \
  --eval 'db.projects.insertOne({ title: "Projeto legado preservado", description: "pre-upgrade" })' >/dev/null
compose_legacy exec -T -e "LEGACY_HASH=$admin_hash" mongodb-service mongosh --quiet "mongodb://127.0.0.1:27017/testflow-db" \
  --eval 'db.users.insertOne({ name: "Administrador", username: "admin", password: process.env.LEGACY_HASH, role: "admin" })' >/dev/null

# Simulate upgrade: remove container while preserving the disposable mongo-data volume.
compose_legacy rm -sf mongodb-service >/dev/null 2>&1

# Phase B: without MONGO_AUTH_POLICY the upgraded backend refuses to start and states the variable and values.
if compose_legacy run --rm --no-deps -T backend-service >"$tmp/default-fail.log" 2>&1; then
  echo 'infra-security: backend without MONGO_AUTH_POLICY must refuse unauthenticated MongoDB' >&2
  exit 1
fi
if ! grep -q 'MONGO_AUTH_POLICY' "$tmp/default-fail.log" \
  || ! grep -q 'required' "$tmp/default-fail.log" \
  || ! grep -q 'legacy-no-auth' "$tmp/default-fail.log"; then
  echo 'infra-security: startup error must name MONGO_AUTH_POLICY and both allowed values' >&2
  cat "$tmp/default-fail.log" >&2
  exit 1
fi

# Phase C: with MONGO_AUTH_POLICY=legacy-no-auth the upgraded stack mounts the existing volume
# and serves the previously stored document through the API.
printf '%s\n' "MONGO_AUTH_POLICY=legacy-no-auth" >>"$tmp/legacy.env"
if ! compose_legacy up -d --wait --wait-timeout 120 mongodb-service backend-service; then
  compose_legacy logs --no-color mongodb-service backend-service >&2 || true
  exit 1
fi
if compose_legacy exec -T backend-service node setup-code.js >/dev/null 2>&1; then
  echo 'infra-security: an installation with users must not issue a setup code' >&2
  exit 1
fi
compose_legacy exec -T -e "PROBE_ADMIN_PASS=$admin_pass" backend-service node -e '
  const assert = require("node:assert/strict");
  (async () => {
    const ready = await fetch("http://127.0.0.1:3000/ready");
    assert.equal(ready.status, 200);
    const status = await fetch("http://127.0.0.1:3000/api/setup/status");
    assert.deepEqual(await status.json(), { required: false });
    const login = await fetch("http://127.0.0.1:3000/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: process.env.PROBE_ADMIN_PASS }),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json();
    const projectsResp = await fetch("http://127.0.0.1:3000/api/projects", {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(projectsResp.status, 200);
    const projects = await projectsResp.json();
    assert.ok(projects.some((p) => p.title === "Projeto legado preservado"), "legacy document must remain readable");
  })().catch((e) => { console.error(e); process.exit(1); });
'
compose_legacy down -v --remove-orphans >/dev/null 2>&1
echo 'ok - legacy persistent MongoDB volume remains readable after upgrade with MONGO_AUTH_POLICY=legacy-no-auth'
