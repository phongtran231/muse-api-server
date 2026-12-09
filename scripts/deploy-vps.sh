#!/usr/bin/env bash
# Rebuilds and restarts the API container on the VPS. Run from the repo root after
# `git pull` (the GitHub Actions deploy key runs /usr/local/bin/muse-deploy, which
# pulls main and then execs this script).
set -euo pipefail

# Container names differ per host (compose project); override with env vars.
CONTAINER=${CONTAINER:-muse-api-server-api-1}
MONGO=${MONGO:-muse-api-server-mongo-1}
JOB_WAIT_SECONDS=${JOB_WAIT_SECONDS:-0}
HEALTH_WAIT_SECONDS=${HEALTH_WAIT_SECONDS:-180}

echo "Deploying $(git log --oneline -1)"

# Build while the old container keeps serving.
docker compose build api

# No waiting for jobs: on a busy server they never all finish, and the API shuts
# down gracefully on its own (stops claiming, gives running jobs
# SHUTDOWN_GRACE_MS, then re-queues the rest without consuming an attempt).
# JOB_WAIT_SECONDS > 0 restores a bounded wait for *running* jobs only.
running_jobs() {
  docker exec "$MONGO" mongosh muse_api --quiet --eval \
    'print(db.jobs.countDocuments({ status: "running" }))' 2>/dev/null || echo 0
}
waited=0
while [ "$waited" -lt "$JOB_WAIT_SECONDS" ] && [ "$(running_jobs)" -gt 0 ]; do
  echo "Waiting for $(running_jobs) running job(s) (${waited}s of ${JOB_WAIT_SECONDS}s)..."
  sleep 5
  waited=$((waited + 5))
done

# Every API node of this host: "api" plus any "api2", "api3"... a host-specific
# compose override adds (each with its own ACCOUNT_GROUP). They share the image.
# Rolling restart: one node at a time, each must be healthy before the next goes
# down, so a multi-node host keeps serving (nginx skips the node being replaced).
API_SERVICES=$(docker compose config --services | grep -E '^api[0-9]*$' | tr '\n' ' ')

# Blue/green per node: before a node is replaced it is drained (keeps serving HTTP
# and finishes its running jobs, claims no new ones). Only once it is quiet - or
# DRAIN_WAIT_SECONDS has passed - is its container swapped, so a deploy no longer
# interrupts live video jobs. The flag is in memory, so the new container claims
# again as soon as it is up.
# 180s covers most videos (p50 ~85s, p90 ~190s). A drained node's accounts sit idle,
# so a long wait grew the queue during deploys; jobs still running are cut and re-queued.
DRAIN_WAIT_SECONDS=${DRAIN_WAIT_SECONDS:-180}

node_call() { # <service> <method> <path>
  docker compose exec -T "$1" node -e '
    const [method, path] = process.argv.slice(1);
    fetch("http://127.0.0.1:8080/admin/api" + path, { method, headers: { "x-admin-key": process.env.ADMIN_API_KEY, "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined })
      .then((r) => r.json()).then((j) => console.log(JSON.stringify(j)))
      .catch((e) => { console.log(JSON.stringify({ error: e.message })); process.exit(1); });
  ' "$2" "$3" 2>/dev/null
}

drain_running() { # jobs still running on <service>
  node_call "$1" GET "/drain" | sed -n 's/.*"running":\([0-9]*\).*/\1/p'
}

for service in $API_SERVICES; do
  if node_call "$service" POST "/drain?on=1" | grep -q '"draining":true'; then
    waited=0
    while [ "$waited" -lt "$DRAIN_WAIT_SECONDS" ]; do
      left=$(drain_running "$service")
      [ -z "$left" ] && break
      [ "$left" = 0 ] && break
      echo "Draining $service: $left job(s) still running (${waited}s of ${DRAIN_WAIT_SECONDS}s)..."
      sleep 10
      waited=$((waited + 10))
    done
    echo "Replacing $service (running: ${left:-unknown})"
  else
    echo "Replacing $service without draining (node too old to drain)"
  fi
  docker compose up -d --no-deps "$service"
  container=$(docker compose ps -q "$service")
  [ "$service" = api ] && [ -z "$container" ] && container=$CONTAINER
  waited=0
  until [ "$(docker inspect -f '{{.State.Health.Status}}' "$container" 2>/dev/null)" = healthy ]; do
    if [ "$waited" -ge "$HEALTH_WAIT_SECONDS" ]; then
      echo "Service $service is not healthy after ${HEALTH_WAIT_SECONDS}s. Last logs:"
      docker logs --tail 80 "$container" 2>&1 | sed -E 's#://[^@ /]*@#://***@#g'
      exit 1
    fi
    sleep 5
    waited=$((waited + 5))
  done
  # `up -d` leaves the container alone when the image is unchanged (e.g. a CI-only
  # commit), so the drained node kept running and claimed no jobs: on 2026-12-09 inmu,
  # muse3 and m2 sat drained with 120-190 jobs queued. Always lift the drain.
  node_call "$service" POST "/drain?on=0" | grep -q '"draining":false' || echo "Warning: could not lift the drain on $service"
done

echo "Deployed and healthy ($API_SERVICES): $(git log --oneline -1)"
