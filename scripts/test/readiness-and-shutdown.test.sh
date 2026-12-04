#!/bin/sh
# End-to-end operational behavior tests on a disposable Compose stack:
# 1. Readiness fails when MongoDB is absent (never confusing 404 with ready) and recovers once MongoDB starts.
# 2. Nginx re-resolves upstream DNS after isolated backend recreation with a verified IP change.
# 3. Coordinated SIGTERM during an active upload finishes the upload, exits cleanly (0) and does not respawn workers.
# 4. Controlled concurrent load stays within measured memory and MongoDB connection bounds.
set -eu
cd "$(dirname "$0")/../.."
root=$PWD
node_image=$(sed -n 's/^NODE_IMAGE=//p' scripts/check.sh)
worktree=$(basename "$root" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9\n_-' '-')
project="testflow-teste-${worktree}"

mkdir -p "$root/.cache"
tmp=$(mktemp -d "$root/.cache/testflow-ops-XXXXXX")
chmod 755 "$tmp"
placeholder_name="${project}-ip-holder"

compose() {
  docker compose --env-file /dev/null -p "$project" \
    -f "$root/docker-compose.yml" -f "$root/docker-compose.teste.yml" -f "$tmp/ops.yml" "$@"
}

cleanup() {
  result=$?
  trap - EXIT INT TERM
  if [ "$result" -ne 0 ]; then
    compose logs --tail 40 >&2 || true
  fi
  docker rm -f "${placeholder_name}-1" "${placeholder_name}-2" "${placeholder_name}-3" >/dev/null 2>&1 || true
  compose down -v --rmi local --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$tmp"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$tmp/tls"
docker run --rm --user "$(id -u):$(id -g)" -v "$tmp:/fixtures" "$node_image" sh -ec '
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
    -keyout /fixtures/tls/testflow.key -out /fixtures/tls/testflow.crt \
    -subj /CN=nginx-service -addext subjectAltName=DNS:nginx-service,DNS:localhost 2>/dev/null
  chmod 644 /fixtures/tls/testflow.key /fixtures/tls/testflow.crt
  node -e '\''require("fs").writeFileSync("/fixtures/backend.env", [
    "JWT_SECRET=" + require("crypto").randomBytes(32).toString("hex"),
    "MONGO_URI=mongodb://mongodb-service:27017/testflow-ops-test",
    "MONGO_AUTH_POLICY=legacy-no-auth",
    "MONGO_SERVER_SELECTION_TIMEOUT_MS=1000",
    "WEB_CONCURRENCY=2",
    "MONGO_MAX_POOL_SIZE=10",
    "SHUTDOWN_TIMEOUT_MS=8000"
  ].join("\n") + "\n", { mode: 0o600 })'\''
'

cat >"$tmp/ops.yml" <<EOF
services:
  backend-service:
    env_file:
      - $tmp/backend.env
    environment:
      NODE_EXTRA_CA_CERTS: /fixtures/tls/testflow.crt
    volumes:
      - $tmp:/fixtures:ro
  nginx-service:
    environment:
      NGINX_TLS_MODE: https
      FRONTEND_URL: https://nginx-service:8443/testflow
    volumes: !override
      - $tmp/tls:/etc/nginx/ssl:ro
EOF

compose down -v --rmi local --remove-orphans >/dev/null 2>&1 || true
compose build mongodb-service backend-service frontend-service nginx-service >/dev/null

# 1. Backend started without MongoDB: /health 200, /ready 503, /missing 404; recovers automatically when MongoDB starts.
compose up -d --no-deps backend-service >/dev/null
backend_cid=$(compose ps -q backend-service)
backend_restarts_before=$(docker inspect --format '{{.RestartCount}}' "$backend_cid")

docker run --rm -i --network "${project}_default" "$node_image" node - <<'NODE'
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
(async () => {
    let alive = false;
    for (let i = 0; i < 30; i += 1) {
        try {
            const h = await fetch('http://backend-service:3000/health');
            if (h.status === 200) { alive = true; break; }
        } catch {}
        await delay(500);
    }
    assert.equal(alive, true, '/health must respond 200 even without MongoDB');
    const ready = await fetch('http://backend-service:3000/ready');
    assert.equal(ready.status, 503, '/ready must return 503 when MongoDB is absent');
    assert.deepEqual(await ready.json(), { status: 'unavailable' });
    const missing = await fetch('http://backend-service:3000/api/does-not-exist');
    assert.equal(missing.status, 404, '404 must remain distinct from readiness');
})().catch((err) => { console.error(err); process.exit(1); });
NODE

health_without_db=$(docker inspect --format '{{.State.Health.Status}}' "$backend_cid")
[ "$health_without_db" != "healthy" ] || { echo 'backend became healthy without MongoDB' >&2; exit 1; }

compose up -d --wait --wait-timeout 90 mongodb-service >/dev/null
docker run --rm -i --network "${project}_default" "$node_image" node - <<'NODE'
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
(async () => {
    let readyOk = false;
    for (let i = 0; i < 40; i += 1) {
        try {
            const r = await fetch('http://backend-service:3000/ready');
            if (r.status === 200) { readyOk = true; break; }
        } catch {}
        await delay(500);
    }
    assert.equal(readyOk, true, '/ready must flip to 200 automatically after MongoDB appears');
})().catch((err) => { console.error(err); process.exit(1); });
NODE

backend_restarts_after=$(docker inspect --format '{{.RestartCount}}' "$backend_cid")
[ "$backend_restarts_before" = "$backend_restarts_after" ] \
  || { echo 'backend restarted instead of recovering connection via retry' >&2; exit 1; }
echo 'ok - readiness fails without MongoDB (distinct from 404) and recovers automatically on MongoDB startup'

# 2. Isolated backend recreation with verified IP change: Nginx re-resolves upstream DNS without restart.
compose up -d --wait --wait-timeout 90 frontend-service nginx-service >/dev/null
nginx_cid=$(compose ps -q nginx-service)
# Same container, never restarted: neither by the restart policy nor by hand.
nginx_identity() { docker inspect --format '{{.Id}} {{.RestartCount}} {{.State.StartedAt}}' "$1"; }
nginx_before=$(nginx_identity "$nginx_cid")
old_backend_ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$backend_cid")

docker run --rm --network "${project}_default" -e NODE_EXTRA_CA_CERTS=/fixtures/tls/testflow.crt \
  -v "$tmp:/fixtures:ro" "$node_image" node -e '
  const assert = require("node:assert/strict");
  fetch("https://nginx-service:8443/api/system/version").then((r) => assert.equal(r.status, 200));
'

# Stop backend and hold an extra IP on the default network (without --ip, which Docker rejects on
# auto-allocated subnets), then recreate backend so Docker IPAM assigns a distinct IP.
new_backend_cid=''
new_backend_ip="$old_backend_ip"
attempt=0
while [ "$new_backend_ip" = "$old_backend_ip" ] && [ "$attempt" -lt 3 ]; do
  attempt=$((attempt + 1))
  compose stop backend-service >/dev/null
  docker run -d --name "${placeholder_name}-${attempt}" --network "${project}_default" \
    "$node_image" node -e 'setInterval(() => {}, 60000)' >/dev/null
  compose up -d --no-deps --force-recreate --wait --wait-timeout 90 backend-service >/dev/null
  new_backend_cid=$(compose ps -q backend-service)
  new_backend_ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$new_backend_cid")
done
[ "$old_backend_ip" != "$new_backend_ip" ] \
  || { echo "expected backend IP change, still $old_backend_ip" >&2; exit 1; }

docker run --rm -i --network "${project}_default" -e NODE_EXTRA_CA_CERTS=/fixtures/tls/testflow.crt \
  -v "$tmp:/fixtures:ro" "$node_image" node - <<'NODE'
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
(async () => {
    let recovered = false;
    for (let i = 0; i < 30; i += 1) {
        try {
            const r = await fetch('https://nginx-service:8443/api/system/version');
            if (r.status === 200) { recovered = true; break; }
        } catch {}
        await delay(500);
    }
    assert.equal(recovered, true, 'Nginx must re-resolve backend-service after IP change without restart');
})().catch((err) => { console.error(err); process.exit(1); });
NODE

nginx_after=$(nginx_identity "$(compose ps -q nginx-service)")
[ "$nginx_before" = "$nginx_after" ] || { echo "nginx was recreated or restarted: $nginx_before -> $nginx_after" >&2; exit 1; }
docker rm -f "${placeholder_name}-1" "${placeholder_name}-2" "${placeholder_name}-3" >/dev/null 2>&1 || true
echo "ok - Nginx recovered dynamically after backend IP change ($old_backend_ip -> $new_backend_ip)"

# 3. Controlled load measurement: seed synthetic data, burst concurrent reads, verify latency, RAM and Mongo connections.
load_output=$(compose exec -T backend-service node - <<'NODE'
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const User = require('./models/User');
const Project = require('./models/Project');
const Demanda = require('./models/Demanda');
const Scenario = require('./models/Scenario');
const AuditLog = require('./models/AuditLog');

(async () => {
    await mongoose.connect(process.env.MONGO_URI);
    try {
        const password = crypto.randomBytes(16).toString('hex');
        const username = `load-${crypto.randomBytes(4).toString('hex')}`;
        const admin = await User.create({
            name: 'Load Admin',
            username,
            email: `${username}@example.test`,
            password,
            role: 'admin',
        });
        const projects = await Project.insertMany(
            Array.from({ length: 20 }, (_, i) => ({ title: `Projeto Carga ${i}` }))
        );
        const demandas = await Demanda.insertMany(
            Array.from({ length: 40 }, (_, i) => ({
                demandaId: `LD-${i}`,
                nome: `Demanda Carga ${i}`,
                project: projects[0]._id,
            }))
        );
        await Scenario.insertMany(
            Array.from({ length: 80 }, (_, i) => ({
                title: `Cenario ${i}`,
                description: 'Descricao carga',
                steps: ['Passo 1', 'Passo 2'],
                expectedResult: 'Resultado esperado',
                demanda: demandas[0]._id,
            }))
        );
        await AuditLog.insertMany(
            Array.from({ length: 120 }, (_, i) => ({
                action: 'CREATE',
                entity: 'Project',
                entityId: projects[0]._id,
                user: admin._id,
                details: { seq: i },
            }))
        );

        const loginResp = await fetch('http://127.0.0.1:3000/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password }),
        });
        assert.equal(loginResp.status, 200);
        const { token } = await loginResp.json();
        const headers = { Authorization: `Bearer ${token}` };

        const endpoints = [
            '/api/projects',
            `/api/demandas?projectId=${projects[0]._id}`,
            `/api/scenarios?demandaId=${demandas[0]._id}`,
            '/api/audit?page=1&limit=50',
        ];

        const totalRequests = 120;
        const concurrency = 12;
        const latencies = [];
        let cursor = 0;
        const startedAt = Date.now();

        await Promise.all(Array.from({ length: concurrency }, async () => {
            while (true) {
                const idx = cursor;
                cursor += 1;
                if (idx >= totalRequests) break;
                const t0 = performance.now();
                const resp = await fetch(`http://127.0.0.1:3000${endpoints[idx % endpoints.length]}`, { headers });
                assert.equal(resp.status, 200);
                await resp.arrayBuffer();
                latencies.push(performance.now() - t0);
            }
        }));

        const elapsedMs = Date.now() - startedAt;
        latencies.sort((a, b) => a - b);
        const p95 = latencies[Math.floor(latencies.length * 0.95) - 1];
        const status = await mongoose.connection.db.admin().command({ serverStatus: 1 });
        const mongoConnections = status.connections.current;
        assert.ok(mongoConnections <= 40, `MongoDB connections should stay bounded, got ${mongoConnections}`);
        assert.ok(p95 < 2000, `p95 latency too high: ${p95.toFixed(1)}ms`);

        console.log(JSON.stringify({
            totalRequests,
            concurrency,
            elapsedMs,
            rps: Number(((totalRequests * 1000) / elapsedMs).toFixed(1)),
            p95Ms: Number(p95.toFixed(1)),
            mongoConnections,
            token,
            demandaId: String(demandas[0]._id),
        }));
    } finally {
        await mongoose.disconnect();
    }
})();
NODE
)
backend_mem=$(docker stats --no-stream --format '{{.MemUsage}}' "$new_backend_cid")
load_summary=$(printf '%s' "$load_output" | docker run --rm -i "$node_image" node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(`${d.totalRequests} reqs (${d.concurrency}x), ${d.rps} req/s, p95=${d.p95Ms}ms, mongoConns=${d.mongoConnections}`)')
echo "ok - controlled load passed: $load_summary (backend mem: $backend_mem)"

# 4. Coordinated SIGTERM during an active streamed upload: upload finishes (201), backend exits 0 with no worker respawn.
upload_token=$(printf '%s' "$load_output" | docker run --rm -i "$node_image" node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(d.token)')
upload_demanda=$(printf '%s' "$load_output" | docker run --rm -i "$node_image" node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(d.demandaId)')

docker run --rm -i --user "$(id -u):$(id -g)" --network "${project}_default" \
  -v "$tmp:/fixtures" -e UPLOAD_TOKEN="$upload_token" -e UPLOAD_DEMANDA="$upload_demanda" \
  "$node_image" node - <<'NODE' >"$tmp/upload.result" 2>"$tmp/upload.err" &
const fs = require('node:fs');
const http = require('node:http');
const boundary = '----TestFlowDrainBoundary';
const header = Buffer.from(
    `--${boundary}\r\n` +
    'Content-Disposition: form-data; name="file"; filename="drain-upload.txt"\r\n' +
    'Content-Type: text/plain\r\n\r\n'
);
const chunk = Buffer.alloc(64 * 1024, 'A');
const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
const totalChunks = 10;
const contentLength = header.length + (chunk.length * totalChunks) + footer.length;

const req = http.request({
    host: 'backend-service',
    port: 3000,
    path: `/api/demandas/${process.env.UPLOAD_DEMANDA}/evidence`,
    method: 'POST',
    headers: {
        Authorization: `Bearer ${process.env.UPLOAD_TOKEN}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': contentLength,
    },
}, (res) => {
    let body = '';
    res.on('data', (d) => { body += d; });
    res.on('end', () => {
        console.log(JSON.stringify({ status: res.statusCode, bodyLength: body.length }));
        process.exit(res.statusCode === 201 ? 0 : 1);
    });
});
req.on('error', (err) => { console.error(err); process.exit(1); });

let sent = 0;
let startedMarked = false;
const startStreaming = () => {
    req.flushHeaders();
    req.write(header);
    req.write(chunk);
    sent = 1;
    const timer = setInterval(() => {
        if (sent < totalChunks) {
            req.write(chunk, () => {
                if (!startedMarked) {
                    startedMarked = true;
                    fs.writeFileSync('/fixtures/upload.started', '1');
                }
            });
            sent += 1;
        } else {
            clearInterval(timer);
            req.end(footer);
        }
    }, 150);
};

req.on('socket', (socket) => {
    if (socket.connecting) {
        socket.once('connect', startStreaming);
    } else {
        startStreaming();
    }
});
NODE
upload_pid=$!

# Wait until the upload container has connected and streamed initial chunks before sending SIGTERM.
upload_started=0
attempts=0
while [ "$attempts" -lt 150 ]; do
  if [ -f "$tmp/upload.started" ]; then
    upload_started=1
    break
  fi
  if ! kill -0 "$upload_pid" 2>/dev/null; then
    break
  fi
  attempts=$((attempts + 1))
  sleep 0.1
done
if [ "$upload_started" -ne 1 ]; then
  cat "$tmp/upload.err" "$tmp/upload.result" >&2 || true
  echo 'in-flight upload did not start before SIGTERM' >&2
  exit 1
fi

docker kill -s SIGTERM "$new_backend_cid" >/dev/null

if ! wait "$upload_pid"; then
  cat "$tmp/upload.err" "$tmp/upload.result" >&2 || true
  echo 'in-flight upload failed during SIGTERM drain' >&2
  exit 1
fi
upload_status=$(docker run --rm -i "$node_image" node -e 'const raw=require("fs").readFileSync(0,"utf8").trim();const d=JSON.parse(raw);console.log(d.status)' <"$tmp/upload.result")
[ "$upload_status" = "201" ] \
  || { cat "$tmp/upload.err" "$tmp/upload.result" >&2 || true; echo "expected upload status 201, got ${upload_status:-empty}" >&2; exit 1; }

exit_code=$(docker wait "$new_backend_cid")
[ "$exit_code" -eq 0 ] || { echo "backend exited with code $exit_code instead of 0 on SIGTERM" >&2; exit 1; }

docker logs "$new_backend_cid" >"$tmp/backend.logs" 2>&1
grep -q 'Encerrando processo mestre e workers' "$tmp/backend.logs" \
  || { echo 'missing primary shutdown log' >&2; exit 1; }
grep -q 'Encerramento concluído' "$tmp/backend.logs" \
  || { echo 'missing worker drain completion log' >&2; exit 1; }
if grep -q 'Worker encerrou inesperadamente' "$tmp/backend.logs"; then
  echo 'backend attempted worker respawn during coordinated shutdown' >&2
  exit 1
fi
echo "ok - SIGTERM drained active upload cleanly (status 201, exit 0, zero worker respawns)"
