#!/usr/bin/env bash
# Docker smoke test: build the image, run it, and probe /api/health, / and POST /api/query.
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

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- smoke test FAILED (exit $status); container logs ---" >&2
    docker logs "$CONTAINER" >&2 2>&1 || true
  fi
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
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

echo "==> Starting container $CONTAINER"
docker run -d --name "$CONTAINER" -p "127.0.0.1:${HOST_PORT}:3001" "$IMAGE_TAG" >/dev/null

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
