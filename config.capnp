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
const isolateBash :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "dist/bash-worker.js" ) ],
  compatibilityDate = "2025-01-01",
  compatibilityFlags = ["nodejs_compat"],
);

# Two more isolates: a real MCP server and a real MCP client, using the
# official @modelcontextprotocol/sdk, talking to EACH OTHER as separate
# isolates. isolate-mcp-client reaches isolate-mcp-server through a workerd
# *service binding* (the `service` binding below) rather than a real network
# socket -- no loopback fetch, no SSRF allowlisting needed for the
# isolate-to-isolate call itself. See docs/mcp-in-an-isolate.md.
const isolateMcpServer :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "dist/mcp-server-worker.js" ) ],
  compatibilityDate = "2025-01-01",
);

const isolateMcpClient :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "dist/mcp-client-worker.js" ) ],
  compatibilityDate = "2025-01-01",
  bindings = [
    ( name = "MCP_SERVER", service = "isolate-mcp-server" ),
  ],
);

# An agentic tool-calling loop: an LLM (Anthropic, via its OpenAI-compatible
# chat/completions endpoint, plain fetch()) driving the isolate-mcp-server
# tools over the same service-binding pattern as isolate-mcp-client. The API
# key is read from a real process environment variable via `fromEnvironment`
# -- never written here, so it never lands in this file's git history. Run
# with `LLM_API_KEY=sk-ant-... npm start`; LLM_BASE_URL/LLM_MODEL are
# optional overrides (see src/agent-worker.ts for the defaults). See
# docs/mcp-in-an-isolate.md.
const isolateAgent :Workerd.Worker = (
  modules = [ ( name = "worker.js", esModule = embed "dist/agent-worker.js" ) ],
  compatibilityDate = "2025-01-01",
  bindings = [
    ( name = "MCP_SERVER", service = "isolate-mcp-server" ),
    ( name = "LLM_API_KEY", fromEnvironment = "LLM_API_KEY" ),
    ( name = "LLM_BASE_URL", fromEnvironment = "LLM_BASE_URL" ),
    ( name = "LLM_MODEL", fromEnvironment = "LLM_MODEL" ),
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
