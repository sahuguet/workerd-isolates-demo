#!/usr/bin/env bash
# Demo: V8 isolates in workerd.
#
# Starts one `workerd` process hosting TEN isolates -- isolate-a/b/c run
# src/worker.js, isolate-ts runs the compiled output of src/worker.ts,
# isolate-bash runs just-bash (a simulated shell + virtual filesystem),
# isolate-mcp-server/isolate-mcp-client run a real MCP server and client
# talking to each other, isolate-agent runs an LLM-driven tool-calling loop,
# isolate-loader dynamically loads brand-new Worker code at request time,
# isolate-egress-proxy fronts all outbound calls from isolate-agent AND
# isolate-bash (no public socket of its own -- see section 10) -- then makes
# requests that show:
#   1. each isolate keeps its own private in-memory state
#   2. each isolate only sees its own bindings/secrets
#   3. an uncaught error in one isolate doesn't touch the others
#   4. isolates handle concurrent CPU-bound work independently
#   5. the TypeScript isolate behaves identically to the JS ones
#   6. a whole simulated shell + filesystem can run inside a single isolate
#   7. a full agentic-style tool-calling loop (MCP) can run between isolates,
#      including a tool (get_weather) that makes a real outbound fetch()
#   8. an LLM can drive that same MCP tool-calling loop end to end -- now
#      with isolate-agent holding NO credentials of its own (see 10)
#   9. a running isolate can load and cache brand-new isolates on demand --
#      the one exception to "no hot-adding isolates" (needs --experimental)
#  10. one shared egress proxy, reached two different ways under two
#      different trust levels, is the ONLY thing that can inject a
#      credential -- and isolate-bash's curl is structurally unable to
#      reach the entrypoint that does that, even targeting the same host
#  11. that proxy holds only a long-lived refresh token, never the short-lived
#      access token it exchanges it for -- cached in memory, deduped across
#      concurrent requests, and re-exchanged automatically once it expires
set -euo pipefail
cd "$(dirname "$0")"

WORKERD=./node_modules/.bin/workerd
PORTS=(8787 8788 8789 8790 8791 8792 8793 8794 8795)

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

echo "== starting workerd (10 isolates: isolate-a/b/c (JS) + isolate-ts (TS) + isolate-bash (just-bash) + isolate-mcp-server/client (MCP) + isolate-agent (LLM loop) + isolate-loader (dynamic loading) + isolate-egress-proxy (shared credential-injecting proxy, no public port) on ${PORTS[*]}) =="
"$WORKERD" serve --experimental -I node_modules config.capnp &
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
echo "## 7. isolate-mcp-client calling isolate-mcp-server -- MCP between isolates"
echo "-- GET /: tools/list against isolate-mcp-server, reached via a workerd service binding --"
curl -s localhost:8793/ | jq_or_cat
echo "-- POST /call: tools/call add(12, 30), same service-binding path --"
curl -s -X POST localhost:8793/call -H 'content-type: application/json' \
  -d '{"name":"add","arguments":{"a":12,"b":30}}' | jq_or_cat
echo "-- isolate-mcp-server is also directly reachable on its own port -- raw MCP-over-HTTP --"
curl -s -X POST localhost:8792/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
echo "-- POST /call: get_weather makes a REAL outbound fetch() from isolate-mcp-server (no sandbox, no flag to flip) --"
curl -s -X POST localhost:8793/call -H 'content-type: application/json' \
  -d '{"name":"get_weather","arguments":{"location":"Paris"}}' | jq_or_cat

echo
echo "## 8. isolate-agent: an LLM drives the MCP tool-calling loop end to end"
if [[ -n "${LLM_API_KEY:-}" ]]; then
  echo "-- POST /run: \"What's the weather in France? Use the tool.\" --"
  curl -s -X POST localhost:8794/run -H 'content-type: application/json' \
    -d '{"prompt":"What is the weather in France right now? Use the get_weather tool."}' | jq_or_cat
else
  echo "LLM_API_KEY not set -- skipping. To run this section:"
  echo "  LLM_API_KEY=sk-ant-... bash demo.sh"
  curl -s localhost:8794/ | jq_or_cat
fi

echo
echo "## 9. isolate-loader: hot-loading brand-new isolates at request time"
echo "-- load 'dynamic-a' twice: SAME isolate reused, callCount increments (it's cached) --"
curl -s "localhost:8795/load?name=dynamic-a&greeting=hi" | jq_or_cat
curl -s "localhost:8795/load?name=dynamic-a&greeting=hi" | jq_or_cat
echo "-- load 'dynamic-b': a DIFFERENT isolate, independent state, callCount starts at 1 --"
curl -s "localhost:8795/load?name=dynamic-b&greeting=yo" | jq_or_cat
echo "-- neither of these isolates has ANY entry in config.capnp --"

echo
echo "## 10. isolate-egress-proxy: one isolate, two entrypoints, two trust levels"
echo "-- isolate-agent's LLM/MCP calls in section 8 above already went through this proxy's"
echo "   'trusted' entrypoint (env.EGRESS) -- isolate-agent itself holds no credentials at all now."
echo "-- isolate-bash's curl, via globalOutbound, hits the DEFAULT entrypoint instead --"
echo "-- allow-listed host (example.com): succeeds --"
curl -s -X POST localhost:8791/exec -H 'content-type: application/json' \
  -d '{"cmd":"curl -s -o /dev/null -w \"HTTP %{http_code}\\n\" https://example.com"}' | jq_or_cat
echo "-- THE credentialed host (api.anthropic.com), from inside isolate-bash: denied --"
echo "   (isolate-bash physically cannot reach the 'trusted' entrypoint's code --"
echo "    this isn't a routing rule that could be gotten wrong, there's no path there at all)"
curl -s -X POST localhost:8791/exec -H 'content-type: application/json' \
  -d '{"cmd":"curl -s -o /dev/null -w \"exit via curl: HTTP %{http_code} (or a connection failure)\\n\" https://api.anthropic.com/v1/chat/completions"}' | jq_or_cat

echo
echo "## 11. Refresh-token -> access-token exchange, cached and deduped in isolate-egress-proxy"
echo "-- isolate-mcp-server mints short-lived (5s TTL, demo-only) access tokens against a long-lived"
echo "   refresh token, via POST /token -- isolate-egress-proxy exchanges + caches them, never"
echo "   isolate-agent. See docs/agent-credential-proxy-design.md's 'refresh-token exchange' section."
curl -s localhost:8792/token/stats | jq_or_cat
echo "-- fire 2 /run calls CONCURRENTLY while the cache is cold -- tests in-flight-refresh dedup --"
curl -s -X POST localhost:8794/run -H 'content-type: application/json' -d '{"prompt":"hi"}' -o /dev/null & rp1=$!
curl -s -X POST localhost:8794/run -H 'content-type: application/json' -d '{"prompt":"hi"}' -o /dev/null & rp2=$!
wait $rp1 $rp2
echo "-- exactly one new token should have been minted for both, not two --"
curl -s localhost:8792/token/stats | jq_or_cat
echo "-- 2 more rapid sequential calls -- should reuse the cached token, mint count unchanged --"
curl -s -X POST localhost:8794/run -H 'content-type: application/json' -d '{"prompt":"hi"}' -o /dev/null
curl -s -X POST localhost:8794/run -H 'content-type: application/json' -d '{"prompt":"hi"}' -o /dev/null
curl -s localhost:8792/token/stats | jq_or_cat
echo "-- sleeping 6s past the 5s TTL, then calling again -- the stale token forces a fresh mint --"
sleep 6
curl -s -X POST localhost:8794/run -H 'content-type: application/json' -d '{"prompt":"hi"}' -o /dev/null
curl -s localhost:8792/token/stats | jq_or_cat

echo
echo "== done =="
