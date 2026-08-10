# Ingress and egress proxying for isolates

**Status: design only, nothing here is built.** Two directions of the same
underlying question — "can one isolate control what traffic reaches, or
leaves, another isolate?" — answered yes for both, using the same two
schema primitives (`ServiceDesignator` and a Worker's own `fetch()`
handler) in different places. This doc generalizes what
[`docs/reverse-proxy-agent-design.md`](reverse-proxy-agent-design.md)
already worked out for one specific case (ingress, in front of
`isolate-agent`), and writes down the egress side, which hasn't been
documented anywhere yet.

## Why these are the same topic

Every binding that can name a target service — `globalOutbound`, a
`service` binding, a `Socket`'s `service` field — takes a
`ServiceDesignator`. A `ServiceDesignator` can point at *any* service in
`config.capnp`'s `services` list, and one of the things a service can be is
a plain `worker @2 :Worker` — not just an `external` server or a raw
`network`. So "insert an isolate between a caller and a callee" is the same
move whether the caller is the outside world (ingress) or another isolate
in the same process making an outbound call (egress): point the relevant
binding at a proxy Worker instead of the real target, and let that Worker's
own JS `fetch()` handler decide what happens next.

## Ingress: controlling what reaches an isolate

**Already fully designed** for one concrete case in
[`docs/reverse-proxy-agent-design.md`](reverse-proxy-agent-design.md):
`isolate-proxy` is the only isolate with a public `Socket`; `isolate-agent`
has no `sockets` entry at all and is reachable exclusively through
`isolate-proxy`'s `AGENT` service binding. There is structurally no network
path that skips the proxy, because there's nothing public to skip it to.
That doc works through JWT validation, the credential-injection fork
(Fork A: proxy hands the agent a credential vs. Fork B: proxy keeps the
credential and the agent never sees it), and per-tenant vs. shared secrets
— none of that is repeated here.

**What's worth generalizing beyond that one case:** the pattern isn't
specific to fronting `isolate-agent`. The same shape — one public-facing
proxy isolate, N backend isolates each with no public socket, all reachable
only via service bindings from the proxy — is a small API gateway:

```capnp
services = [
  (name = "isolate-gateway", worker = .isolateGateway),   # only public socket
  (name = "isolate-agent", worker = .isolateAgent),        # no sockets entry
  (name = "isolate-bash", worker = .isolateBash),          # no sockets entry
  (name = "isolate-mcp-server", worker = .isolateMcpServer), # no sockets entry
];

const isolateGateway :Workerd.Worker = (
  bindings = [
    ( name = "AGENT", service = "isolate-agent" ),
    ( name = "BASH", service = "isolate-bash" ),
    ( name = "MCP", service = "isolate-mcp-server" ),
  ],
);
```

`isolateGateway`'s own JS then does auth once, and routes by path (or
tenant, or anything else) to whichever backend binding applies — the same
JWT-validation/credential-injection logic from the agent-specific design,
just not hardcoded to a single downstream isolate. This project's current
`isolate-mcp-server` is a partial counter-example worth resolving alongside
this: it's *also* exposed on its own public port (8792) for direct-curl
debugging — the same "should this close once a gateway exists" question the
agent-proxy doc already flagged for it.

## Egress: controlling what an isolate reaches out to

**Not written up anywhere before this.** The mechanism, confirmed against
`node_modules/workerd/workerd.capnp` (not yet built or tested end-to-end):
every `Worker` has a `globalOutbound` field, `ServiceDesignator`-typed,
defaulting to a built-in service named `"internet"`. Point it somewhere
else, and every *global* `fetch()` call made by that isolate's own code
goes there instead. There is no other way for a Worker's JS to reach the
network — no raw sockets, no bypass — so this is a hard control point, not
an opt-in convention.

Two different targets for `globalOutbound`, with different tradeoffs:

### Option A — an `ExternalServer` speaking real forward-proxy protocol

```capnp
const corpProxy :Workerd.ExternalServer = (
  address = "proxy.corp.internal:3128",
  http = (
    style = proxy,   # full URL in the request line, no Host header --
                      # the actual wire protocol HTTP forward proxies expect
    injectRequestHeaders = [
      ( name = "Proxy-Authorization", value = "Basic ..." ),
    ],
  ),
);
```

`HttpOptions.style = proxy` is explicitly documented in the schema as "the
protocol used by HTTP forward proxies" — this routes an isolate's outbound
traffic through a *real*, non-`workerd` upstream proxy (a corporate
egress proxy, say), with zero JS code involved. `injectRequestHeaders` can
attach proxy auth centrally.

### Option B — another Worker (isolate) as the egress point

```capnp
const isolateA :Workerd.Worker = (
  globalOutbound = "isolate-egress-proxy",
);

const isolateEgressProxy :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "dist/egress-proxy.js" ) ],
  # its own globalOutbound stays default ("internet"), or points further downstream
);
```

```ts
export default {
  async fetch(request: Request): Promise<Response> {
    console.log("egress:", request.method, request.url);       // central audit log
    if (!isAllowed(request.url)) return new Response("blocked", { status: 403 });
    const req = new Request(request);
    req.headers.set("Authorization", `Bearer ${env.UPSTREAM_KEY}`); // central credential injection
    return fetch(req);                                            // actually forward it
  },
} satisfies ExportedHandler;
```

This is strictly more capable than Option A — real JS, full visibility into
the request (and, since it's plaintext at this layer inside the isolate,
the body too), able to block/rewrite/rate-limit/cache/audit per request —
at the cost of having to write and trust that isolate's own code, whereas
Option A defers entirely to an external, presumably already-hardened proxy
server.

### The gap that matters: `globalOutbound` doesn't cover named bindings

`globalOutbound` only redirects the *global* `fetch()`. A `service`
binding — the mechanism `isolate-mcp-client`'s `MCP_SERVER` binding already
uses to reach `isolate-mcp-server` — goes straight to its named target,
completely bypassing `globalOutbound`. So an egress-proxy scheme that
wants to cover *all* outbound traffic from an isolate, not just calls made
through bare `fetch()`, has to route each individual binding through the
proxy too (or through the same proxy isolate, via its own binding to it),
not rely on `globalOutbound` alone.

### Chaining multiple egress proxies: not automatic yet

Right next to `ServiceDesignator` in the schema is a `# TODO(someday)`
comment describing a *declarative* middleware stack: a list of proxy
Worker names, each wrapping the one before it via an implicit `next`
binding, auto-generated by `workerd` itself. **Not implemented.** The
underlying capability (Option B above) works today; chaining several such
proxies just means wiring each one's own `globalOutbound` to the next hop
by hand, rather than getting the chain for free from config.

## Combining both directions

Nothing stops sandwiching a single "real work" isolate between an ingress
proxy and an egress proxy simultaneously — inbound traffic authenticated by
one isolate, outbound traffic audited/credential-injected by a different
one, with the isolate doing the actual work neither reachable from the
public internet nor able to reach the internet except through its assigned
egress point:

```
caller --> isolate-ingress-proxy --> isolate-worker --> isolate-egress-proxy --> real internet / ExternalServer
           (public socket, auth)     (no public socket,   (globalOutbound target,
                                       no unrestricted        does the real fetch)
                                       globalOutbound)
```

This is a strict superset of the agent-fronting design already written up
— same ingress half, plus a symmetric egress half that doc didn't need
(because `isolate-agent`'s only outbound call is to the LLM API, which the
credential-injection fork already handles at the ingress layer).

## Open questions before implementing either half

- **Ingress:** stay single-purpose (front `isolate-agent` only, per the
  existing design) or generalize to a real multi-backend gateway? The
  gateway shape is a bigger change (routing logic, per-backend auth
  policy) for a benefit ("one proxy" instead of "one proxy per
  public-facing isolate") that doesn't matter until there are several
  isolates that actually need fronting.
- **Egress:** which isolates in this project would actually benefit?
  `isolate-mcp-server`'s `get_weather` (real outbound `fetch()`, no
  restriction today) and `isolate-bash`'s opt-in network config (currently
  off) are the two existing candidates; everything else either makes no
  outbound calls or talks to other isolates via service bindings already.
- **Egress, Option A vs. B:** Option A (real forward proxy) is simpler and
  offloads trust to infrastructure that presumably already exists outside
  this project; Option B (proxy isolate) is more powerful but is new code
  to write and secure. No reason not to eventually build both and compare,
  the way `jsrun` vs. `isolated-vm` vs. `STPyV8` were compared for the
  Python-isolates question.
- **Verification:** none of this has been tested end-to-end — no real
  forward proxy stood up, no egress-proxy isolate built, no proof the
  `style = proxy` wire format actually round-trips against a real proxy
  server. That's the concrete next step if this gets picked up.
