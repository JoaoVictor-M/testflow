#!/bin/sh
# Behavior tests for Compose isolation, build-context exclusions, backend least privilege and
# MongoDB authentication with a least-privilege application credential on disposable storage.
set -eu
cd "$(dirname "$0")/../.."
root=$PWD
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
cleanup() {
  result=$?
  trap - EXIT INT TERM
  if [ -n "$inspect_container" ]; then
    docker rm "$inspect_container" >/dev/null 2>&1 || true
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
# and keep backend-service hardened (read_only, cap_drop ALL, no-new-privileges).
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
}
console.log('ok - Compose layers keep MongoDB unexposed, collision-free and backend hardened');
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
for required in app/index.js app/server.js app/config/runtime.js app/config/allowlist.json; do
  if ! grep -qx "$required" "$tmp/files.txt"; then
    echo "infra-security: required runtime file missing from backend image: $required" >&2
    exit 1
  fi
done
server_owner=$(docker run --rm --entrypoint stat "$build_tag" -c '%u:%g' /app/server.js)
[ "$server_owner" = "0:0" ] || { echo "infra-security: expected /app/server.js owner 0:0, got $server_owner" >&2; exit 1; }
echo 'ok - backend build context excludes secret/log variants and keeps code owned by root'

# 3. MongoDB with synthetic root + least-privilege app credentials and authenticated backend startup.
root_user="root_$(openssl rand -hex 4)"
root_pass="$(openssl rand -hex 20)"
app_user="app_$(openssl rand -hex 4)"
app_pass="$(openssl rand -hex 20)"
jwt_secret="$(openssl rand -hex 32)"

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
  "PORT=3000" \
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
    volumes: !reset []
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

# Backend connects with required auth policy, serves /ready 200, runs as non-root and keeps /app read-only.
compose_auth exec -T backend-service node -e '
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  assert.notEqual(process.getuid(), 0);
  assert.throws(() => fs.writeFileSync("/app/fail.txt", "x"), (e) => e.code === "EROFS" || e.code === "EACCES");
  fs.writeFileSync("/evidencias_testes/probe.txt", "ok");
  fs.unlinkSync("/evidencias_testes/probe.txt");
  fetch("http://127.0.0.1:3000/ready").then((r) => {
    assert.equal(r.status, 200);
  }).catch((e) => { console.error(e); process.exit(1); });
'

# None of the synthetic secrets may appear in container logs.
logs=$(compose_auth logs --no-color mongodb-service backend-service 2>&1)
for secret in "$root_pass" "$app_pass" "$jwt_secret"; do
  if printf '%s\n' "$logs" | grep -qF "$secret"; then
    echo 'infra-security: synthetic credential leaked into container logs' >&2
    exit 1
  fi
done

echo 'ok - MongoDB auth with least-privilege app credential and authenticated backend startup passed'
