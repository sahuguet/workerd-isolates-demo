# Isolates demo (workerd)

A minimal, runnable demo of what a **V8 isolate** actually buys you, using
[`workerd`](https://github.com/cloudflare/workerd) — the open-source runtime
that powers Cloudflare Workers.

## The idea

An isolate is a lightweight V8 sandbox: its own heap, its own global scope,
its own set of bindings — but *not* its own OS process, thread, or VM. A
single `workerd` process can host thousands of isolates. This demo runs
**nine isolates in one `workerd` process**: `isolate-a`, `isolate-b`, and
`isolate-c` all serve the exact same `src/worker.js` source, differing only
in the bindings (`NAME`, `SECRET`) injected at startup — the same way a
multi-tenant platform runs many customers' code in one process while keeping
each customer's isolate private. `isolate-ts` runs the same logic compiled
from `src/worker.ts`, so you can diff the two source files to see what
TypeScript's compile-time checking buys you, with identical runtime behavior.
`isolate-bash` runs [`just-bash`](https://github.com/vercel-labs/just-bash) —
a simulated bash shell over a virtual, in-memory filesystem — showing that an
isolate can host any JS program, including a whole other sandbox nested
inside it. `isolate-mcp-server` and `isolate-mcp-client` run a real MCP
server and client (official `@modelcontextprotocol/sdk`) as two separate
isolates talking to each other, and `isolate-agent` closes the loop with a
real LLM (Anthropic, via its OpenAI-compatible endpoint) driving those same
MCP tools end to end — the full answer to "could an agent loop run inside an
isolate." `isolate-loader` loads and runs brand-new isolates at request
time, no `config.capnp` entry needed.

> [!IMPORTANT]
> **No hot-adding isolates via `config.capnp` — with one real exception.**
> `workerd`'s config file is static, loaded once at startup — there's no
> runtime API to register a new *config-defined* service into an
> already-running process. Adding a service there means editing
> `config.capnp` and restarting `workerd`.
>
> Running under `-w`/`--watch` (not what `npm start` uses by default) picks up
> config-file edits automatically, but it's a **full process reload**, not a
> targeted hot-add: verified directly by watching one isolate's `bootId` and
> `requestCount` reset after touching the config file while seven *other*
> unrelated isolates were running. Every isolate in the process loses its
> in-memory state on every reload, not just the one that changed.
>
> **The exception: `isolate-loader`.** `workerd` has an experimental
> `workerLoader` binding that lets an isolate's own JS code compile and run
> brand-new Worker code supplied at request time — verified live: calling it
> twice with the same name reuses the same running isolate (state persists,
> a counter went `1 → 2`); a different name gets a genuinely separate,
> independently-stateful isolate — and neither one was ever in
> `config.capnp`. This is real, in-process hot-add, with zero disruption to
> any other isolate and no restart. It's explicitly experimental (`workerd
> serve --experimental`, see `package.json`), so treat it as real-but-
> unstable rather than something to build production reliance on. See
> `src/loader-worker.ts` and the `isolate-loader notes` section below.
>
> True hot-add of *config-defined* services — deploying one into a live
> fleet with zero disruption to the others, without touching experimental
> APIs — is a **hosted Cloudflare platform feature** (Workers for Platforms /
> dynamic dispatch), not something the open-source `workerd` binary exposes
> on its own outside of `workerLoader`.
>
> For a contrast where every isolate (not just one designated loader) is a
> plain object you create/dispose in code, no restart involved, see
> [`python-jsrun/`](python-jsrun/) — the same isolation properties
> demonstrated from Python via [`jsrun`](https://github.com/imfing/jsrun).

What the demo shows:

1. **State isolation** — each isolate has a private, in-memory `requestCount`
   and `bootId`. They never leak between isolates, even though the isolates
   run identical code side by side.
2. **Binding isolation** — each isolate only ever sees its *own* `SECRET`
   binding, never another isolate's.
3. **Fault isolation** — throwing an uncaught error in one isolate (`/crash`)
   fails only that one request. The isolate itself is not torn down (its
   `bootId` and counter survive), and every other isolate is completely
   unaffected.
4. **Independent concurrency** — hitting all three JS isolates at once with
   CPU-bound work (`/spin`) shows them making progress in parallel, cheaply,
   without spinning up separate processes or containers.
5. **Language is a build-time choice, not a runtime one** — `isolate-ts`
   proves the JS the isolate actually runs can come from anywhere; TypeScript
   just gets you type errors (wrong `Env` shape, wrong handler signature)
   before it ever ships, instead of `undefined` at request time.
6. **Isolates nest sandboxes, they don't just run trusted code** —
   `isolate-bash` runs a full simulated shell + filesystem, giving you two
   independent security boundaries stacked on top of each other: V8's isolate
   boundary (can't see other isolates or the host) and just-bash's own
   simulation boundary (nothing it runs can touch the real filesystem or spawn
   real processes, even in principle).
7. **Isolates can talk to each other without a real network hop** —
   `isolate-mcp-client` calls `isolate-mcp-server` through a workerd *service
   binding*, not a socket. Full MCP protocol (`initialize` → `tools/list` →
   `tools/call`) between two independent isolates, routed internally by
   `workerd` itself.
8. **An isolate can be the whole agent, not just a sandbox for one** —
   `isolate-agent` calls a real LLM with `fetch()`, hands it the tool
   definitions discovered live from `isolate-mcp-server`, and executes
   whichever tools the model decides to call, looping until it has a final
   answer. `isolate-mcp-server`'s `get_weather` tool makes its own real
   outbound `fetch()` too (Open-Meteo, no API key needed) — nothing here is
   mocked.
9. **A running isolate can load and cache brand-new isolates on demand** —
   `isolate-loader` compiles JS supplied as a string at request time via a
   `WorkerLoader` binding, with an in-memory cache keyed by name: the same
   name reuses the running isolate (state and all), a new name boots a
   genuinely independent one. The one real exception to "no hot-adding
   isolates" above.

## Layout

```
config.capnp            workerd config: 9 services, 9 ports
src/worker.js            JS source, loaded into isolate-a/b/c
src/worker.ts             TypeScript twin of worker.js, loaded into isolate-ts (via dist/worker.js)
src/bash-worker.ts        just-bash wrapper, loaded into isolate-bash (via dist/bash-worker.js)
src/mcp-server-worker.ts  MCP server (add, get_weather), loaded into isolate-mcp-server
src/mcp-client-worker.ts  MCP client, loaded into isolate-mcp-client (via dist/mcp-client-worker.js)
src/agent-worker.ts       LLM tool-calling loop, loaded into isolate-agent (via dist/agent-worker.js)
src/loader-worker.ts      Dynamic Worker loading, loaded into isolate-loader (via dist/loader-worker.js)
tsconfig.json             strict TS config for worker.ts + loader-worker.ts, typed against @cloudflare/workers-types
tsconfig.bash.json        type-check-only config for bash-worker.ts (esbuild does the actual bundling)
tsconfig.mcp.json         type-check-only config for mcp-*-worker.ts + agent-worker.ts (esbuild bundles all three)
dist/                     build output -- generated, not committed
demo.sh                   starts workerd, exercises all nine isolates, tears down
```

## Run it

```sh
npm install       # fetches the workerd binary + TypeScript + just-bash + MCP SDK + esbuild via npm
npm run demo       # builds, starts workerd, runs the walkthrough, shuts down
```

Or drive it manually:

```sh
npm start          # builds, then `workerd serve --experimental` -- serves until Ctrl-C
curl localhost:8787/        # isolate-a    (src/worker.js)
curl localhost:8788/        # isolate-b    (src/worker.js)
curl localhost:8789/        # isolate-c    (src/worker.js)
curl localhost:8790/        # isolate-ts   (compiled from src/worker.ts)
curl localhost:8787/crash   # fails this one request only
curl localhost:8787/spin    # cheap CPU-bound work, ~few ms

curl localhost:8791/        # isolate-bash (routes + current cwd)
curl -X POST localhost:8791/exec -H 'content-type: application/json' \
  -d '{"cmd":"mkdir -p project && echo hi > project/f.txt && ls project"}'
curl "localhost:8791/file?path=/home/user/project/f.txt"          # GET  = read a file
curl -X PUT "localhost:8791/file?path=/home/user/project/f.txt" -d 'new content'  # PUT = write a file

curl localhost:8793/        # isolate-mcp-client (routes + a live tools/list against isolate-mcp-server)
curl -X POST localhost:8793/call -H 'content-type: application/json' \
  -d '{"name":"add","arguments":{"a":12,"b":30}}'   # calls the "add" tool through the service binding
curl -X POST localhost:8792/mcp -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
  # isolate-mcp-server is also directly reachable -- raw MCP-over-HTTP, no client library needed

curl -X POST localhost:8793/call -H 'content-type: application/json' \
  -d '{"name":"get_weather","arguments":{"location":"France"}}'   # real live weather, no API key needed

# isolate-agent needs a real LLM key -- see "isolate-agent notes" below
curl -X POST localhost:8794/run -H 'content-type: application/json' \
  -d '{"prompt":"What is the weather in France right now? Use the get_weather tool."}'

curl "localhost:8795/load?name=dynamic-a&greeting=hi"   # loads brand-new code, no config.capnp entry
curl "localhost:8795/load?name=dynamic-a&greeting=hi"   # same name -> same isolate, callCount goes to 2
curl "localhost:8795/load?name=dynamic-b&greeting=yo"   # different name -> a separate, independent isolate
```

`npm run build` compiles `src/worker.ts` and `src/loader-worker.ts` →
`dist/worker.js` / `dist/loader-worker.js` (`tsc` — neither has npm
dependencies to inline) and bundles `src/bash-worker.ts` + `just-bash` →
`dist/bash-worker.js`, and
`src/mcp-server-worker.ts`/`src/mcp-client-worker.ts`/`src/agent-worker.ts` +
`@modelcontextprotocol/sdk` → `dist/{mcp-server,mcp-client,agent}-worker.js`
(those via `esbuild`, since each has npm dependencies that need to be
inlined into one self-contained module for workerd to load).

Each JSON response from isolate-a/b/c/ts includes `isolate`, `secret`,
`bootId`, `requestCount`, and `isolateUptimeMs` — compare them across ports
and across requests to see the isolation boundaries directly.

### isolate-bash notes

Uses `just-bash/browser` (the package's browser-targeted entry point) so it
runs without any real Node.js APIs. The one exception is `node:zlib`, which
`just-bash` imports for gzip support and which workerd's `nodejs_compat`
compatibility flag polyfills.

The `Bash` instance (and its virtual filesystem) lives at module scope, so it
persists across requests for as long as the isolate stays warm — same
"cache, not source of truth" caveat as any other module-level state in this
project. There's no per-request locking, so two concurrent `/exec` calls that
both mutate shared state (e.g. both `cd`) can race.

For how much data you can push through it, and where the real ceilings are,
see [`docs/large-files-in-bash.md`](docs/large-files-in-bash.md).

### isolate-bash: known limitations

All of these were empirically verified against the running isolate, not
assumed from docs — see the conversation history for the actual `curl`
commands and outputs.

- **`tar` is unavailable, permanently.** It's one of a handful of commands
  ([`BROWSER_EXCLUDED_COMMANDS`](https://github.com/vercel-labs/just-bash/blob/main/packages/just-bash/src/commands/browser-excluded.ts))
  that `just-bash` itself disables in browser/edge builds, because it needs
  native N-API compression addons (`@mongodb-js/zstd` is an actual compiled
  binary — you'll see npm warn about its install script during
  `npm install`) that categorically can't run in a V8 isolate, a browser, or
  any other Wasm-only environment. Same story for `sqlite3` (needs `sql.js`
  WASM + Node worker threads) and `yq`/`xan` (Node-specific parsing deps). No
  workaround possible short of `just-bash` shipping pure-JS alternatives.
- **`python3`/`python` and `js-exec` are off by default and left off here.**
  `python3` is also browser-excluded for the same worker-thread reason as
  `sqlite3`. `js-exec` (sandboxed JS via QuickJS) would work, but it's opt-in
  in `just-bash` specifically because it expands the security surface — left
  disabled deliberately, not because it's broken.
- **`curl`/`wget` are off by default here too, and need a manual workaround
  to use.** Network commands aren't even registered unless you pass `network`
  or `fetch` to `Bash()` — with neither, `curl` is `command not found` (exit
  127), which is what this demo currently does. If you *do* enable it (e.g.
  `network: { allowedUrlPrefixes: ["https://example.com"] } }`), it still
  fails with `Network access denied: DNS resolution failed for private IP
  check` — `just-bash`'s SSRF-protection layer wants to do a real DNS lookup
  to pin the connection against DNS-rebinding attacks, and its own source
  ([`dns-pin.ts`](https://github.com/vercel-labs/just-bash/blob/main/packages/just-bash/src/network/dns-pin.ts))
  notes that "edge runtimes that cannot construct this owner fail closed when
  private-range denial is enabled." Passing `denyPrivateRanges: false`
  explicitly fixes it — verified a real `curl https://example.com` returning
  actual HTML over real network egress from inside the isolate. Not wired
  into `bash-worker.ts`, since turning on real outbound network access from a
  sandbox is a deliberate security decision, not a default to flip silently.
- **`gzip`/`gunzip` needed a fix, which is applied.** `just-bash`'s default
  execution-limit profile allows up to 256 MiB of command output
  ([`limits.ts`](https://github.com/vercel-labs/just-bash/blob/main/packages/just-bash/src/limits.ts)),
  but workerd's `nodejs_compat` `node:zlib` polyfill caps `maxOutputLength` at
  128 MiB, and `just-bash` sizes its output buffer off its own limit
  regardless of actual output size — so every gzip/gunzip call failed that
  cap check outright, even compressing 12 bytes. `getBash()` in
  `bash-worker.ts` passes `executionLimits: { maxOutputSize: 32 * 1024 * 1024
  }` to stay under workerd's ceiling; verified `gzip -k` / `gunzip -c`
  round-trip correctly now.
- **Bundle size.** `dist/bash-worker.js` is ~1.7 MB (esbuild bundle of
  `just-bash` + the wrapper), versus a few hundred bytes to a few KB for
  isolate-a/b/c/ts. Larger bundle, more to parse on isolate startup — the
  tradeoff for hosting an entire simulated shell in one isolate.

### isolate-mcp-server / isolate-mcp-client notes

A real MCP server and client (official `@modelcontextprotocol/sdk`), each its
own isolate, talking to each other through a workerd *service binding*
(`isolate-mcp-client`'s `MCP_SERVER` binding) rather than a real network
socket — the idiomatic way to call one isolate from another in this runtime.
`isolate-mcp-server` is also exposed on its own port, so you can speak raw
MCP-over-HTTP to it directly.

`isolate-mcp-server` registers two tools: `add` (pure computation) and
`get_weather` (real live data — geocodes a place name and fetches current
conditions from [Open-Meteo](https://open-meteo.com), no API key required).
`get_weather` calls `fetch()` directly from the isolate's own code — this is
*not* going through `isolate-bash`'s sandboxed `curl` (which is off by
default, see below); a plain `workerd` isolate has native outbound network
access with no flag to flip.

This grew out of a broader question — could an agentic loop (LLM call, tool
dispatch, MCP for tools) run inside an isolate at all? Full writeup, including
what didn't work on the first attempt and why (workerd's own SSRF guard, a
stateless-transport bug, and one hypothesis that turned out to be wrong when
actually tested), is in
[`docs/mcp-in-an-isolate.md`](docs/mcp-in-an-isolate.md).

### isolate-agent notes

Closes the loop: an LLM (Anthropic, via its
[OpenAI-compatible `chat/completions` endpoint](https://platform.claude.com/docs/en/api/openai-sdk)
— requested explicitly so this stays a plain `fetch()` call with no SDK to
bundle) is handed the tool definitions from `isolate-mcp-server`'s live
`tools/list`, decides which to call, and `isolate-agent` executes them
through the same service-binding pattern `isolate-mcp-client` uses — up to 8
turns before it gives up.

**Needs a real API key to do anything beyond `GET /`.** The key is sourced
from a real process environment variable via workerd's `fromEnvironment`
binding (`config.capnp`'s `LLM_API_KEY` binding) — it is never written into
`config.capnp` itself, so nothing secret is at risk of landing in this
repo's git history. Run with:

```sh
LLM_API_KEY=sk-ant-... npm start
# or, to run the whole demo including this section:
LLM_API_KEY=sk-ant-... npm run demo
```

`LLM_BASE_URL` (default `https://api.anthropic.com/v1/`) and `LLM_MODEL`
(default `claude-opus-5`) are optional overrides via the same mechanism, if
you want to point this at a different OpenAI-compatible endpoint or model.

With no key set, `GET /` still works and reports `llmConfigured: false`;
`POST /run` returns a clear 500 rather than a confusing failure partway
through the loop.

### isolate-loader notes

`isolate-loader` holds a `workerLoader` binding (`config.capnp`'s `LOADER`
binding) — the mechanism behind the "one real exception" in the "No
hot-adding isolates" callout above. `GET /load?name=<id>&greeting=<text>`
calls `env.LOADER.get(name, getCode)`: `getCode` returns a plain object
(`compatibilityDate`, `mainModule`, `modules` — JS source as a string) that
gets compiled and run as a brand-new isolate, entirely at request time.

**It's a cache, not a one-shot loader.** `env.LOADER.get()` is keyed by
`name`: the first call for a given name invokes `getCode()` and boots a
fresh isolate; every later call with the *same* name reuses that
already-running isolate without recompiling — verified by `callCount`
incrementing (`1 → 2 → ...`) across repeated calls with the same `name` in
`demo.sh`. A different `name` gets a genuinely independent isolate with its
own state, starting its own `callCount` back at `1`. The schema also
documents automatic eviction of unused loaded workers, though this demo
doesn't push load far enough to observe that directly — that, and several
other unexplored `WorkerLoader` options (per-load resource limits, tail
workers, its own outbound-fetch restriction), are tracked in
[`docs/things-to-explore.md`](docs/things-to-explore.md).

**Requires `--experimental`.** Both `npm start` and `npm run demo` pass
`--experimental` to `workerd serve` because of this isolate — confirmed via
the actual failure mode: without the flag, `workerd` refuses to start the
binding at all ("Worker loader bindings are an experimental feature which
may change or go away in the future"). Treat this whole isolate as a
preview of a real capability, not something to build production reliance on
yet — the schema itself warns the API may change or disappear.

**The dynamically-loaded code has the same module-scope gotchas as every
other isolate here.** The generated worker in `loader-worker.ts` originally
computed its `bootedAt` timestamp with `new Date()` at module scope, which
silently returned the epoch (`1970-01-01T00:00:00.000Z`) — the same
Spectre-mitigation frozen-clock behavior documented in `src/worker.ts`,
just rediscovered inside a string of dynamically-generated code instead of
a static file. Fixed the same way: lazy-init on first request.

## Requirements

- Node.js (to run `npm install` / fetch the `workerd` binary)
- `curl`, `bash`, `lsof` (used by `demo.sh`)
- `jq` optional, for pretty-printed output in `demo.sh`
