# Design: a single credential-injecting egress proxy for isolate-agent and isolate-bash

**Status: implemented as `isolate-egress-proxy` (`src/egress-proxy-worker.ts`).**
This document originally sketched two separate proxy isolates — one for LLM
calls, one for MCP calls. It was revised, and then built, as a single shared
proxy isolate instead, reached two different ways depending on how much the
caller should be trusted. See "What changed from the original two-proxy
sketch" below for why, and "What was verified while building this" at the
end for what changed between the sketch and the real thing.

## The constraint

`isolate-agent` must never hold, see, or be able to construct a request
containing the LLM API key, or any credential an MCP tool backend needs.
`isolate-bash`'s `curl` needs real outbound network access, but must never be
able to reach — or receive — anything the agent's credentials are for.

## Shape

```
isolate-agent  ──EGRESS binding, entrypoint "trusted"──┐
                                                        ▼
                                          isolate-egress-proxy
                                                        ▲
isolate-bash   ──globalOutbound, default entrypoint────┘
                                                        │
                          ┌─────────────────────────────┴─────────────────────────────┐
                          ▼                                                            ▼
        "trusted" entrypoint: strict 2-host allow-list,             default entrypoint: open-ended host
        credential injection on match, 403 otherwise                allow-list, NEVER injects a credential
                          │                                                            │
              ┌───────────┴───────────┐                                                │
              ▼                       ▼                                                ▼
   api.anthropic.com      isolate-mcp-server (service binding)              example.com, open-meteo.com, ...
   (Authorization: Bearer LLM_API_KEY)   (Authorization: Bearer <access token, exchanged
                                           on demand for MCP_REFRESH_TOKEN, cached in memory --
                                           see "Refresh-token exchange" below)
```

One isolate, two ways in, two completely different rule sets internally.

## What changed from the original two-proxy sketch

The two consumers this design covers — `isolate-agent`'s LLM/MCP calls, and
`isolate-bash`'s `curl` — reach an egress proxy through genuinely different
workerd mechanisms:

- **`isolate-agent`** calls out through *named service bindings*
  (`env.EGRESS.fetch(...)`) — explicit, per-caller, opaque `Fetcher`s.
- **`isolate-bash`** doesn't use a service binding for its outbound traffic
  at all. Once `just-bash`'s `network` option is enabled, its `curl`/`wget`
  commands do their own allow-list/DNS-pinning check and then call the
  *isolate's own global `fetch()`* — which is controlled entirely by that
  isolate's `globalOutbound` setting (verified against the schema and
  exercised live in `docs/ingress-egress-proxying.md`).

Both mechanisms are `ServiceDesignator`s, and a `ServiceDesignator` can name
*any* service — including the exact same Worker. So instead of two separate
isolates, this collapses into **one isolate reached two different ways**:
`isolate-agent`'s `EGRESS` binding targets a *named entrypoint* on the proxy
(`entrypoint = "trusted"`); `isolate-bash`'s `globalOutbound` targets the
proxy's *default* entrypoint. `ServiceDesignator.entrypoint` — a
modules-syntax Worker can export more than one entrypoint
(`export default {...}` for the default, `export let name = {...}` for a
named one) — is what makes it possible for one isolate to run two
*completely separate rule sets* depending on which door a caller came in.

**This distinction is the security-critical part, not an implementation
convenience.** Both entrypoints receive an ordinary `Request` object and, on
their own, cannot tell *which isolate* sent it — a `curl` from `isolate-bash`
targeting `https://api.anthropic.com` would be indistinguishable, at the HTTP
layer, from `isolate-agent`'s own legitimate LLM call. If both callers were
routed to the *same* handler code, whatever host-matching logic decides "this
gets a credential" would have to somehow also be right 100% of the time about
who's asking — which is exactly the kind of check that's easy to get subtly
wrong. Separate entrypoints make this a non-issue: `isolate-bash` physically
cannot reach the `"trusted"` entrypoint's code at all, at the routing layer,
regardless of what URL it constructs. The default entrypoint's own allow-list
also never includes `api.anthropic.com` or the MCP sentinel host, so even a
bug that somehow pointed `isolate-bash`'s traffic at the wrong entrypoint
would still hit a second, independent gate before any credential could be
injected. Two of the "Hardening" bullets from the original draft
(model/tool allow-lists) turned into this instead: split the routing itself
before it ever gets to allow-list logic.

## `isolate-egress-proxy` (`src/egress-proxy-worker.ts`)

**Default entrypoint — the `isolate-bash` path.** A plain hostname allow-list
(`example.com` for this demo). Matching requests are forwarded via the
proxy's own global `fetch()` (its `globalOutbound` stays the workerd default,
`"internet"` — unlike `isolate-agent`/`isolate-bash`, *this* isolate is
supposed to reach the real internet). Non-matching requests get a 403.
**No code path in this entrypoint ever reads a credential binding or sets an
`Authorization` header — not "doesn't currently," structurally can't, because
the credentials aren't referenced anywhere in this function.**

**`"trusted"` entrypoint — the `isolate-agent` path.** A two-entry routing
table, matched by request hostname:

- `api.anthropic.com` → clone the request, set
  `Authorization: Bearer ${env.LLM_API_KEY}`, forward via global `fetch()`.
- `isolate-mcp-server` (a sentinel hostname — not a real DNS name, just the
  placeholder `isolate-agent`'s MCP client already puts in its transport URL,
  same as `isolate-mcp-client` does) → clone the request, set
  `Authorization: Bearer <access token>` where the access token comes from
  `getMcpAccessToken(env)` (see "Refresh-token exchange" below, not a static
  binding), forward via `env.MCP_SERVER.fetch(...)` (a real service binding
  this entrypoint holds to `isolate-mcp-server`).
- Anything else → 403. This entrypoint's allow-list has exactly two entries,
  ever — it is not meant to be a general-purpose proxy.

`isolate-mcp-server`'s `/mcp` route itself doesn't check the injected header
today (see "Tool-level vs. transport-level credentials" below) — but the
token *lifecycle* around it is real, not illustrative: minted by a real
`POST /token` endpoint, exchanged and cached by the proxy, and verified live
to expire and refresh correctly (see "Refresh-token exchange" and "What was
verified").

## Refresh-token exchange (the MCP credential, in full)

Rather than a static token binding, `isolate-egress-proxy` holds a
long-lived `MCP_REFRESH_TOKEN` and exchanges it on demand for a short-lived
access token — the same shape as an OAuth2 refresh-token grant. The point:
the credential that actually rides on every MCP request has a short blast
radius if it ever leaked, and the long-lived credential that *can* mint new
ones is used far less often, so it has far fewer chances to end up somewhere
it shouldn't (a log line, an error message, a stack trace).

**`isolate-mcp-server` (`src/mcp-server-worker.ts`) is the token issuer** —
a stand-in for a real backend's auth server. `POST /token` takes
`{ grant_type: "refresh_token", refresh_token }`, checks it against its own
`MCP_REFRESH_TOKEN` binding (must match the proxy's — both `fromEnvironment`
bindings of the same name, with the same demo-only fallback value when
neither is set), and mints a random token with a short TTL (5 seconds —
deliberately short so the expiry/refresh behavior is observable in `demo.sh`
without a long wait; a real deployment would use something like 3600).
`GET /token/stats` is a debug-only introspection route (same spirit as this
isolate's other debug endpoints) reporting how many tokens have been minted
and how many are currently live — the thing that actually makes the caching
behavior observable from outside rather than taken on faith.

**`isolate-egress-proxy`'s `getMcpAccessToken(env)`** (`src/egress-proxy-worker.ts`)
does the caching:

1. If a cached token exists and isn't within `MCP_TOKEN_SAFETY_MARGIN_MS` of
   expiring, return it directly — no network call.
2. If a refresh is already in flight (another request got here first while
   the cache was cold), await *that* request's promise instead of firing a
   second, redundant exchange.
3. Otherwise, `POST` to `isolate-mcp-server`'s `/token` via the existing
   `MCP_SERVER` service binding, cache the result with its real expiry, and
   return it.

## `isolate-agent` changes

- `MCP_SERVER: Fetcher` and the `LLM_API_KEY`/credential bindings are gone
  from its `Env`. It gets exactly one new binding instead: `EGRESS: Fetcher`
  (a service binding to `isolate-egress-proxy` with
  `entrypoint = "trusted"`).
- `listMcpTools`/`callMcpTool` now hand their `StreamableHTTPClientTransport`
  a `fetch` implementation that calls `env.EGRESS.fetch(...)` instead of
  `env.MCP_SERVER.fetch(...)` — the transport's target URL
  (`http://isolate-mcp-server/mcp`) is unchanged, since that's exactly the
  sentinel host the proxy's `"trusted"` entrypoint matches on.
- `callLlm` builds the same OpenAI-compatible request body as before, but
  sends it to `env.EGRESS.fetch(...)` with **no `Authorization` header at
  all** — it has nothing to put there. The proxy adds it.
- `globalOutbound` is set to a `deny-all` `network` service (empty `allow`
  list) — the same hard-blackhole pattern from
  `docs/ingress-egress-proxying.md` — so a bare `fetch()` call anywhere in
  this isolate's code (a bug, a future change, a prompt-injected instruction
  trying to route around the two intended exits) fails outright rather than
  quietly reaching the real internet.
- `GET /` can no longer report whether the LLM key is configured
  (`llmConfigured` is gone) — the agent genuinely cannot know that anymore,
  which is the design working as intended, not a regression to paper over.
  A missing/invalid key now surfaces the same way any other upstream 401
  would: `callLlm` throws on a non-OK response, same as before.

## `isolate-bash` changes

`just-bash`'s `network` option is now enabled (it was off — see the "known
limitations" section of the README for why `curl`/`wget` weren't registered
before), with `denyPrivateRanges: false` — required per the DNS-pinning
finding in the README's `isolate-bash` notes (the browser build's
private-range check fails closed by default; explicitly disabling it is what
makes real `curl` calls work at all in this runtime) — and its own
`allowedUrlPrefixes` allow-list, matching the proxy's default-entrypoint
allow-list. This is intentional duplication, not redundancy for its own
sake: `just-bash`'s own gate and the proxy's gate are independent layers,
and neither depends on the other being correctly configured.

`isolate-bash`'s `globalOutbound` in `config.capnp` now points at
`isolate-egress-proxy` (default entrypoint, no `entrypoint` field needed).
No other code in `bash-worker.ts` changes — `just-bash`'s own `curl`
implementation is what calls the isolate's global `fetch()`, and that's
already the thing `globalOutbound` governs.

## Tool-level vs. transport-level credentials (carried over)

Still true, and still the reason `isolate-mcp-server`'s `/mcp` route doesn't
check the access token even though it's now a real, minted, expiring
credential: `get_weather`'s Open-Meteo call needs no key. A hypothetical paid
API, or a tool hitting an internal system, would need its own credential —
and that belongs with the *tool's implementation* inside `isolate-mcp-server`
(its own `fromEnvironment` binding), not with the agent and not with this
proxy. The proxy's job is narrower than "hold every secret anything
downstream might need": transport-level auth to reach the backend at all
(now genuinely implemented via the refresh-token exchange above), and
routing — not reaching into every individual tool's own secrets.

## `config.capnp` sketch (illustrative — see the real file for what shipped)

```capnp
services = [
  (name = "isolate-agent", worker = .isolateAgent),
  (name = "isolate-egress-proxy", worker = .isolateEgressProxy),
  (name = "isolate-mcp-server", worker = .isolateMcpServer),
  (name = "isolate-bash", worker = .isolateBash),
  (name = "deny-all", network = (allow = [])),
];

const isolateAgent :Workerd.Worker = (
  ...,
  globalOutbound = "deny-all",
  bindings = [
    ( name = "EGRESS", service = (name = "isolate-egress-proxy", entrypoint = "trusted") ),
  ],
  # no LLM_API_KEY, no MCP_SERVER, no fromEnvironment bindings of any kind
);

const isolateBash :Workerd.Worker = (
  ...,
  globalOutbound = "isolate-egress-proxy",   # default entrypoint -- no entrypoint field
);

const isolateEgressProxy :Workerd.Worker = (
  ...,
  bindings = [
    ( name = "LLM_API_KEY", fromEnvironment = "LLM_API_KEY" ),
    ( name = "MCP_REFRESH_TOKEN", fromEnvironment = "MCP_REFRESH_TOKEN" ),
    ( name = "MCP_SERVER", service = "isolate-mcp-server" ),
  ],
  # globalOutbound left at the default ("internet") -- this isolate is
  # supposed to reach the real internet, on behalf of the other two.
);

const isolateMcpServer :Workerd.Worker = (
  ...,
  bindings = [
    # Must match isolateEgressProxy's binding of the same name above -- this
    # isolate is the (mock) token issuer, the proxy is the client.
    ( name = "MCP_REFRESH_TOKEN", fromEnvironment = "MCP_REFRESH_TOKEN" ),
  ],
);
```

## Hardening notes that still apply

- **Audit logging** — neither entrypoint currently logs what it forwarded;
  this is the natural chokepoint to add it, and the agent has no way to
  tamper with logs it never runs the code for.
- **Response scrubbing** — still worth a second look: upstream error bodies
  (from Anthropic, or from `isolate-mcp-server`) are currently forwarded back
  byte-for-byte. Low risk with header-based auth, but unverified.
- **Per-request/tool rate limiting** on the `"trusted"` entrypoint would cap
  how much damage a compromised agent session can do even though it can't
  exfiltrate the credential itself — not implemented.

## Relationship to the other proxy docs in this repo

- [`docs/reverse-proxy-agent-design.md`](reverse-proxy-agent-design.md) is
  the *ingress* side — JWT-authenticating external callers before they reach
  `isolate-agent` at all. Composes directly with this doc: an external
  caller would hit that JWT-checking proxy first, which forwards to
  `isolate-agent`, which is now structurally incapable of holding a
  credential regardless of how it was reached.
- [`docs/ingress-egress-proxying.md`](ingress-egress-proxying.md) is where
  `globalOutbound`, `ServiceDesignator`, and the `network`-service blackhole
  pattern were originally verified against the schema. This design is where
  `ServiceDesignator.entrypoint` gets used for the first time in this
  project, specifically to let one isolate serve two callers under two
  different trust levels.

## What was verified while building this

- `ServiceDesignator.entrypoint` and a plain `export let name = {...}` named
  export both work as documented: a binding with `entrypoint = "trusted"`
  reaches the named export, not the default one, and a binding with no
  `entrypoint` field reaches the default export — confirmed by giving each
  entrypoint a distinctly different response shape and checking which one
  each caller actually got.
- `isolate-bash`'s `curl`, once `network`/`denyPrivateRanges: false` were
  enabled, now genuinely works end-to-end through the shared proxy — this
  closes the "not wired in" caveat that was previously in the README's
  `isolate-bash` known-limitations section.
- The security property this design exists for was tested directly, not
  just argued for: `curl https://api.anthropic.com` from inside
  `isolate-bash` — the exact attack this design is meant to prevent — was
  run against the live isolate and rejected, while `isolate-agent`'s own
  route to the same host, through the `"trusted"` entrypoint, succeeds.
- **`memoryCache` was tried for the refresh-token cache first, and rejected
  based on what it actually does, not what its name suggests.** It's
  experimental (`--experimental`, same as `workerLoader`) and requires an
  explicit `limits` struct (`maxKeys`/`maxValueSize`/`maxTotalValueSize`) or
  the binding refuses to start. Its JS-side API is a single method,
  `read(key, loader)`, where `loader` must resolve to `{ value, expiration }`
  — none of which is documented in `@cloudflare/workers-types` (empty grep
  result; had to probe it live via a scratch worker). The actual behavior,
  confirmed with a real loader-call counter: **concurrent** calls to
  `read()` for the same key correctly dedupe into a single loader
  invocation (3 parallel calls → 1 loader call, all 3 got the same result)
  — but **sequential**, individually-awaited calls for the same key
  re-invoke the loader *every single time*, regardless of the `expiration`
  value passed. It's a single-flight/stampede-protection primitive for
  concurrent cache misses, not a TTL-persistent cache across time. That's
  real value for a different problem than the one here — the actual
  TTL-aware caching in `getMcpAccessToken` is a plain module-level variable,
  which is what ended up in `src/egress-proxy-worker.ts`.
- **The refresh-token cache and dedup were verified with real numbers, not
  just "it didn't error."** Firing two concurrent `/run` calls at a cold
  cache produced exactly one new token (`tokensMinted` went `0 → 1`, not
  `0 → 2`) — the in-flight-promise dedup working as designed. Three more
  rapid sequential calls issued back-to-back in one shell script (not across
  separate tool calls — see the note on `demo.sh` below) left `tokensMinted`
  unchanged, confirming cache reuse within the TTL. Sleeping past the
  (deliberately short, 5-second) TTL and calling again bumped
  `tokensMinted` by exactly one more — the stale entry correctly triggered a
  fresh exchange rather than silently reusing an expired token.
- **A real bug turned up in `demo.sh` itself while verifying this, not in
  the design.** The new section used a bare `wait` after backgrounding two
  test `curl` calls. `wait` with no arguments waits for *every* background
  job of the shell — including `workerd` itself, started as a background
  job at the top of the script and never exiting until the script's own
  cleanup trap kills it at the very end. That's a deadlock: the script
  can't reach its own exit trap until `wait` returns, and `wait` won't
  return until `workerd` exits, which only happens after the trap runs. Not
  a subtle timing issue — it would have hung forever. Fixed the same way
  section 3's concurrent test already did it correctly: capture the specific
  PIDs (`curl ... & rp1=$!`) and `wait $rp1 $rp2` instead of a bare `wait`.
