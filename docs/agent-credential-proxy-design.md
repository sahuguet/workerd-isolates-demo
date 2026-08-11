# Design: credential-injecting proxy in front of isolate-agent's outbound calls

**Status: design only, nothing here is built.** This refines "Fork B" from
[`docs/reverse-proxy-agent-design.md`](reverse-proxy-agent-design.md) — which
sketched "the agent never holds the real credential" as one of two options —
into a firm requirement, fully specified, and extended to cover *both* kinds
of outbound call the agent makes today (LLM and MCP), not just the LLM call.

## The constraint

`isolate-agent` must never hold, see, or be able to construct a request
containing the LLM API key, or any credential an MCP tool backend needs.
Every outbound call the agent needs — to the LLM, and to MCP servers — goes
through a proxy isolate that holds the credential and injects it into the
real outbound request itself.

## Shape

```
isolate-agent (zero credentials)
    |
    +-- LLM calls --------> isolate-llm-proxy --> https://api.anthropic.com  (Authorization injected)
    |
    +-- MCP calls --------> isolate-mcp-proxy --> isolate-mcp-server(s)      (auth/headers injected)
```

Two dedicated proxy isolates, not one, for least privilege: if one is
compromised (a bug, or a supply-chain issue in a dependency), it only ever
held the credential for the thing it fronts. `isolate-agent` gets service
bindings to both and nothing else — no `fromEnvironment` binding for any
secret, ever.

## Structural enforcement, not policy

Four things make "the agent can't see credentials" true by construction, not
by convention:

1. **No credential binding exists on `isolate-agent`.** Its `config.capnp`
   block has zero `fromEnvironment` entries. There's no `LLM_API_KEY`, no MCP
   auth token, nothing to leak — not because the code is careful, but because
   the value literally isn't reachable from that isolate's `env`.
2. **`globalOutbound` on `isolate-agent` points at a deny-all service**, not
   the default `"internet"`. Per the mechanism verified in
   [`docs/ingress-egress-proxying.md`](ingress-egress-proxying.md),
   `globalOutbound` is a `ServiceDesignator` and can point at a `network`
   service with an empty `allow` list — a hard blackhole. Even a
   prompt-injected or buggy call to bare `fetch()` inside the agent's own
   code fails outright; the *only* way out of the isolate is through its two
   named service bindings.
3. **The service bindings are the sole exits, and they're opaque `Fetcher`s.**
   `env.LLM.fetch(...)` and `env.MCP.fetch(...)` hand a `Request` to the
   proxy and get a `Response` back — there's no channel for "what did you
   inject," because the proxy constructs its own outbound request from
   scratch (copying over the relevant method/body, always *overwriting*
   `Authorization` rather than merging whatever the agent sent).
4. **A compromised agent is the normal case here, not a corner case.** The
   untrusted boundary has moved *inside* the isolate: an LLM acting on
   attacker-influenced input (a malicious tool result, a crafted prompt) is
   effectively an adversarial actor even when the isolate's own code is
   trusted. The proxies can't just trust "the agent asked for it" — see
   hardening below.

## isolate-llm-proxy

Holds `LLM_API_KEY` (and `LLM_BASE_URL`/`LLM_MODEL`) via `fromEnvironment` —
moved here from `isolate-agent`, where they live today in
[`src/agent-worker.ts`](../src/agent-worker.ts). Exposes one route mirroring
the OpenAI-compatible `chat/completions` shape the agent already sends:

```ts
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const body = await request.json(); // { model, messages, tools, tool_choice }
    return fetch(new URL("chat/completions", env.LLM_BASE_URL ?? DEFAULT_BASE_URL), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.LLM_API_KEY}` },
      body: JSON.stringify(body),
    });
  },
} satisfies ExportedHandler<Env>;
```

The agent's existing `callLlm()` barely changes — it already only builds
`{ model, messages, tools, tool_choice }` and expects a
`chat/completions`-shaped JSON body back. The only edit is *where* it sends
the request: `env.LLM.fetch(...)` (a service binding to `isolate-llm-proxy`)
instead of a real URL with its own `Authorization` header, because it no
longer has one to attach.

## isolate-mcp-proxy

Sits between `isolate-agent` and `isolate-mcp-server`. This half is more
interesting because "MCP credentials" splits into two genuinely different
things:

- **Transport-level auth** — some real MCP servers require a bearer token
  just to accept a connection (a hosted/multi-tenant MCP endpoint, say).
  This is exactly what the proxy exists to inject: the agent's MCP client
  talks to `isolate-mcp-proxy` with zero auth of its own, and the proxy
  attaches whatever the real backend needs before forwarding.
- **Tool-level credentials** — `get_weather`'s Open-Meteo call needs no key
  today, but a hypothetical paid weather API, or a tool hitting an internal
  billing system, would need its own credential. That belongs with the
  *tool's implementation*, inside `isolate-mcp-server` (or whichever isolate
  owns that tool) via its own `fromEnvironment` binding — not with the agent,
  and not really with this proxy either. The existing architecture already
  gets this right (`isolate-mcp-server` already holds nothing the agent can
  see); the proxy's job here is narrower than it sounds — transport auth and
  routing, not reaching into every tool's own secrets.

Given that, `isolate-mcp-proxy` is structurally a thin MCP-aware reverse
proxy: it terminates the agent's MCP session and re-originates a new one to
the real backend, injecting whatever that backend needs:

```ts
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const forwarded = new Request(request);
    forwarded.headers.set("Authorization", `Bearer ${env.MCP_BACKEND_TOKEN}`);
    return env.MCP_SERVER.fetch(forwarded); // service binding to isolate-mcp-server
  },
} satisfies ExportedHandler<Env>;
```

Because it's just forwarding MCP-over-HTTP, `isolate-agent`'s existing
`@modelcontextprotocol/sdk` `Client` code (`listMcpTools`/`callMcpTool` in
`src/agent-worker.ts`) doesn't change shape at all — only the transport's
target moves from `env.MCP_SERVER` to `env.MCP_PROXY`.

**A natural extension, not required for the core ask:** since the proxy
already terminates and re-originates the MCP session, it can fan out to
*multiple* backend MCP servers — picking backend + credential by tool name or
tenant — the same "one proxy in front of N backends" shape as the ingress
gateway pattern in `docs/ingress-egress-proxying.md`, applied to MCP instead
of raw HTTP.

## `config.capnp` sketch (illustrative, not final)

```capnp
services = [
  (name = "isolate-agent", worker = .isolateAgent),
  (name = "isolate-llm-proxy", worker = .isolateLlmProxy),
  (name = "isolate-mcp-proxy", worker = .isolateMcpProxy),
  (name = "isolate-mcp-server", worker = .isolateMcpServer),
  (name = "deny-all", network = (allow = [])),   # globalOutbound target -- no internet, no private
];

const isolateAgent :Workerd.Worker = (
  ...,
  globalOutbound = "deny-all",
  bindings = [
    ( name = "LLM", service = "isolate-llm-proxy" ),
    ( name = "MCP", service = "isolate-mcp-proxy" ),
  ],
  # no LLM_API_KEY, no fromEnvironment bindings of any kind
);

const isolateLlmProxy :Workerd.Worker = (
  ...,
  bindings = [
    ( name = "LLM_API_KEY", fromEnvironment = "LLM_API_KEY" ),
    ( name = "LLM_BASE_URL", fromEnvironment = "LLM_BASE_URL" ),
  ],
);

const isolateMcpProxy :Workerd.Worker = (
  ...,
  bindings = [
    ( name = "MCP_SERVER", service = "isolate-mcp-server" ),
    ( name = "MCP_BACKEND_TOKEN", fromEnvironment = "MCP_BACKEND_TOKEN" ),
  ],
);
```

`deny-all` as a `network` service with an empty `allow` list is the
schema-documented way to build a hard blackhole — the mirror image of the
`allow = ["private"]` case used elsewhere in this project to *permit*
isolate-to-isolate loopback traffic.

## Hardening the proxies actually need, given who's on the other side

Once the agent's own inputs can be adversarial (prompt injection via tool
results, a compromised MCP tool), "the agent asked, so honor it" stops being
a safe default for either proxy:

- **`isolate-llm-proxy`** should validate `model` against an allow-list
  (don't let an injected instruction redirect spend to an unexpected model)
  and consider capping `max_tokens`/request rate — the credential is safe
  from *exfiltration* by construction, but the proxy is still the thing an
  attacker would try to get to spend money or hit rate limits on the real
  account.
- **`isolate-mcp-proxy`** should validate the requested tool name against an
  allow-list before forwarding `tools/call` — a compromised agent could
  otherwise call any tool the backend exposes, not just the ones the
  operator intended to offer for this session.
- **Both** are natural points for audit logging the agent can't tamper with
  (it never runs proxy code) — "what did this agent session actually call,
  and when" — a cheap addition given they're already the chokepoint.
- **Response scrubbing** is worth a second look: LLM and MCP error bodies
  occasionally echo back parts of the request that produced them. Neither
  proxy should assume upstream error bodies are safe to return byte-for-byte
  to the agent without a quick check that no credential material could
  round-trip through them (unlikely with `Authorization`-header-based auth,
  but cheap to verify once rather than assume).

## Relationship to the other proxy docs in this repo

- [`docs/reverse-proxy-agent-design.md`](reverse-proxy-agent-design.md)
  covers the *ingress* side — JWT-authenticating external callers before
  they ever reach `isolate-agent` — and originally sketched this same idea
  as "Fork B" in less concrete form. This doc is Fork B, made mandatory and
  fully specified, for both of the agent's outbound call types instead of
  just the LLM call. The two designs compose directly: an external caller
  hits the JWT-checking ingress proxy, which forwards to `isolate-agent`,
  which is *itself* incapable of holding a credential regardless of how it's
  reached.
- [`docs/ingress-egress-proxying.md`](ingress-egress-proxying.md) is where
  `globalOutbound`, `ServiceDesignator`, and the `network`-service blackhole
  pattern used above were originally verified against the schema — this
  design is a concrete application of that general egress-proxying mechanism
  to one specific, security-sensitive case.

## Open questions before implementation

- One proxy isolate with two routes, or two separate isolates as sketched
  above? Two is more least-privilege; one is less to stand up. No strong
  reason yet to pick one over the other at this project's size.
- Does `isolate-mcp-proxy` need to support more than one backend MCP server
  from day one, or is single-backend forwarding enough until a real
  multi-backend need shows up?
- Tool allow-list: static (baked into the proxy's own code/config) or
  dynamic (looked up per session/tenant)? Static is simpler and enough for a
  single-tenant demo.
- None of this is implemented — `src/agent-worker.ts` still calls the LLM
  and `isolate-mcp-server` directly today, credentials and all.
