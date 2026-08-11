# Things to explore

Open threads from building this project — capabilities the local `workerd`
install (or the ecosystem around it) clearly supports, spotted in the schema
or type definitions, but not yet built or verified live here. Unlike the
other docs in this folder, this one is deliberately forward-looking: a
punch list for a future session, not a writeup of something finished.

Each item notes its confidence level: **schema/types only** (found in
`node_modules/workerd/workerd.capnp` or `@cloudflare/workers-types`, never
run) vs. **partially verified** (touched briefly, not exercised properly).

## Reverse proxy + JWT auth + credential injection in front of isolate-agent

**Designed, not built.** A full design — JWT validation via the
`memoryCache` binding below, a credential-injection fork (does the agent
ever hold the real secret, or only the proxy?), per-tenant vs. shared
credentials, and a `config.capnp` sketch — is written up in
[`docs/reverse-proxy-agent-design.md`](reverse-proxy-agent-design.md). The
open questions at the end of that doc (which fork, real IdP specifics,
whether `isolate-mcp-server`'s debug-only public port should close too) are
what's blocking an `isolate-proxy` from actually landing in `config.capnp`.
Generalized into a broader ingress/egress writeup below. Fork B specifically
(agent never holds the credential) is now fully specified, for both LLM and
MCP calls, in
[`docs/agent-credential-proxy-design.md`](agent-credential-proxy-design.md).

## Ingress and egress proxying, generalized

**Designed, not built; egress half never tested even conceptually against
a real proxy.** [`docs/ingress-egress-proxying.md`](ingress-egress-proxying.md)
generalizes the agent-fronting design above into two symmetric patterns:
**ingress** (one public-facing proxy isolate, N backend isolates with no
public socket, reachable only via its service bindings — a small API
gateway) and **egress** (an isolate's `globalOutbound` pointed at either a
real forward-proxy `ExternalServer` with `HttpOptions.style = proxy`, or at
another Worker that intercepts/logs/injects-credentials-into/blocks the
isolate's own outbound `fetch()` calls before forwarding them for real).
Confirms `ServiceDesignator` can name a plain Worker (not just an
`ExternalServer`) anywhere a service is expected — the same primitive
`isolate-mcp-client`'s `MCP_SERVER` binding already uses, just applied to
`globalOutbound` instead. Also flags a real gap: `globalOutbound` doesn't
cover named `service` bindings, which bypass it entirely, so a complete
egress scheme needs each binding routed through the proxy too. Next step
if picked up: actually stand up a forward proxy (or an egress-proxy
isolate) and prove interception happens, the way the rest of this project
verifies things empirically rather than trusting the schema's comments.

## Durable Objects, broadly

**Schema/types only.** This project has talked *about* Durable Objects at
length — they came up repeatedly as "the right answer" to needing real
state across requests (see the conversation that led to `isolate-mcp-server`
et al.), and the `durableObjectClass`/`durableObjectNamespace` binding types
are right there in `workerd.capnp` — but none actually exist in this repo.
A tenth isolate built as a real Durable Object (a counter, a session store,
anything with an actual `DurableObjectNamespace` binding and durable
storage) would close that loop and give the project a real example of the
"single, consistent, addressable owner" pattern instead of just describing
it.

## Facets

**Schema/types only.** `DurableObjectState.facets` (`.get(name,
getStartupOptions)`, `.abort(name, reason)`, `.delete(name)`,
`.clone(src, dst)`, in `@cloudflare/workers-types`) lets one Durable Object
attach and manage sub-objects by name, backed by the `durableObjectClass`
binding type (a DO class binding *without* an actual storage namespace —
the schema comment literally says "this can be used to implement a facet").
Requires Durable Objects to exist first (see above). Once they do, a facet
demo would be a natural extension of `isolate-loader`'s "load something by
name, cache it, independent state per name" story — except scoped to one
parent object instead of the whole process.

## `isolate-loader` — the parts not yet pushed on

**Partially verified.** The `load`/caching happy path is built and tested
(`src/loader-worker.ts`), but several fields on `WorkerLoaderWorkerCode`
(`@cloudflare/workers-types`) are untouched:

- **Eviction.** The schema says a `workerLoader` "automatically unload[s]
  Workers that are not in use." Never observed: what counts as "not in
  use," whether there's a way to force or watch eviction, or how many
  concurrently-loaded dynamic isolates it takes before eviction kicks in.
  Would need sustained load with many distinct names, not the 2-name smoke
  test currently in `demo.sh`.
- **`limits` (`workerdResourceLimits`: `cpuMs`, `subRequests`)** — available
  on both `WorkerLoaderWorkerCode` and `WorkerStubEntrypointOptions`, i.e.
  per-dynamically-loaded-worker resource caps, set by the *host* isolate
  rather than the loaded code itself. Never set. This is workerd's own
  native answer to the same problem `jsrun`'s `RuntimeConfig(max_heap_size=
  ...)` solves in Python — worth a direct comparison, especially given the
  jsrun heap-limit-crash finding (`python-jsrun/README.md`): does workerd's
  `workerLoader` fail closed (catchable error) or does an under-provisioned
  limit crash something, the way jsrun's did below a certain heap floor?
- **`allowExperimental`** — a boolean on `WorkerLoaderWorkerCode` letting
  the *dynamically loaded* code opt into experimental compat flags
  independent of the host. Unused; unclear what it actually unlocks.
- **`globalOutbound`, `tails`, `streamingTails`** — a dynamically loaded
  worker can get its own outbound-fetch restriction (a `Fetcher | null`,
  same primitive `isolate-mcp-client`'s service binding uses) and tail
  workers for log/trace forwarding. Never set; the loaded code in this demo
  inherits nothing special.

## `memoryCache` binding

**Now verified live, and the result overturned the original guess below.**
It's experimental (needs `--experimental`, same as `workerLoader`) and
requires an explicit `limits` struct or the binding refuses to start. Its
JS-side API — undocumented in `@cloudflare/workers-types`, had to be probed
via a scratch worker — is a single `read(key, loader)` method where `loader`
resolves to `{ value, expiration }`. What it actually does: **concurrent**
calls to `read()` for the same key correctly dedupe into one loader
invocation (verified: 3 parallel calls → 1 loader call). **Sequential**,
individually-awaited calls for the same key re-invoke the loader every time,
regardless of `expiration`. So it's a single-flight/stampede-protection
primitive for concurrent cache misses, not the TTL-persistent,
shared-across-isolates value cache the name and schema comment suggest.
Full writeup, including the probing steps, is in
[`docs/agent-credential-proxy-design.md`](agent-credential-proxy-design.md)'s
"What was verified" section — it came up there because it was the first
real candidate use case (caching a refresh-token exchange result) and turned
out not to fit; a plain module-level variable was used instead, with
`memoryCache`'s dedup behavior noted as solving a *different* problem
(concurrent thundering-herd protection) than the one that use case needed
(TTL persistence). Original guess (kept for the record, now known wrong):
"an in-memory cache keyed by `id`, shareable across multiple isolates,"
assumed from the schema comment alone before it was ever run.

## `unsafeEval` binding

**Schema/types only.** "A simple binding that enables access to the
UnsafeEval API" (one-line schema comment, no further detail found). Given
this project's `mcp-in-an-isolate.md` already tested (and was surprised by)
whether workerd blocks `ajv`'s `new Function()`-based validator compilation
by default — spoiler: it didn't, in that case — this binding is presumably
the *explicit* opt-in version of exactly that kind of dynamic-code-generation
access. Worth understanding precisely what's blocked by default vs. what
this binding unlocks, given the ajv result already muddied the "is dynamic
codegen restricted by default" question once.

## `workerdDebugPort` binding

**Schema/types only.** "A binding that provides a `connect()` method to
dynamically connect to any workerd instance's debug port... This is a
workerd-only API intended for local development and testing." Sample usage
from the schema comment: `const client = await env.DEBUG_PORT.connect(...);
const fetcher = await client.getEntrypoint(...)`. Reads like a way for one
running `workerd` process (or one isolate within it) to introspect or
proxy into *another* `workerd` instance's internals at runtime — never
tried. Could be relevant for building tooling around this project (e.g. an
isolate that inspects the others) rather than for the isolates themselves.

## Cloudflare Containers (`DurableObjectState.container`)

**Schema/types only, and a bigger detour than the rest of this list.**
`@cloudflare/workers-types` shows `container?: Container` directly on
`DurableObjectState` — a different, heavier sandboxing primitive
(an actual container, not a V8 isolate) attachable to a Durable Object.
Interesting as a contrast to everything else in this project (which is
entirely about how *cheap* isolates are compared to processes/containers),
but a real detour: would need its own investigation into what `Container`
actually exposes, not a quick addition.

## The schema's own TODO

**Direct signal from the maintainers, not inference.** The `Binding` union
in `workerd.capnp` ends with a literal `# TODO(someday): dispatch, other new
features` comment — i.e. a `dispatch`-type binding (likely related to
Cloudflare's dynamic-dispatch-namespace product, which came up earlier in
this project's own "no hot-adding isolates" research as the *hosted*
platform answer to what `workerLoader` does locally) is explicitly planned
but not yet in this schema version. Worth periodically re-checking
`node_modules/workerd/workerd.capnp` after `npm update` for whether this
comment is still there — its disappearance would mean the feature shipped.
