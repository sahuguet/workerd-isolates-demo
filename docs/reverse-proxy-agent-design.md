# Design: reverse proxy (JWT auth + credential injection) in front of an agentic loop

**Status: design only, not implemented.** This document captures a design
discussion for a feature that isn't built yet — no `isolate-proxy` exists in
`config.capnp`. It's written down here so the decisions (especially the
credential-injection fork below) don't have to be re-derived later, and so
implementation can start directly from this instead of a blank page.

> Fork B below (the agent never holds the real credential) is now fully
> specified as a firm requirement, covering both the LLM call and MCP calls,
> in [`docs/agent-credential-proxy-design.md`](agent-credential-proxy-design.md).

## The requirement

Three things, as one pipeline, not three independent pieces:

1. A reverse proxy
2. That authenticates callers (JWT)
3. That injects real backend credentials on the way to an agentic loop, so
   callers never hold or see those credentials themselves

## Shape

```
caller --> isolate-proxy (public port; JWT auth + credential injection) --> isolate-agent (service-binding only, no public port)
```

`isolate-proxy` is the *only* isolate with a public socket in `config.capnp`.
`isolate-agent` gets **no** `sockets` entry at all — reachable exclusively
via a service binding, the same pattern `isolate-mcp-client`/`isolate-agent`
already use to reach `isolate-mcp-server` (see the root README and
`docs/mcp-in-an-isolate.md`). That's not just a policy choice enforced by
code review — there is structurally no network path that bypasses the
proxy, because there is nothing public to connect to.

## JWT validation, in the proxy

- Workers-style runtimes have native `crypto.subtle` (WebCrypto), sufficient
  to verify RS256/ES256 signatures directly — or use
  [`jose`](https://github.com/panva/jose), a pure-JS library with no
  Node-specific APIs, the same "bundles clean for `--platform=browser`"
  story already confirmed for `@modelcontextprotocol/sdk` in
  `docs/mcp-in-an-isolate.md`.
- The real work is the issuer's JWKS (its public keys): fetch once, cache,
  refresh on a TTL or on a `kid` cache-miss. This is exactly the shape the
  **`memoryCache` binding** was built for — found in
  `docs/things-to-explore.md`, not used anywhere in this project yet.
  Shared across isolates in the same `workerd` process, so isolates aren't
  each independently re-fetching/re-caching the same JWKS the way
  module-level state would force them to.
- On a failed/expired/malformed JWT: reject with 401 *before* constructing
  any call to `isolate-agent`. The downstream agent should never see a
  request that didn't already pass auth.

## Credential injection — the real design fork

This is the decision that matters most, and it's a security question, not
plumbing: **does `isolate-agent` ever hold the real downstream credential,
or not?**

### Fork A — proxy injects the credential into the call to the agent

Simple, and closest to what `isolate-agent` already does today (holds
`LLM_API_KEY` via a `fromEnvironment` binding, calls the LLM directly). Add
one step: the proxy validates the JWT, then forwards to the agent with a
credential attached — either as a header on the internal `fetch()` service
call, or as an explicit typed parameter if using RPC-style bindings
(`WorkerEntrypoint`) instead of `fetch()`. RPC avoids "secret smuggled into
an HTTP header" as a category entirely; workerd's service bindings support
both, and this project has only exercised the `fetch()` form so far.

Least implementation change from what exists.

### Fork B — proxy keeps the credential to itself; the agent never holds it

More defensible against a threat model specific to *agentic* systems:
prompt injection. If a tool result or user input can influence the LLM's
behavior, and `isolate-agent` holds the real backend key, a sufficiently
adversarial prompt could try to get the agent to exfiltrate it (log it,
echo it in a response, send it somewhere via a tool call). If the proxy is
the *only* thing that ever touches the real secret — attaching it to its
own outbound call to the LLM/backend, with `isolate-agent` doing pure
orchestration over already-authorized calls and never seeing raw
credentials — that failure mode is closed structurally, not by trusting the
agent to behave.

Requires restructuring: the actual LLM call moves to the proxy (or to a
dedicated isolate that only the proxy is allowed to invoke), and
`isolate-agent` becomes loop/orchestration logic operating on results it's
handed, rather than a `fetch()`-with-a-bearer-token like it is today in
`src/agent-worker.ts`.

### Recommendation

Lean **Fork B** if any part of the pipeline touches untrusted input (user
prompts, tool results from external systems, anything an attacker could
shape) — which `isolate-agent` already does, given `get_weather` fetches
from a real external API. Fork A is fine if the agent's inputs are fully
trusted/internal and the priority is caller-facing simplicity over defense
against a compromised agent.

## Per-tenant vs. shared credential

A JWT gives you an authenticated identity (a claim — `tenant_id`, `sub`,
whatever the issuer puts there), but "credential injection" could mean
either:

- **One shared secret**, injected the same way regardless of who called —
  the JWT is purely an authn/authz gate, not a lookup key. Simplest; matches
  the single `LLM_API_KEY` `fromEnvironment` binding already in
  `config.capnp` today.
- **Per-tenant credentials**, where the proxy looks up which real key
  applies to the validated claim. Needs a secret store the proxy can query
  — workerd's schema has binding types for this
  (`kvNamespace`, or a real secrets-manager service binding) that this
  project hasn't touched. Worth the complexity only if different callers
  genuinely need different downstream identities, rate limits, or quotas;
  otherwise it's cost with no payoff.

Not yet decided — depends on whether this is single-tenant or multi-tenant
in practice.

## Config shape (sketch, not final — written to guide implementation, not to be copied verbatim)

```capnp
# isolate-proxy: the only public socket in the whole config.
const isolateProxy :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "dist/proxy-worker.js" ) ],
  compatibilityDate = "...",
  bindings = [
    ( name = "JWKS_CACHE", memoryCache = ( id = "jwks-cache" ) ),
    ( name = "JWT_ISSUER", fromEnvironment = "JWT_ISSUER" ),
    ( name = "DOWNSTREAM_SECRET", fromEnvironment = "DOWNSTREAM_SECRET" ),  # Fork A only
    ( name = "AGENT", service = "isolate-agent" ),
  ],
);

# isolate-agent: NOTE no entry in `sockets` -- unreachable except via the
# AGENT service binding above.
```

If Fork B is chosen, `DOWNSTREAM_SECRET`/`LLM_API_KEY` moves off
`isolate-agent` entirely and onto whichever isolate actually makes the LLM
call (the proxy itself, or a new dedicated isolate the proxy alone can
reach).

## A pattern that already exists nearby

`just-bash`'s network config (`docs/large-files-in-bash.md`'s neighbor
investigation, `isolate-bash`) has almost exactly this idea already, just at
smaller scale: `allowedUrlPrefixes` entries can carry a
`transform: [{ headers: { Authorization: 'Bearer secret' } }]`, explicitly
documented by `just-bash` as being "applied at the fetch boundary so secrets
never enter the sandbox." That's Fork B's reasoning, verbatim, from a
different corner of this same project.

## Open questions before implementation

- Which fork (A or B)?
- Real IdP specifics: issuer URL, JWKS endpoint, expected `aud`/`iss`
  claims, algorithm (RS256/ES256/HS256).
- Single shared credential, or per-tenant lookup?
- Should `isolate-mcp-server` (currently also exposed on its own public
  port, 8792, for direct-curl debugging) lose that public port too once a
  proxy exists in front of the pipeline, for the same "no bypass" reasoning
  applied to `isolate-agent`?
- Rate limiting / abuse control: the proxy is a natural chokepoint for this
  even though it wasn't part of the original ask — worth deciding now
  whether to scope it in or explicitly out.
- Audit logging: the proxy is also the natural place to log
  who-called-when, since it's the only isolate that ever sees caller
  identity.
