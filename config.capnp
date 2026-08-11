using Workerd = import "/workerd/workerd.capnp";

# Three services, three ports, one `workerd` process.
#
# Each service below runs the *same* src/worker.js source in its own isolate.
# They differ only in the bindings (NAME/SECRET) injected at isolate startup --
# which is exactly how a real multi-tenant platform runs many customers' code
# in one process while keeping each customer's isolate private.

const config :Workerd.Config = (
  services = [
    (name = "isolate-a", worker = .isolateA),
    (name = "isolate-b", worker = .isolateB),
    (name = "isolate-c", worker = .isolateC),
    (name = "isolate-ts", worker = .isolateTs),
    (name = "isolate-bash", worker = .isolateBash),
    (name = "isolate-mcp-server", worker = .isolateMcpServer),
    (name = "isolate-mcp-client", worker = .isolateMcpClient),
    (name = "isolate-agent", worker = .isolateAgent),
    (name = "isolate-loader", worker = .isolateLoader),
    (name = "isolate-egress-proxy", worker = .isolateEgressProxy),
    # A hard blackhole: no allow entries means no fetch() through this
    # service can ever reach anywhere. Used as isolate-agent's globalOutbound
    # so a bare fetch() call in that isolate's own code -- a bug, or a
    # prompt-injected instruction trying to route around the two intended
    # exits -- fails outright instead of quietly reaching the real internet.
    # See docs/agent-credential-proxy-design.md and docs/ingress-egress-proxying.md.
    (name = "deny-all", network = (allow = [])),
  ],

  sockets = [
    ( name = "httpA", address = "*:8787", http = (), service = "isolate-a" ),
    ( name = "httpB", address = "*:8788", http = (), service = "isolate-b" ),
    ( name = "httpC", address = "*:8789", http = (), service = "isolate-c" ),
    ( name = "httpTs", address = "*:8790", http = (), service = "isolate-ts" ),
    ( name = "httpBash", address = "*:8791", http = (), service = "isolate-bash" ),
    ( name = "httpMcpServer", address = "*:8792", http = (), service = "isolate-mcp-server" ),
    ( name = "httpMcpClient", address = "*:8793", http = (), service = "isolate-mcp-client" ),
    ( name = "httpAgent", address = "*:8794", http = (), service = "isolate-agent" ),
    ( name = "httpLoader", address = "*:8795", http = (), service = "isolate-loader" ),
  ]
);

const isolateA :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "src/worker.js" ) ],
  compatibilityDate = "2025-01-01",
  bindings = [
    ( name = "NAME", text = "isolate-a" ),
    ( name = "SECRET", text = "tenant-a-secret-42" ),
  ],
);

const isolateB :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "src/worker.js" ) ],
  compatibilityDate = "2025-01-01",
  bindings = [
    ( name = "NAME", text = "isolate-b" ),
    ( name = "SECRET", text = "tenant-b-secret-99" ),
  ],
);

const isolateC :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "src/worker.js" ) ],
  compatibilityDate = "2025-01-01",
  bindings = [
    ( name = "NAME", text = "isolate-c" ),
    ( name = "SECRET", text = "tenant-c-secret-07" ),
  ],
);

# Same handler, written in TypeScript (src/worker.ts) and compiled to
# dist/worker.js by `npm run build` before workerd starts. Diff src/worker.js
# against src/worker.ts to see what the stronger typing buys you; the runtime
# behavior below is identical to isolate-a/b/c.
const isolateTs :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "dist/worker.js" ) ],
  compatibilityDate = "2025-01-01",
  bindings = [
    ( name = "NAME", text = "isolate-ts" ),
    ( name = "SECRET", text = "tenant-ts-secret-xy" ),
  ],
);

# A sandbox inside the sandbox: just-bash (github.com/vercel-labs/just-bash)
# simulates a full bash shell + virtual filesystem, running as plain JS inside
# this isolate. No bindings on purpose -- unlike isolate-a/b/c/ts this one
# isn't demonstrating tenant isolation, it's demonstrating that an isolate is
# just a JS sandbox that can host any JS program, including another sandbox.
#
# just-bash imports `node:zlib` for gzip/tar support; `nodejs_compat` below
# supplies workerd's built-in polyfill for it (verified: gzipSync/gunzipSync
# round-trip correctly under this flag).
#
# globalOutbound points at isolate-egress-proxy's DEFAULT entrypoint (no
# `entrypoint` field below -- that's what selects it). just-bash's own curl
# calls this isolate's global fetch() once network is enabled (see
# bash-worker.ts), and globalOutbound is what controls where that goes. See
# docs/agent-credential-proxy-design.md for why this is a different
# entrypoint than isolate-agent's, not just a different binding.
const isolateBash :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "dist/bash-worker.js" ) ],
  compatibilityDate = "2025-01-01",
  compatibilityFlags = ["nodejs_compat"],
  globalOutbound = "isolate-egress-proxy",
);

# Two more isolates: a real MCP server and a real MCP client, using the
# official @modelcontextprotocol/sdk, talking to EACH OTHER as separate
# isolates. isolate-mcp-client reaches isolate-mcp-server through a workerd
# *service binding* (the `service` binding below) rather than a real network
# socket -- no loopback fetch, no SSRF allowlisting needed for the
# isolate-to-isolate call itself. See docs/mcp-in-an-isolate.md.
#
# MCP_REFRESH_TOKEN here must match isolate-egress-proxy's binding of the
# same name below -- this isolate is the (mock) token issuer, the proxy is
# the client exchanging it for short-lived access tokens. See
# docs/agent-credential-proxy-design.md's "refresh-token exchange" section.
const isolateMcpServer :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "dist/mcp-server-worker.js" ) ],
  compatibilityDate = "2025-01-01",
  bindings = [
    ( name = "MCP_REFRESH_TOKEN", fromEnvironment = "MCP_REFRESH_TOKEN" ),
  ],
);

const isolateMcpClient :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "dist/mcp-client-worker.js" ) ],
  compatibilityDate = "2025-01-01",
  bindings = [
    ( name = "MCP_SERVER", service = "isolate-mcp-server" ),
  ],
);

# An agentic tool-calling loop: an LLM (Anthropic, via its OpenAI-compatible
# chat/completions endpoint) driving the isolate-mcp-server tools. Unlike
# earlier versions of this isolate, it holds NO credentials whatsoever --
# every outbound call (LLM and MCP alike) goes through the single EGRESS
# binding to isolate-egress-proxy's "trusted" entrypoint, which holds the
# real LLM_API_KEY and injects it. globalOutbound is a hard blackhole
# (deny-all) so a bare fetch() anywhere in this isolate's code has nowhere to
# go. See docs/agent-credential-proxy-design.md for the full design and
# docs/mcp-in-an-isolate.md for the MCP-over-service-binding background.
const isolateAgent :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "dist/agent-worker.js" ) ],
  compatibilityDate = "2025-01-01",
  globalOutbound = "deny-all",
  bindings = [
    ( name = "EGRESS", service = ( name = "isolate-egress-proxy", entrypoint = "trusted" ) ),
    ( name = "LLM_MODEL", fromEnvironment = "LLM_MODEL" ),
  ],
);

# The shared egress proxy: one isolate, reached two different ways by two
# different callers under two different trust levels. isolate-agent's EGRESS
# binding above targets the "trusted" entrypoint (a strict 2-host allow-list
# that injects a credential on match); isolate-bash's globalOutbound targets
# the DEFAULT entrypoint (an open-ended hostname allow-list that never
# injects anything). Both entrypoints are exported from the same
# src/egress-proxy-worker.ts -- `export default` is the default entrypoint,
# `export const trusted` is the named one, per workerd's modules-syntax
# multi-entrypoint support. This isolate's own globalOutbound is left at the
# workerd default ("internet") -- unlike isolate-agent and isolate-bash, THIS
# isolate is the one actually supposed to reach the real internet, on behalf
# of the other two. See docs/agent-credential-proxy-design.md for the full
# design, including why the entrypoint split (not just careful routing
# logic) is the actual security boundary here.
#
# MCP_REFRESH_TOKEN (not a static MCP access token) is exchanged, on demand
# and cached in memory, for a short-lived access token via
# isolate-mcp-server's POST /token -- see getMcpAccessToken() in
# src/egress-proxy-worker.ts.
const isolateEgressProxy :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "dist/egress-proxy-worker.js" ) ],
  compatibilityDate = "2025-01-01",
  bindings = [
    ( name = "LLM_API_KEY", fromEnvironment = "LLM_API_KEY" ),
    ( name = "MCP_REFRESH_TOKEN", fromEnvironment = "MCP_REFRESH_TOKEN" ),
    ( name = "MCP_SERVER", service = "isolate-mcp-server" ),
  ],
);

# isolate-loader: dynamic Worker loading. Unlike every isolate above, this
# one can compile and run brand-new JS code at REQUEST time -- see
# src/loader-worker.ts and the README's "No hot-adding isolates" callout.
# The `workerLoader` binding is what makes this possible: it's not just a
# function call, it's also an in-memory cache of already-loaded workers
# (keyed by the `id` below plus whatever name the code requests), so
# repeated loads of the same name reuse the same running isolate instead of
# recompiling. This is an experimental workerd feature -- it only works
# when `workerd serve` is run with `--experimental` (see package.json).
const isolateLoader :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "dist/loader-worker.js" ) ],
  compatibilityDate = "2025-01-01",
  bindings = [
    ( name = "LOADER", workerLoader = ( id = "isolate-loader-cache" ) ),
  ],
);
