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
  ],

  sockets = [
    ( name = "httpA", address = "*:8787", http = (), service = "isolate-a" ),
    ( name = "httpB", address = "*:8788", http = (), service = "isolate-b" ),
    ( name = "httpC", address = "*:8789", http = (), service = "isolate-c" ),
    ( name = "httpTs", address = "*:8790", http = (), service = "isolate-ts" ),
    ( name = "httpBash", address = "*:8791", http = (), service = "isolate-bash" ),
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
