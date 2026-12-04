#!/bin/sh
# Full ZAP gate in a disposable, isolated Compose project: the spider and active scan of the backend
# root, then an active API scan of the endpoint inventory (.zap/endpoints.json) for each profile.
set -eu
cd "$(dirname "$0")/../.."
. scripts/ci/stack.sh
ZAP_IMAGE=ghcr.io/zaproxy/zaproxy:stable@sha256:9624669db72f54d86c4b46a7064518bd9bf79d8c61a4c31befa9923489f328af
node_image=$(sed -n 's/^NODE_IMAGE=//p' scripts/check.sh)
export FRONTEND_URL=http://backend-service:3000
TESTFLOW_CI_SERVICES='mongodb-service backend-service'
# The attempt limits would answer the attacks before they reach the endpoints, and a limit hit in the
# middle of a comparison reads as an injection. The backend tests cover the limits themselves.
export RECOVERY_FORGOT_IDENTITY_MAX=1000000 RECOVERY_FORGOT_IP_MAX=1000000 \
  RECOVERY_RESET_IP_MAX=1000000 RECOVERY_RESET_TOKEN_MAX=1000000 RECOVERY_SETUP_IP_MAX=1000000
rm -rf reports/zap
mkdir -p reports/zap
open_ci_stack

# Runners may use a UID absent from the image's passwd file. Keep Java and Python in a writable home
# and start in the report folder: the scan scripts write their log to the working directory.
zap() {
  docker run --rm --init --name "${TESTFLOW_CI_PROJECT}-zap" --user "$(id -u):$(id -g)" -w /zap/wrk \
    -e HOME=/tmp -e USER=zap -e JAVA_TOOL_OPTIONS=-Duser.home=/tmp \
    --network "${TESTFLOW_CI_PROJECT}_default" \
    -v "$PWD/reports/zap:/zap/wrk:rw" "$@"
}
# The inventory tool in the Node image; the secret directory holds the session tokens.
dast_api() {
  docker run --rm --init --user "$(id -u):$(id -g)" --network "${TESTFLOW_CI_PROJECT}_default" \
    -e DAST_API=http://backend-service:3000 -e DAST_SETUP_CODE \
    -v "$PWD:/work" -v "$ci_directory:/secrets" -w /work "$node_image" node scripts/ci/dast-api.cjs "$@"
}
backend_log() { ci_compose logs --no-log-prefix --no-color backend-service; }

zap "$ZAP_IMAGE" zap-full-scan.py -t http://backend-service:3000 -r report_html.html

DAST_SETUP_CODE=$(ci_compose exec -T backend-service node setup-code.js)
export DAST_SETUP_CODE
mask_secret "$DAST_SETUP_CODE"
dast_api seed reports/zap /secrets

# Anonymous first, the administrator last: its scan changes the accounts.
failed=0
for profile in anonymous viewer analyst admin; do
  before=$(backend_log | wc -l)
  # The API scan policy ships in the image's home, which is not the writable one used here.
  # shellcheck disable=SC2016 # "$@" belongs to the shell inside the container
  zap --env-file "$ci_directory/zap-$profile.env" "$ZAP_IMAGE" \
    sh -c 'mkdir -p "$HOME/.ZAP" && cp -r /home/zap/.ZAP/policies "$HOME/.ZAP/" && exec zap-api-scan.py "$@"' sh \
    -t "openapi-$profile.json" -f openapi -r "api-$profile.html" || failed=1
  backend_log | tail -n "+$((before + 1))" >"$ci_directory/backend.log"
  dast_api coverage "$profile" /secrets/backend.log || failed=1
done
exit "$failed"
