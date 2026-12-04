#!/bin/sh
# End-to-end tests: Playwright in its own container, against the production frontend and nginx of a
# disposable stack, over an isolated network.
set -eu
cd "$(dirname "$0")/../.."
. scripts/ci/stack.sh
PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe
TESTFLOW_CI_WEB=1
TESTFLOW_CI_SERVICES='mongodb-service backend-service frontend-service nginx-service'
npm_cache="${HOME:?set HOME}/.cache/tf-scanners/npm"
if ! mkdir -p "$npm_cache" 2>/dev/null || [ ! -d "$npm_cache" ] || [ ! -w "$npm_cache" ]; then
  echo "ci-e2e: cache directory '$npm_cache' must exist and be writable; run: mkdir -p \"$npm_cache\"" >&2
  exit 1
fi
rm -rf reports/e2e
open_ci_stack
# The first test registers the administrator on the setup screen, with a code issued like an operator does.
setup_code=$(ci_compose exec -T backend-service node setup-code.js)
mask_secret "$setup_code"
printf 'TESTFLOW_E2E_SETUP_CODE=%s\n' "$setup_code" >> "$ci_directory/e2e.env"
# The image carries the browsers; npm only installs the test runner, without install scripts.
output="$ci_directory/e2e.out"
status=0
docker run --rm --init --shm-size=1g --user "$(id -u):$(id -g)" -e HOME=/tmp -e CI \
  --mount "type=bind,source=$npm_cache,target=/cache/npm" -e npm_config_cache=/cache/npm \
  --env-file "$ci_directory/e2e.env" \
  --network "${TESTFLOW_CI_PROJECT}_default" -v "$PWD":/work -w /work/tests/e2e "$PLAYWRIGHT_IMAGE" \
  sh -c 'npm ci --ignore-scripts --no-audit --no-fund && npx playwright test' > "$output" 2>&1 || status=$?
# The CI log shows the output, so it is printed without the administrator's generated password or the
# activation code, and
# the run publishes no report: the browser steps carry the typed values, and a report embeds them in a
# form no text search sees.
password=$(sed -n 's/^TESTFLOW_E2E_PASSWORD=//p' "$ci_directory/e2e.env")
sed -e "s/$password/***/g" -e "s/$setup_code/***/g" "$output"
if grep -qF -e "$password" -e "$setup_code" "$output"; then
  echo 'ci-e2e: the generated password or code appears in the e2e output' >&2
  exit 1
fi
if [ -e reports/e2e ]; then
  echo 'ci-e2e: the run left a report in reports/e2e, which would be published' >&2
  exit 1
fi
exit "$status"
