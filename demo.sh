#!/usr/bin/env bash
# Demo: V8 isolates in workerd.
#
# Starts one `workerd` process hosting FIVE isolates -- isolate-a/b/c run
# src/worker.js, isolate-ts runs the compiled output of src/worker.ts,
# isolate-bash runs just-bash (a simulated shell + virtual filesystem) -- then
# makes requests that show:
#   1. each isolate keeps its own private in-memory state
#   2. each isolate only sees its own bindings/secrets
#   3. an uncaught error in one isolate doesn't touch the others
#   4. isolates handle concurrent CPU-bound work independently
#   5. the TypeScript isolate behaves identically to the JS ones
#   6. a whole simulated shell + filesystem can run inside a single isolate
set -euo pipefail
cd "$(dirname "$0")"

WORKERD=./node_modules/.bin/workerd
PORTS=(8787 8788 8789 8790 8791)

cleanup() {
  if [[ -n "${WORKERD_PID:-}" ]]; then
    kill "$WORKERD_PID" 2>/dev/null || true
    wait "$WORKERD_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

for p in "${PORTS[@]}"; do
  if lsof -ti:"$p" >/dev/null 2>&1; then
    echo "Port $p is already in use -- killing stray process." >&2
    lsof -ti:"$p" | xargs kill -9
  fi
done

echo "== starting workerd (5 isolates: isolate-a/b/c (JS) + isolate-ts (TS) + isolate-bash (just-bash) on ${PORTS[*]}) =="
"$WORKERD" serve -I node_modules config.capnp &
WORKERD_PID=$!

for p in "${PORTS[@]}"; do
  for _ in $(seq 1 30); do
    curl -s -o /dev/null "http://localhost:$p/" && break
    sleep 0.1
  done
done

jq_or_cat() { command -v jq >/dev/null 2>&1 && jq . || cat; }

echo
echo "## 1. Each isolate has its own private counter + secret binding"
echo "-- isolate-a, 3 requests --"
curl -s localhost:8787/ >/dev/null
curl -s localhost:8787/ >/dev/null
curl -s localhost:8787/ | jq_or_cat
echo "-- isolate-b, 1 request (its own counter, its own secret) --"
curl -s localhost:8788/ | jq_or_cat
echo "-- isolate-c, 1 request --"
curl -s localhost:8789/ | jq_or_cat

echo
echo "## 2. An uncaught exception only fails one request in one isolate"
echo "-- crashing isolate-a --"
curl -s -o /dev/null -w "isolate-a /crash -> HTTP %{http_code}\n" localhost:8787/crash
echo "-- isolate-a right after: still alive, same bootId, counter kept counting --"
curl -s localhost:8787/ | jq_or_cat
echo "-- isolate-b: totally unaffected --"
curl -s localhost:8788/ | jq_or_cat

echo
echo "## 3. Concurrent CPU-bound work on independent isolates"
echo "-- firing /spin at all three isolates at once --"
tmpdir=$(mktemp -d)
start=$(date +%s%N)
curl -s localhost:8787/spin -o "$tmpdir/a.json" & p1=$!
curl -s localhost:8788/spin -o "$tmpdir/b.json" & p2=$!
curl -s localhost:8789/spin -o "$tmpdir/c.json" & p3=$!
wait $p1 $p2 $p3
end=$(date +%s%N)
for f in a b c; do jq_or_cat < "$tmpdir/$f.json"; done
rm -rf "$tmpdir"
echo "wall time for 3 concurrent spins: $(( (end - start) / 1000000 )) ms"

echo
echo "## 5. TypeScript isolate (compiled from src/worker.ts) behaves identically"
curl -s localhost:8790/ | jq_or_cat
curl -s localhost:8790/spin | jq_or_cat

echo
echo "## 6. isolate-bash: a simulated shell + filesystem running inside one isolate"
echo "-- POST /exec: mkdir, write a file, list it --"
curl -s -X POST localhost:8791/exec -H 'content-type: application/json' \
  -d '{"cmd":"mkdir -p project/src && echo \"console.log(1)\" > project/src/index.js && ls -la project/src"}' | jq_or_cat
echo "-- PUT /file: write a file via the direct API instead of a shell command --"
curl -s -X PUT "localhost:8791/file?path=/home/user/project/notes.txt" -d 'hello via PUT' | jq_or_cat
echo "-- POST /exec: cat the file written via PUT -- same virtual filesystem, either API --"
curl -s -X POST localhost:8791/exec -H 'content-type: application/json' \
  -d '{"cmd":"cat project/notes.txt"}' | jq_or_cat
echo "-- POST /exec: gzip round-trip (needs the executionLimits fix in bash-worker.ts) --"
curl -s -X POST localhost:8791/exec -H 'content-type: application/json' \
  -d '{"cmd":"gzip -k project/notes.txt && gunzip -c project/notes.txt.gz"}' | jq_or_cat

echo
echo "== done =="
