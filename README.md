# Isolates demo (workerd)

A minimal, runnable demo of what a **V8 isolate** actually buys you, using
[`workerd`](https://github.com/cloudflare/workerd) — the open-source runtime
that powers Cloudflare Workers.

## The idea

An isolate is a lightweight V8 sandbox: its own heap, its own global scope,
its own set of bindings — but *not* its own OS process, thread, or VM. A
single `workerd` process can host thousands of isolates. This demo runs
**ten isolates in one `workerd` process**: `isolate-a`, `isolate-b`, and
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
time, no `config.capnp` entry needed. `isolate-egress-proxy` is a single
shared proxy, reached two different ways under two different trust levels,
that's the *only* thing in the process able to inject a real credential —
`isolate-agent` holds none of its own, and `isolate-bash`'s `curl` is
structurally unable to reach the code path that would inject one.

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
10. **One isolate can serve two callers under two different trust levels,
    and workerd enforces the separation, not application code** —
    `isolate-egress-proxy` exports two entrypoints from the same source file:
    a `"trusted"` one (reached only by `isolate-agent`'s `EGRESS` service
    binding) that injects real credentials for exactly two known
    destinations, and a default one (reached only by `isolate-bash`'s
    `globalOutbound`) that never injects anything and only allows a plain
    hostname list. `isolate-bash`'s `curl` cannot reach the credentialed code
    path even when targeting the exact same host `isolate-agent` legitimately
    calls — verified live in `demo.sh` section 10.

## Layout

```
config.capnp              workerd config: 10 services, 9 public ports (isolate-egress-proxy has none)
src/worker.js              JS source, loaded into isolate-a/b/c
src/worker.ts               TypeScript twin of worker.js, loaded into isolate-ts (via dist/worker.js)
src/bash-worker.ts          just-bash wrapper, loaded into isolate-bash (via dist/bash-worker.js)
src/mcp-server-worker.ts    MCP server (add, get_weather), loaded into isolate-mcp-server
src/mcp-client-worker.ts    MCP client, loaded into isolate-mcp-client (via dist/mcp-client-worker.js)
src/agent-worker.ts         LLM tool-calling loop, loaded into isolate-agent (via dist/agent-worker.js)
src/loader-worker.ts        Dynamic Worker loading, loaded into isolate-loader (via dist/loader-worker.js)
src/egress-proxy-worker.ts  Shared credential-injecting proxy, loaded into isolate-egress-proxy
tsconfig.json               strict TS config for worker.ts + loader-worker.ts + egress-proxy-worker.ts, typed against @cloudflare/workers-types
tsconfig.bash.json          type-check-only config for bash-worker.ts (esbuild does the actual bundling)
tsconfig.mcp.json           type-check-only config for mcp-*-worker.ts + agent-worker.ts (esbuild bundles all three)
dist/                       build output -- generated, not committed
demo.sh                     starts workerd, exercises all ten isolates, tears down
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

curl localhost:8792/token/stats   # mock OAuth token issuer stats -- watch isolate-egress-proxy's
                                    # refresh-token cache/dedup behavior from the outside

curl -X POST localhost:8793/call -H 'content-type: application/json' \
  -d '{"name":"get_weather","arguments":{"location":"France"}}'   # real live weather, no API key needed

# isolate-agent needs a real LLM key -- see "isolate-agent notes" below
curl -X POST localhost:8794/run -H 'content-type: application/json' \
  -d '{"prompt":"What is the weather in France right now? Use the get_weather tool."}'

curl "localhost:8795/load?name=dynamic-a&greeting=hi"   # loads brand-new code, no config.capnp entry
curl "localhost:8795/load?name=dynamic-a&greeting=hi"   # same name -> same isolate, callCount goes to 2
curl "localhost:8795/load?name=dynamic-b&greeting=yo"   # different name -> a separate, independent isolate

# isolate-egress-proxy has no public port of its own -- exercise it through isolate-bash's curl:
curl -X POST localhost:8791/exec -H 'content-type: application/json' \
  -d '{"cmd":"curl -s -o /dev/null -w \"%{http_code}\" https://example.com"}'   # allow-listed -> 200
curl -X POST localhost:8791/exec -H 'content-type: application/json' \
  -d '{"cmd":"curl -s https://api.anthropic.com/v1/chat/completions"}'   # denied -- see isolate-egress-proxy notes
```

`npm run build` compiles `src/worker.ts`, `src/loader-worker.ts`, and
`src/egress-proxy-worker.ts` → `dist/{worker,loader-worker,egress-proxy-worker}.js`
(`tsc` — none of the three has npm dependencies to inline) and bundles
`src/bash-worker.ts` + `just-bash` → `dist/bash-worker.js`, and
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
- **`curl`/`wget` are on, routed through `isolate-egress-proxy`.** Network
  commands aren't registered at all unless you pass `network` or `fetch` to
  `Bash()` — `bash-worker.ts` now passes `network: { allowedUrlPrefixes:
  ["https://example.com"], denyPrivateRanges: false }`. `denyPrivateRanges:
  false` is required, not optional: without it, every request fails with
  `Network access denied: DNS resolution failed for private IP check` —
  `just-bash`'s SSRF-protection layer wants to do a real DNS lookup to pin
  the connection against DNS-rebinding attacks, and its own source
  ([`dns-pin.ts`](https://github.com/vercel-labs/just-bash/blob/main/packages/just-bash/src/network/dns-pin.ts))
  notes that "edge runtimes that cannot construct this owner fail closed when
  private-range denial is enabled." The actual outbound call then goes
  through the isolate's own global `fetch()`, which `config.capnp` points at
  `isolate-egress-proxy`'s default entrypoint — a second, independent
  hostname allow-list that never injects a credential regardless of what's
  requested. Both gates currently allow only `example.com`; see
  [`docs/agent-credential-proxy-design.md`](docs/agent-credential-proxy-design.md)
  for why this isolate can never reach the credentialed destinations
  `isolate-agent` legitimately calls, even though both ultimately go through
  the same proxy isolate.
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
*not* going through `isolate-bash`'s sandboxed `curl`, nor through
`isolate-egress-proxy`; a plain `workerd` isolate has native outbound network
access with no flag to flip, and `isolate-mcp-server` isn't one of the
isolates this project restricts egress on.

This grew out of a broader question — could an agentic loop (LLM call, tool
dispatch, MCP for tools) run inside an isolate at all? Full writeup, including
what didn't work on the first attempt and why (workerd's own SSRF guard, a
stateless-transport bug, and one hypothesis that turned out to be wrong when
actually tested), is in
[`docs/mcp-in-an-isolate.md`](docs/mcp-in-an-isolate.md).

`isolate-mcp-server` also doubles as a minimal mock OAuth2-style token
issuer: `POST /token` (a `refresh_token` grant) mints a short-lived access
token against a shared `MCP_REFRESH_TOKEN`, and `GET /token/stats` reports
how many have been minted and are currently live. This is the backend half
of `isolate-egress-proxy`'s refresh-token exchange — see that section below
and [`docs/agent-credential-proxy-design.md`](docs/agent-credential-proxy-design.md).

### isolate-agent notes

Closes the loop: an LLM (Anthropic, via its
[OpenAI-compatible `chat/completions` endpoint](https://platform.claude.com/docs/en/api/openai-sdk)
— requested explicitly so this stays a plain `fetch()` call with no SDK to
bundle) is handed the tool definitions from `isolate-mcp-server`'s live
`tools/list`, decides which to call, and `isolate-agent` executes them —
up to 8 turns before it gives up.

**This isolate holds no credentials at all.** Earlier versions of this demo
gave `isolate-agent` its own `LLM_API_KEY`/`LLM_BASE_URL` bindings and a
direct `MCP_SERVER` service binding. Both are gone — see
[`docs/agent-credential-proxy-design.md`](docs/agent-credential-proxy-design.md)
for the full design. `isolate-agent` now has exactly one outbound binding,
`EGRESS` (targeting `isolate-egress-proxy`'s `"trusted"` entrypoint via
`ServiceDesignator.entrypoint`), and its `globalOutbound` is a hard
`deny-all` blackhole, so a bare `fetch()` anywhere in this isolate's own code
has nowhere to go. Both the LLM call and the MCP calls go through `EGRESS`;
the proxy decides whether to honor them and injects the real credential
itself. See `isolate-egress-proxy notes` below.

**A real API key still has to exist somewhere for `/run` to actually work**
— it's sourced via `fromEnvironment` on `isolate-egress-proxy`, not on
`isolate-agent`:

```sh
LLM_API_KEY=sk-ant-... npm start
# or, to run the whole demo including this section:
LLM_API_KEY=sk-ant-... npm run demo
```

`LLM_MODEL` (default `claude-opus-5`) is still a plain, non-secret binding
on `isolate-agent` itself — it's the destination URL and the credential that
moved, not every piece of configuration.

**`GET /` can no longer report whether the LLM key is configured** —
`llmConfigured` is gone from the response, because the agent genuinely
cannot know that anymore. That's the design working as intended, not a
regression: a missing/invalid key now surfaces the same way any other
upstream failure would, as a real 401 from Anthropic forwarded back through
the proxy (verified live — see `isolate-egress-proxy notes`).

## Ship as a single binary

`workerd` has a built-in `compile` subcommand that bundles the whole
process — all ten isolates, `config.capnp`'s topology, every embedded
module — into one self-contained executable:

```sh
npm run build   # compile TS/bundle esbuild outputs into dist/ first
./node_modules/.bin/workerd compile -I node_modules config.capnp > isolates-demo-binary
chmod +x isolates-demo-binary
```

**Verified: the result is genuinely standalone.** Copied only that one file
(~145 MB) into a completely empty directory — no `node_modules`, no `src`,
no `config.capnp` — and ran it there. Every isolate worked, including
`isolate-bash`'s ~1.7 MB `just-bash` bundle, and the `isolate-egress-proxy`
entrypoint split (`isolate-bash`'s `curl` to `api.anthropic.com` still
correctly rejected) — the security boundaries survive being compiled, not
just the routes.

**Verified: secrets are resolved at runtime, not baked into the binary.**
This is the property that actually matters given the credential-proxy design
above. Compiled with no `MCP_REFRESH_TOKEN` in the environment at all, then
ran the *same compiled binary* three separate times: a genuinely empty
environment fell back to the code's demo default; setting
`MCP_REFRESH_TOKEN=runtime-secret-xyz` only at run time was accepted instead,
and the old default was rejected. `fromEnvironment` bindings read the real
process environment (`getenv()`) fresh on every run — the binary carries
code and topology, never the values of any `fromEnvironment` binding.

**Caveats:**
- **Not cross-platform.** It's a native binary for whatever OS/arch
  `workerd compile` ran on (this one's macOS arm64) — shipping to a
  different OS/arch means compiling there too.
- **145 MB is the honest cost** of embedding a full V8 + the `workerd` C++
  runtime, not just this project's own code.
- **`--experimental` is still a run-time flag on the compiled binary** (its
  own `--help` confirms this) — compiling doesn't lock in feature flags,
  only code and config. Run the compiled binary with `--experimental` for
  `isolate-loader` to work, same as `workerd serve`.

### isolate-egress-proxy notes

One isolate (`src/egress-proxy-worker.ts`), reached two different ways by
two different callers with two different trust levels — full design and
rationale in
[`docs/agent-credential-proxy-design.md`](docs/agent-credential-proxy-design.md).
No public socket; it only shows up via `isolate-agent`'s `EGRESS` binding
and `isolate-bash`'s `globalOutbound` (see `demo.sh` section 10 for how to
exercise it from the outside).

**Two entrypoints, one source file, workerd-enforced separation.** The
`export default {...}` handler is the *default* entrypoint —
`isolate-bash`'s `globalOutbound` targets this one implicitly. `export const
trusted = {...}` is a *named* entrypoint, reached only by a binding that
explicitly sets `entrypoint = "trusted"` (`isolate-agent`'s `EGRESS`
binding, in `config.capnp`). This is the first time this project has used
`ServiceDesignator.entrypoint` — confirmed live: giving each entrypoint a
distinctly different response shape and checking which one each caller
actually reached.

- **Default entrypoint** — a plain hostname allow-list (`example.com` only,
  for this demo). No code path here reads a credential binding or sets an
  `Authorization` header — not "doesn't today," structurally can't, since
  the credentials aren't referenced anywhere in this function at all.
- **`"trusted"` entrypoint** — exactly two allowed destinations, matched by
  hostname: `api.anthropic.com` (injects `LLM_API_KEY` directly) and the
  sentinel host `isolate-mcp-server` (injects a short-lived access token,
  not a static one — exchanged on demand for `MCP_REFRESH_TOKEN` via
  `isolate-mcp-server`'s `POST /token`, cached in memory until it's near
  expiry, deduped across concurrent requests via an in-flight promise so
  simultaneous cache misses don't fire redundant exchanges — see
  `getMcpAccessToken()` in `src/egress-proxy-worker.ts` and the design doc's
  "Refresh-token exchange" section). Anything else gets a 403.

**Why two entrypoints instead of one handler with careful routing:** both
entrypoints receive a plain `Request` and, on their own, cannot tell which
isolate sent it — a `curl` from `isolate-bash` targeting
`https://api.anthropic.com` looks identical, at the HTTP layer, to
`isolate-agent`'s own legitimate call. Routing logic that has to get "is
this the trusted caller?" right by inspecting the request itself is exactly
the kind of check that's easy to get subtly wrong later. Separate
entrypoints make it a non-issue: `isolate-bash` has no config-level path to
the `"trusted"` entrypoint's code at all, regardless of what URL its `curl`
constructs — confirmed by the exact attack this design exists to prevent,
run live in `demo.sh` section 10: `curl https://api.anthropic.com` from
inside `isolate-bash` is rejected, while `isolate-agent`'s own route to the
same host, through `EGRESS`, reaches Anthropic for real (verified via a
genuine `401 Invalid Anthropic API Key` coming back through the proxy when
no key is configured — proof the request actually got there, not just that
something didn't error).

**Not hardened beyond the core ask.** No audit logging, no rate limiting, no
response scrubbing on either entrypoint yet — tracked as open items in the
design doc, not silently assumed to be fine.

**The refresh-token cache and dedup are verified with real numbers, in
`demo.sh` section 11** — not just "it didn't error." Two concurrent `/run`
calls against a cold cache mint exactly one token, not two; rapid sequential
calls right after reuse it (mint count unchanged); sleeping past the
(deliberately short, 5-second-for-this-demo) TTL and calling again mints
exactly one more. `memoryCache` was tried for this cache first and
deliberately not used — see the design doc's "What was verified" section for
why: live testing showed it only deduplicates concurrent calls, not
sequential ones, so it doesn't behave as the TTL-persistent cache its name
suggests.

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
