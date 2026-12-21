#!/usr/bin/env bash
# Docker smoke test: build the image, run it with the HARDENED production settings (read-only root,
# tmpfs /tmp, all capabilities dropped, no-new-privileges, memory/pids limits, named data volume),
# prove SIGTERM during the first-boot seed leaves a recoverable (empty) data dir, prove SIGKILL during the seed followed
# by `docker start` of the SAME container (same hostname, node is pid 1) recovers instead of waiting behind its own
# predecessor's seed lock, then probe /api/health, / and POST /api/query.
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
SEED_SIGKILL_RESTART_TEST="${SEED_SIGKILL_RESTART_TEST:-1}"
# Mirrors docker-compose.yml so the smoke test exercises what production runs. `init: true` is deliberately NOT
# mirrored: the SIGKILL-restart test below must run node as pid 1 (plain `docker run`), the case that used to deadlock.
HARDENING=(
  --read-only
  --tmpfs /tmp:rw,nosuid,size=512m
  --cap-drop ALL
  --security-opt no-new-privileges
  --memory 3g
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

if [ "$SEED_SIGKILL_RESTART_TEST" = "1" ]; then
  echo "==> SIGKILL-during-seed, then 'docker start' of the same container (same hostname, node is pid 1)"
  docker run -d --name "$CONTAINER" "${HARDENING[@]}" -p "127.0.0.1:0:3001" "$IMAGE_TAG" >/dev/null
  seed_deadline=$((SECONDS + 60))
  until docker exec "$CONTAINER" ls -A /app/data 2>/dev/null | grep -q '^\.seed-'; do
    [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)" = "true" ] \
      || fail "container exited before the seed temp dir appeared"
    [ "$SECONDS" -lt "$seed_deadline" ] || fail "seed temp dir never appeared"
    sleep 0.2
  done
  docker kill --signal KILL "$CONTAINER" >/dev/null
  timeout 60 docker wait "$CONTAINER" >/dev/null || fail "container did not stop after SIGKILL"
  leftover="$(data_listing)"
  echo "$leftover" | grep -q '^\.seed\.lock$' || fail "expected the killed seeder's .seed.lock to remain in the volume, found: $leftover"
  docker start "$CONTAINER" >/dev/null
  restart_deadline=$((SECONDS + WAIT_TIMEOUT))
  until port_mapping="$(docker port "$CONTAINER" 3001/tcp 2>/dev/null | head -n1)" && [ -n "$port_mapping" ] \
    && [ "$(http_code "http://127.0.0.1:${port_mapping##*:}/api/health")" = "200" ]; do
    [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)" = "true" ] \
      || fail "restarted container exited instead of recovering from its predecessor's seed lock"
    [ "$SECONDS" -lt "$restart_deadline" ] || fail "restarted container never became healthy (blocked by its own seed lock?)"
    sleep 1
  done
  echo "OK: SIGKILL mid-seed + docker start -> recovered the stale lock and became healthy"
  docker rm -f "$CONTAINER" >/dev/null
  docker volume rm -f "$VOLUME" >/dev/null
  docker volume create "$VOLUME" >/dev/null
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
echo "$health_json" | grep -q '"status":"ok"' || fail "health does not report status ok (DuckDB liveness): $health_json"
# The default body must stay minimal: stats/manifest/cache live behind HEALTH_DETAIL=1 + ?detail=1 only.
for leaked in uptimeSec manifest '"cache"' '"queries"'; do
  echo "$health_json" | grep -q "$leaked" && fail "default /api/health leaks '$leaked': $health_json"
done
echo "OK: /api/health reports status ok + dataset.source=synthetic and nothing more"

# The OpenAPI contract (ADR-0027) is served and lists the export route.
openapi_json="$(curl -s --max-time 10 "$base/api/openapi.json")"
echo "$openapi_json" | grep -q '"openapi":"3.1.0"' || fail "GET /api/openapi.json is not an OpenAPI 3.1 document"
echo "$openapi_json" | grep -q '"/api/export"' || fail "OpenAPI document does not list /api/export"
echo "OK: GET /api/openapi.json -> OpenAPI 3.1 document listing /api/export"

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
