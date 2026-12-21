#!/usr/bin/env bash
# Docker smoke test: build the image, run it with the HARDENED production settings (read-only root,
# tmpfs /tmp, all capabilities dropped, no-new-privileges, memory/pids limits, named data volume),
# prove SIGTERM during the first-boot seed leaves a recoverable (empty) data dir, then probe
# /api/health, / and POST /api/query.
#
# Usage: scripts/docker-smoke.sh
# Env:
#   IMAGE_TAG        image tag to build/run          (default: fulcrum:smoke)
#   HOST_PORT        host port to publish on 127.0.0.1 (default: 0 = pick a free port)
#   WAIT_TIMEOUT     seconds to wait for /api/health (default: 180; first boot generates Parquet)
#   SKIP_BUILD=1     reuse an existing IMAGE_TAG instead of building
set -euo pipefail

IMAGE_TAG="${IMAGE_TAG:-fulcrum:smoke}"
HOST_PORT="${HOST_PORT:-0}"
WAIT_TIMEOUT="${WAIT_TIMEOUT:-180}"
SKIP_BUILD="${SKIP_BUILD:-0}"
CONTAINER="fulcrum-smoke-$$"
VOLUME="fulcrum-smoke-data-$$"
SEED_KILL_TEST="${SEED_KILL_TEST:-1}"
# Mirrors docker-compose.yml so the smoke test exercises what production runs.
HARDENING=(
  --read-only
  --tmpfs /tmp:rw,nosuid,size=512m
  --cap-drop ALL
  --security-opt no-new-privileges
  --memory 2g
  --pids-limit 256
  -v "${VOLUME}:/app/data"
)

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- smoke test FAILED (exit $status); container logs ---" >&2
    docker logs "$CONTAINER" >&2 2>&1 || true
  fi
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker volume rm -f "$VOLUME" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

http_code() {
  # usage: http_code <curl args...>; prints the status code ("000" on connection failure)
  curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$@" || true
}

if [ "$SKIP_BUILD" != "1" ]; then
  echo "==> Building $IMAGE_TAG"
  docker build -t "$IMAGE_TAG" "$repo_root"
fi

data_listing() {
  # Lists the data volume (including dot-files) via a throwaway container of the same image.
  docker run --rm --entrypoint ls "${HARDENING[@]}" "$IMAGE_TAG" -A /app/data
}

if [ "$SEED_KILL_TEST" = "1" ]; then
  echo "==> SIGTERM-during-seed recovery: starting a fresh container on an empty volume"
  docker run -d --name "$CONTAINER" "${HARDENING[@]}" "$IMAGE_TAG" >/dev/null
  seed_deadline=$((SECONDS + 60))
  until docker exec "$CONTAINER" ls -A /app/data 2>/dev/null | grep -q '^\.seed-'; do
    [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)" = "true" ] \
      || fail "container exited before the seed temp dir appeared"
    [ "$SECONDS" -lt "$seed_deadline" ] || fail "seed temp dir never appeared"
    sleep 0.2
  done
  docker kill --signal TERM "$CONTAINER" >/dev/null
  exit_code="$(timeout 60 docker wait "$CONTAINER")" || fail "container did not stop after SIGTERM within 60s"
  [ "$exit_code" = "0" ] || fail "container exit code after SIGTERM mid-seed was $exit_code (expected clean 0)"
  leftover="$(data_listing)"
  [ -z "$leftover" ] || fail "SIGTERM mid-seed left debris in /app/data: $leftover"
  docker rm -f "$CONTAINER" >/dev/null
  echo "OK: SIGTERM mid-seed -> clean exit 0, data dir empty (no torn Parquet, no lock, no temp dir)"
fi

echo "==> Starting container $CONTAINER (hardened: read-only root, tmpfs /tmp, cap-drop ALL)"
docker run -d --name "$CONTAINER" "${HARDENING[@]}" -p "127.0.0.1:${HOST_PORT}:3001" "$IMAGE_TAG" >/dev/null

mapped="$(docker port "$CONTAINER" 3001/tcp | head -n1)"
port="${mapped##*:}"
[ -n "$port" ] || fail "could not determine published port"
base="http://127.0.0.1:${port}"
echo "==> Container listening at $base"

echo "==> Waiting up to ${WAIT_TIMEOUT}s for GET /api/health"
deadline=$((SECONDS + WAIT_TIMEOUT))
until [ "$(http_code "$base/api/health")" = "200" ]; do
  if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)" != "true" ]; then
    fail "container exited before becoming healthy"
  fi
  [ "$SECONDS" -lt "$deadline" ] || fail "timed out waiting for /api/health"
  sleep 2
done
echo "OK: GET /api/health -> 200"

health_json="$(curl -s --max-time 10 "$base/api/health")"
echo "$health_json" | grep -q '"source":"synthetic"' || fail "health lacks dataset.source=synthetic: $health_json"
echo "$health_json" | grep -q '"duckdb":"ok"' || fail "health does not report duckdb ok: $health_json"
echo "OK: /api/health reports dataset.source=synthetic and DuckDB liveness"

# Restart on the SAME volume: the manifest-validated dataset is reused (no reseed, fast boot).
docker restart "$CONTAINER" >/dev/null
# A random published port changes across restarts; re-resolve it.
mapped="$(docker port "$CONTAINER" 3001/tcp | head -n1)"
base="http://127.0.0.1:${mapped##*:}"
restart_deadline=$((SECONDS + 60))
until [ "$(http_code "$base/api/health")" = "200" ]; do
  [ "$SECONDS" -lt "$restart_deadline" ] || fail "restart on existing volume did not become healthy"
  sleep 1
done
echo "OK: restart on existing volume -> healthy (manifest reused)"

code="$(http_code "$base/")"
[ "$code" = "200" ] || fail "GET / returned $code (expected 200)"
echo "OK: GET / -> 200"

query='{"version":1,"sport":"nba","subjectPlayerId":"nikola_jokic","wowy":{"withIds":[],"withoutIds":[]},"customMetrics":[]}'
body_file="$(mktemp)"
code="$(curl -s -o "$body_file" -w '%{http_code}' --max-time 60 \
  -X POST -H 'content-type: application/json' --data "$query" "$base/api/query" || true)"
if [ "$code" != "200" ]; then
  cat "$body_file" >&2 || true
  rm -f "$body_file"
  fail "POST /api/query returned $code (expected 200)"
fi
rm -f "$body_file"
echo "OK: POST /api/query -> 200"

echo "==> Docker smoke test passed"
