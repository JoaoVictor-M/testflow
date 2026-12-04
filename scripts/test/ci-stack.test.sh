#!/bin/sh
# Exercise the CI stack runners (dast-full, e2e, dast-baseline) with a fake Docker:
# services started, credentials handling, failure propagation and cleanup.
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/repo/scripts/ci" "$tmp/bin"
for script in stack.sh dast-full.sh e2e.sh dast-baseline.sh; do
  cp "$root/scripts/ci/$script" "$tmp/repo/scripts/ci/$script"
done
cp "$root/scripts/check.sh" "$tmp/repo/scripts/check.sh" # dast-full reads the pinned Node image from it

cat > "$tmp/bin/docker" <<'EOF'
#!/bin/sh
echo "$*" >> "$TESTFLOW_DOCKER_LOG"
printf '%s\n' "${TESTFLOW_CI_PROJECT:-}" > "$TESTFLOW_PROJECT_LOG"
case "$*" in *'up -d'*) env | grep '^RECOVERY_' > "$TESTFLOW_PROJECT_LOG.limits" || true ;; esac
case "$*" in *'up -d'*'nginx-service'*) [ -f "$TESTFLOW_CI_TLS/testflow.crt" ] && [ -f "$TESTFLOW_CI_TLS/testflow.key" ] || exit 1 ;; esac
previous=
for argument in "$@"; do
  if [ "$previous" = --env-file ] && [ "$argument" != /dev/null ]; then cp "$argument" "$TESTFLOW_ENV_COPY"; fi
  previous=$argument
done
case "$*" in *playwright*)
  password=$(sed -n 's/^TESTFLOW_E2E_PASSWORD=//p' "$TESTFLOW_ENV_COPY")
  case "${TESTFLOW_LEAK:-}" in
    report) mkdir -p reports/e2e && echo "$password" > reports/e2e/relatorio.txt ;;
    output) echo "$password" ;;
    code) echo 'FIXTU-RECOD-EFIXT-URECD' ;;
  esac ;;
esac
case "$*" in *'exec -T backend-service node setup-code.js'*) echo 'FIXTU-RECOD-EFIXT-URECD' ;; esac
case "$TESTFLOW_FAIL_ON:$*" in 'logs mongodb-service:'*'up -d'*) exit 1 ;; esac
case "$*" in *"$TESTFLOW_FAIL_ON"*) exit 1 ;; esac
EOF
chmod +x "$tmp/bin/docker"
printf '#!/bin/sh\nprintf "1001\\n"\n' > "$tmp/bin/id"
chmod +x "$tmp/bin/id"

run_target() {
  : > "$tmp/docker.log"
  rm -f "$tmp/env.copy"
  HOME="${TEST_HOME:-$tmp/home}" PATH="$tmp/bin:$PATH" TESTFLOW_DOCKER_LOG="$tmp/docker.log" TESTFLOW_PROJECT_LOG="$tmp/project" \
    TESTFLOW_ENV_COPY="$tmp/env.copy" TESTFLOW_FAIL_ON="$2" sh "${TARGET_DIR:-$tmp/repo}/scripts/ci/$1" > "$tmp/output" 2>&1
}
cleaned() { grep -q 'down -v --rmi local --remove-orphans' "$tmp/docker.log" && [ -z "$(ls -A "${TARGET_DIR:-$tmp/repo}/.cache")" ]; }

# dast-full starts only mongodb-service and backend-service on the shared compose layers.
run_target dast-full.sh @never@
first_project=$(cat "$tmp/project")
[ "$first_project" = 'testflow-teste-repo' ]
grep -q -- '-f docker-compose.yml -f docker-compose.teste.yml up -d --build --wait --wait-timeout 180 mongodb-service backend-service' "$tmp/docker.log"
grep -q -- '--user 1001:1001 -w /zap/wrk -e HOME=/tmp -e USER=zap -e JAVA_TOOL_OPTIONS=-Duser.home=/tmp' "$tmp/docker.log"
grep -q 'zap-full-scan.py -t http://backend-service:3000 -r report_html.html' "$tmp/docker.log"
cleaned
echo 'ok - dast-full runs on isolated production+test layers and cleans up'
[ "$(grep -c '_MAX=1000000$' "$tmp/project.limits")" -eq 5 ]

grep -q 'node:[0-9.]*@sha256:[0-9a-f]* node scripts/ci/dast-api.cjs seed reports/zap /secrets' "$tmp/docker.log"
for profile in anonymous viewer analyst admin; do
  grep -q -- "--env-file .*/zap-$profile.env .*zap-api-scan.py .* sh -t openapi-$profile.json -f openapi -r api-$profile.html" "$tmp/docker.log"
  grep -q "node scripts/ci/dast-api.cjs coverage $profile /secrets/backend.log" "$tmp/docker.log"
done
! grep -qF 'FIXTU-RECOD-EFIXT-URECD' "$tmp/docker.log"
echo 'ok - dast-full scans and measures every profile and keeps the setup code off the command line'

run_target dast-full.sh @never@
[ "$first_project" = "$(cat "$tmp/project")" ]
cp -R "$tmp/repo" "$tmp/Other Tree"
TARGET_DIR="$tmp/Other Tree" run_target dast-full.sh @never@
[ "$(cat "$tmp/project")" = 'testflow-teste-other-tree' ]
echo 'ok - project name is fixed per worktree and distinct across worktrees'

for failure in 'up -d' zap-full-scan.py 'node setup-code.js' 'dast-api.cjs seed' 'openapi-viewer.json' 'coverage admin' 'logs mongodb-service' 'down -v --rmi local --remove-orphans'; do
  if run_target dast-full.sh "$failure"; then echo "FAIL - dast-full accepted failure: $failure" >&2; exit 1; fi
  cleaned
  [ "$failure" != 'up -d' ] || ! grep -q 'zap-full-scan.py' "$tmp/docker.log"
done
echo 'ok - dast-full propagates every failure and removes temporary secrets'

# e2e starts the full browser stack, issues a setup code and redacts/refuses credential leaks.
run_target e2e.sh @never@
grep -q -- '-f docker-compose.yml -f docker-compose.teste.yml up -d --build --wait --wait-timeout 180 mongodb-service backend-service frontend-service nginx-service' "$tmp/docker.log"
grep -q -- "--mount type=bind,source=$tmp/home/.cache/tf-scanners/npm,target=/cache/npm" "$tmp/docker.log"
grep -q -- '-e npm_config_cache=/cache/npm' "$tmp/docker.log"
grep -q -- '-w /work/tests/e2e' "$tmp/docker.log"
grep -q 'npx playwright test' "$tmp/docker.log"
grep -qx 'TESTFLOW_E2E_USER=admin' "$tmp/env.copy"
grep -qE '^TESTFLOW_E2E_PASSWORD=Aa1@[a-f0-9]{32}$' "$tmp/env.copy"
grep -qx 'TESTFLOW_E2E_URL=https://nginx-service:8443' "$tmp/env.copy"
password=$(sed -n 's/^TESTFLOW_E2E_PASSWORD=//p' "$tmp/env.copy")
! grep -qF "$password" "$tmp/docker.log"
cleaned
echo 'ok - e2e starts the browser stack and keeps credentials off the command line'

mkdir -p "$tmp/ro-home/.cache/tf-scanners"
chmod 500 "$tmp/ro-home/.cache/tf-scanners"
if TEST_HOME="$tmp/ro-home" run_target e2e.sh @never@; then echo 'FAIL - e2e accepted unwritable cache' >&2; exit 1; fi
[ ! -s "$tmp/docker.log" ]
chmod 700 "$tmp/ro-home/.cache/tf-scanners"
echo 'ok - e2e stops before calling docker when the shared npm cache is unwritable'

if TESTFLOW_LEAK=report run_target e2e.sh @never@; then echo 'FAIL - e2e accepted a report' >&2; exit 1; fi
grep -q 'left a report' "$tmp/output" && cleaned
if TESTFLOW_LEAK=output run_target e2e.sh @never@; then echo 'FAIL - e2e accepted leaked output' >&2; exit 1; fi
password=$(sed -n 's/^TESTFLOW_E2E_PASSWORD=//p' "$tmp/env.copy")
grep -q 'appears in the e2e output' "$tmp/output" && ! grep -qF "$password" "$tmp/output" && cleaned
if TESTFLOW_LEAK=code run_target e2e.sh @never@; then echo 'FAIL - e2e accepted a leaked code' >&2; exit 1; fi
! grep -qF 'FIXTU-RECOD-EFIXT-URECD' "$tmp/output" && cleaned
echo 'ok - e2e refuses reports, password and code leaks'

# dast-baseline runs the ZAP plan against the same browser stack.
run_target dast-baseline.sh @never@
[ ! -s "$tmp/project.limits" ] # only the full scan raises the attempt limits
grep -q -- '-f docker-compose.yml -f docker-compose.teste.yml up -d --build --wait --wait-timeout 180 mongodb-service backend-service frontend-service nginx-service' "$tmp/docker.log"
grep -q 'zap.sh -cmd -autorun /zap/plan/baseline.yaml' "$tmp/docker.log"
cleaned
echo 'ok - dast-baseline runs the plan against the same stack and cleans up'

for target in e2e.sh dast-baseline.sh; do
  for failure in 'node setup-code.js' 'up -d' 'playwright test' 'zap.sh' 'down -v --rmi local --remove-orphans'; do
    case "$target:$failure" in e2e.sh:zap.sh | dast-baseline.sh:'playwright test' | dast-baseline.sh:'node setup-code.js') continue ;; esac
    if run_target "$target" "$failure"; then echo "FAIL - $target accepted failure: $failure" >&2; exit 1; fi
    cleaned
  done
done
echo 'ok - e2e and dast-baseline propagate failures and clean up'
