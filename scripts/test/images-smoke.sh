#!/bin/sh
# Disposable Compose stack: never reuses the running application's containers or data.
set -eu
cd "$(dirname "$0")/../.."
root=$PWD
node_image=$(sed -n 's/^NODE_IMAGE=//p' scripts/check.sh)
mkdir -p "$root/.cache"
tmp=$(mktemp -d "$root/.cache/testflow-images-XXXXXX")
chmod 755 "$tmp"
export BUILDX_CONFIG="$tmp/buildx"
worktree=$(basename "$root" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9\n_-' '-')
export COMPOSE_PROJECT_NAME="testflow-teste-$worktree"
export COMPOSE_FILE="$root/docker-compose.yml:$tmp/compose.yml"
cleanup() {
  result=$?
  if [ "$result" -ne 0 ]; then docker compose logs --tail 30 >&2 || true; fi
  docker compose down -v --remove-orphans >/dev/null 2>&1 || true
  COMPOSE_FILE="$root/docker-compose.yml:$tmp/compose.yml" \
    docker compose down -v --rmi local --remove-orphans >/dev/null 2>&1 || true
  for component in backend frontend nginx; do
    docker image rm "localhost/${COMPOSE_PROJECT_NAME}/testflow-${component}:latest" >/dev/null 2>&1 || true
  done
  # Legacy fixtures use UID 1000 and restrictive modes, regardless of the host's UID.
  docker run --rm -e TESTFLOW_FIXTURE_UID="$(id -u)" -e TESTFLOW_FIXTURE_GID="$(id -g)" \
    -v "$tmp:/fixtures" "$node_image" sh -ec \
    'chown -Rh "$TESTFLOW_FIXTURE_UID:$TESTFLOW_FIXTURE_GID" /fixtures'
  rm -rf "$tmp"
  echo 'ok - isolated fixtures cleaned with host ownership restored'
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$tmp/certificates" "$tmp/evidence"
cat >"$tmp/compose.yml" <<EOF
services:
  evidence-init:
    volumes: !override
      - $tmp/evidence:/evidencias_testes
  mongodb-service:
    container_name: ${COMPOSE_PROJECT_NAME}-mongo
    volumes: !reset []
    tmpfs:
      - /data/db
      - /data/configdb
  backend-service:
    container_name: ${COMPOSE_PROJECT_NAME}-backend
    command: ["node", "server.js"]
    environment:
      MONGO_URI: mongodb://mongodb-service:27017/testflow-images-smoke
      NODE_EXTRA_CA_CERTS: /fixtures/certificates/testflow.crt
    volumes: !override
      - $tmp/evidence:/evidencias_testes
      - backend-config:/var/lib/testflow
      - $tmp:/fixtures:ro
      - $root/scripts/test/images-smoke.cjs:/app/images-smoke.cjs:ro
  frontend-service:
    container_name: ${COMPOSE_PROJECT_NAME}-frontend
  nginx-service:
    container_name: ${COMPOSE_PROJECT_NAME}-nginx
    ports: !reset []
    environment:
      NGINX_PUBLIC_ORIGIN: ""
      FRONTEND_URL: https://canonical.example.test/testflow
    volumes: !override
      - $tmp/certificates:/etc/nginx/ssl:ro
EOF
# OpenSSL and Node run inside the same pinned tool image used by the quality gate.
docker run --rm -e TESTFLOW_FIXTURE_UID="$(id -u)" -e TESTFLOW_FIXTURE_GID="$(id -g)" \
  -v "$tmp:/fixtures" "$node_image" sh -ec '
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
    -keyout /fixtures/certificates/testflow.key -out /fixtures/certificates/testflow.crt \
    -subj /CN=nginx-service -addext subjectAltName=DNS:nginx-service,DNS:localhost 2>/dev/null
  chown 0:101 /fixtures/certificates/testflow.key
  chmod 640 /fixtures/certificates/testflow.key
  node -e '\''require("fs").writeFileSync("/fixtures/backend.env", "JWT_SECRET=" + require("crypto").randomBytes(32).toString("hex") + "\n", {mode: 0o600})'\''
  chown "$TESTFLOW_FIXTURE_UID:$TESTFLOW_FIXTURE_GID" /fixtures/backend.env
  mkdir /fixtures/foreign-owned
  touch /fixtures/foreign-owned/keep
  chmod 700 /fixtures/foreign-owned
  chown -R 2001:2001 /fixtures/foreign-owned
'
# Supply a fresh secret without printing it or embedding it in tracked configuration.
cat >"$tmp/secret.yml" <<EOF
services:
  backend-service:
    env_file: $tmp/backend.env
    environment: !override
      MONGO_URI: mongodb://mongodb-service:27017/testflow-images-smoke
      MONGO_AUTH_POLICY: legacy-no-auth
      NODE_EXTRA_CA_CERTS: /fixtures/certificates/testflow.crt
      FRONTEND_URL: https://localhost/testflow
      TRUST_PROXY_HOPS: "1"
EOF
export COMPOSE_FILE="$COMPOSE_FILE:$tmp/secret.yml"
docker compose build
docker run --rm -v "$tmp/evidence:/evidencias_testes" "$node_image" chown 0:0 /evidencias_testes
# Exercise dev.sh's real --wait path without touching this checkout's .env or git config.
mkdir -p "$tmp/dev/scripts"
cp scripts/dev.sh "$tmp/dev/scripts/dev.sh"
cp .env.example "$tmp/dev/.env.example"
git init -q "$tmp/dev"
sh "$tmp/dev/scripts/dev.sh" up
for service in backend-service frontend-service nginx-service; do
  uid=$(docker compose exec -T "$service" id -u)
  [ "$uid" -ne 0 ] || { echo "$service is running as root" >&2; exit 1; }
done
backend_cid=$(docker compose ps -q backend-service)
[ "$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}' "$backend_cid")" = true ] \
  || { echo 'backend-service must run with a read-only root filesystem' >&2; exit 1; }
docker inspect --format '{{json .HostConfig.CapDrop}}' "$backend_cid" | grep -q '"ALL"' \
  || { echo 'backend-service must drop ALL capabilities' >&2; exit 1; }
docker inspect --format '{{json .HostConfig.SecurityOpt}}' "$backend_cid" | grep -q 'no-new-privileges:true' \
  || { echo 'backend-service must set no-new-privileges:true' >&2; exit 1; }
docker compose exec -T backend-service node images-smoke.cjs fresh

# Re-run the actual published Compose against existing root-owned storage.
docker compose down -v --remove-orphans
mkdir -p "$tmp/deploy/prod"
git init -q "$tmp/deploy/prod"
REGISTRY=localhost IMAGE_OWNER="$COMPOSE_PROJECT_NAME" RELEASE_TAG=latest \
  sh scripts/ci/format-prod.sh "$root" "$tmp/deploy/prod"
for component in backend frontend nginx; do
  docker image tag "${COMPOSE_PROJECT_NAME}-${component}-service" \
    "localhost/${COMPOSE_PROJECT_NAME}/testflow-${component}:latest"
done
cat >"$tmp/pull.yml" <<EOF
services:
  evidence-init:
    pull_policy: never
  backend-service:
    pull_policy: never
  frontend-service:
    pull_policy: never
  nginx-service:
    pull_policy: never
EOF
export COMPOSE_FILE="$tmp/deploy/prod/docker-compose.yml:$tmp/compose.yml:$tmp/secret.yml:$tmp/pull.yml"
docker run --rm -v "$tmp/evidence:/evidencias_testes" "$node_image" sh -ec '
  mkdir -p /evidencias_testes/legacy
  printf "existing evidence\n" > /evidencias_testes/legacy/keep.txt
  chmod 700 /evidencias_testes/legacy
  chmod 600 /evidencias_testes/legacy/keep.txt
  chown -Rh 0:0 /evidencias_testes
'
docker compose up -d --wait
docker compose exec -T backend-service node images-smoke.cjs
echo 'ok - production Compose automatically migrates legacy storage'

# Default TLS mode ("https") must refuse to start without certificates (no silent HTTP downgrade).
mkdir "$tmp/no-certificates"
if docker run --rm --network "${COMPOSE_PROJECT_NAME}_default" \
  -v "$tmp/no-certificates:/etc/nginx/ssl:ro" \
  "${COMPOSE_PROJECT_NAME}-nginx-service" >"$tmp/https-missing-error" 2>&1; then
  echo 'nginx started in default HTTPS mode without certificates' >&2
  exit 1
fi
grep -q 'NGINX_TLS_MODE=http' "$tmp/https-missing-error"
echo 'ok - default HTTPS mode refuses startup without certificates'

# Invalid TLS mode must fail fast.
if docker run --rm -e 'NGINX_TLS_MODE=invalid' \
  -v "$tmp/no-certificates:/etc/nginx/ssl:ro" \
  "${COMPOSE_PROJECT_NAME}-nginx-service" >"$tmp/tls-mode-error" 2>&1; then
  echo 'invalid NGINX_TLS_MODE was accepted' >&2
  exit 1
fi
grep -q 'NGINX_TLS_MODE must be' "$tmp/tls-mode-error"

# Mismatched TLS certificate and private key must fail startup validation.
docker run --rm -v "$tmp/certificates:/certificates" "$node_image" sh -ec '
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
    -keyout /certificates/other.key -out /certificates/other.crt \
    -subj /CN=other.test 2>/dev/null
  chown 0:101 /certificates/other.key
  chmod 640 /certificates/other.key
'
if docker run --rm \
  -v "$tmp/certificates/testflow.crt:/etc/nginx/ssl/testflow.crt:ro" \
  -v "$tmp/certificates/other.key:/etc/nginx/ssl/testflow.key:ro" \
  "${COMPOSE_PROJECT_NAME}-nginx-service" >"$tmp/tls-mismatch-error" 2>&1; then
  echo 'mismatched TLS certificate and key were accepted' >&2
  exit 1
fi
echo 'ok - mismatched TLS certificate and private key fail startup validation'

# Explicit NGINX_TLS_MODE=http serves HTTP with the shared security headers (and without HSTS).
docker run --rm --network "${COMPOSE_PROJECT_NAME}_default" \
  -e NGINX_TLS_MODE=http \
  -e FRONTEND_URL=http://localhost/testflow \
  -v "$tmp/no-certificates:/etc/nginx/ssl:ro" \
  --entrypoint sh "${COMPOSE_PROJECT_NAME}-nginx-service" -ec '
    /etc/nginx/entrypoint.sh &
    nginx_pid=$!
    trap "kill $nginx_pid; wait $nginx_pid || true" EXIT
    for attempt in 1 2 3 4 5; do
      if wget -q -S -O /tmp/index http://127.0.0.1:8080/testflow/ 2>/tmp/headers; then
        grep -q "<html" /tmp/index
        grep -qi "^  X-Frame-Options: SAMEORIGIN" /tmp/headers
        grep -qi "^  X-Content-Type-Options: nosniff" /tmp/headers
        grep -qi "^  Referrer-Policy: strict-origin-when-cross-origin" /tmp/headers
        grep -qi "^  Permissions-Policy: geolocation=()" /tmp/headers
        grep -qi "^  Content-Security-Policy: default-src" /tmp/headers
        if grep -qi "^  Strict-Transport-Security:" /tmp/headers; then
          echo "HSTS must not be emitted on plain HTTP mode" >&2
          exit 1
        fi
        echo "ok - explicit HTTP mode serves frontend with shared security headers"
        exit 0
      fi
      sleep 1
    done
    exit 1
  '
# Deployment settings cannot inject nginx configuration.
if docker run --rm -e 'NGINX_PUBLIC_ORIGIN=https://safe.test;return 200;' \
  "${COMPOSE_PROJECT_NAME}-nginx-service"; then
  echo 'invalid public origin was accepted' >&2
  exit 1
fi

# Existing root-only TLS files must report the required migration before nginx starts.
docker run --rm -v "$tmp/certificates:/certificates" "$node_image" sh -ec '
  cp /certificates/testflow.key /certificates/unreadable.key
  chown 0:0 /certificates/unreadable.key
  chmod 600 /certificates/unreadable.key
'
if docker run --rm -v "$tmp/certificates/testflow.crt:/etc/nginx/ssl/testflow.crt:ro" \
  -v "$tmp/certificates/unreadable.key:/etc/nginx/ssl/testflow.key:ro" \
  "${COMPOSE_PROJECT_NAME}-nginx-service" >"$tmp/tls-error" 2>&1; then
  echo 'root-only TLS key was accepted' >&2
  exit 1
fi
grep -q 'TLS certificate and private key must be readable by nginx' "$tmp/tls-error"
if docker run --rm -v "$tmp/certificates/unreadable.key:/etc/nginx/ssl/testflow.crt:ro" \
  -v "$tmp/certificates/testflow.key:/etc/nginx/ssl/testflow.key:ro" \
  "${COMPOSE_PROJECT_NAME}-nginx-service" >"$tmp/tls-error" 2>&1; then
  echo 'root-only TLS certificate was accepted' >&2
  exit 1
fi
grep -q 'TLS certificate and private key must be readable by nginx' "$tmp/tls-error"
echo 'ok - unreadable legacy TLS certificate/key fail with a migration diagnostic'
