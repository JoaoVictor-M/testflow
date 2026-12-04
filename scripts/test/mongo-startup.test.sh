#!/bin/sh
# Real MongoDB startup behavior on disposable tmpfs storage: a new volume has no application account.
# Never starts the application or mounts persistent data.
set -eu
cd "$(dirname "$0")/../.."
project="testflow-teste-$(basename "$PWD" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9\n_-' '-')"
compose() { docker compose --env-file /dev/null -p "$project" -f docker-compose.yml -f docker-compose.teste.yml "$@"; }
cleanup() {
  compose down -v --rmi local --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

start_mongo() {
  if ! compose up -d --wait --wait-timeout 90 mongodb-service; then
    compose logs --no-color mongodb-service
    exit 1
  fi
}
mongo_eval() { compose exec -T mongodb-service mongosh --quiet --eval "$1"; }
stop_mongo() { compose down -v --rmi local --remove-orphans >/dev/null 2>&1; }
no_users='if (db.getSiblingDB("testflow-db").users.countDocuments({}) !== 0) quit(1)'
stop_mongo

# Not even the variable that older releases used to create an administrator creates one.
export TESTFLOW_ADMIN_PASSWORD_HASH='$2b$10$xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
start_mongo
mongo_eval "$no_users"
mongo_eval '
  const database = db.getSiblingDB("testflow-db");
  database.startup_probe.insertOne({ _id: "probe", value: 42 });
  if (database.startup_probe.findOne({ _id: "probe" }).value !== 42) quit(1);
  database.startup_probe.drop();
'
echo 'mongo-startup: new volume without accounts, read/write passed'
