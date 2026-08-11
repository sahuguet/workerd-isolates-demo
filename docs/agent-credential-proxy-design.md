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
   (Authorization: Bearer LLM_API_KEY injected)   (Authorization: Bearer MCP_BACKEND_TOKEN injected)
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
  same as `isolate-mcp-client` does) → clone the request, set an illustrative
  `Authorization: Bearer ${env.MCP_BACKEND_TOKEN}` header, forward via
  `env.MCP_SERVER.fetch(...)` (a real service binding this entrypoint holds
  to `isolate-mcp-server`).
- Anything else → 403. This entrypoint's allow-list has exactly two entries,
  ever — it is not meant to be a general-purpose proxy.

`isolate-mcp-server` itself doesn't check the injected header today (see
"Tool-level vs. transport-level credentials" below, carried over from the
original draft) — the header is there to show *where* a real deployment
would plug in transport-level auth for a backend that actually requires it,
consistent with this project's practice of not pretending a check exists
where it doesn't.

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

Still true, and still the reason the proxy's MCP injection is illustrative
rather than load-bearing today: `get_weather`'s Open-Meteo call needs no key.
A hypothetical paid API, or a tool hitting an internal system, would need its
own credential — and that belongs with the *tool's implementation* inside
`isolate-mcp-server` (its own `fromEnvironment` binding), not with the agent
and not with this proxy. The proxy's job is narrower than "hold every secret
anything downstream might need": transport-level auth to reach the backend
at all, and routing.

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
    ( name = "MCP_BACKEND_TOKEN", fromEnvironment = "MCP_BACKEND_TOKEN" ),
    ( name = "MCP_SERVER", service = "isolate-mcp-server" ),
  ],
  # globalOutbound left at the default ("internet") -- this isolate is
  # supposed to reach the real internet, on behalf of the other two.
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
