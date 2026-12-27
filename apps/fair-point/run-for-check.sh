#!/usr/bin/env bash
# Start the service's image on port 8080 as a fresh host would, and wait until it answers.
# Usage: FAIR_POINT_TOKEN=... ./run-for-check.sh <image> [docker run options]
set -euo pipefail
image="$1"
shift
docker rm -f fair-point >/dev/null 2>&1 || true
# Without this, the data files would still be in the runner's memory from the build, and a
# container would be charged for almost none of them. It needs sudo and empties the whole machine's
# file cache, so it happens on a CI runner only.
if [[ "${CI:-}" == "true" ]]; then
  sync
  echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null
fi
docker run -d --name fair-point -p 127.0.0.1:8080:8080 -e FAIR_POINT_TOKEN "$@" "$image" >/dev/null
started=$(date +%s%N)
for _ in $(seq 1 600); do
  if curl -fs http://127.0.0.1:8080/healthz >/dev/null 2>&1; then
    echo "ready after $(( ($(date +%s%N) - started) / 1000000 )) ms"
    exit 0
  fi
  sleep 0.1
done
echo "the service did not become ready" >&2
docker logs fair-point >&2
exit 1
