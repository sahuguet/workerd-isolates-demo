# Isolates demo (workerd)

A minimal, runnable demo of what a **V8 isolate** actually buys you, using
[`workerd`](https://github.com/cloudflare/workerd) — the open-source runtime
that powers Cloudflare Workers.

## The idea

An isolate is a lightweight V8 sandbox: its own heap, its own global scope,
its own set of bindings — but *not* its own OS process, thread, or VM. A
single `workerd` process can host thousands of isolates. This demo runs
**five isolates in one `workerd` process**: `isolate-a`, `isolate-b`, and
`isolate-c` all serve the exact same `src/worker.js` source, differing only
in the bindings (`NAME`, `SECRET`) injected at startup — the same way a
multi-tenant platform runs many customers' code in one process while keeping
each customer's isolate private. `isolate-ts` runs the same logic compiled
from `src/worker.ts`, so you can diff the two source files to see what
TypeScript's compile-time checking buys you, with identical runtime behavior.
`isolate-bash` runs [`just-bash`](https://github.com/vercel-labs/just-bash) —
a simulated bash shell over a virtual, in-memory filesystem — showing that an
isolate can host any JS program, including a whole other sandbox nested
inside it.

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

## Layout

```
config.capnp       workerd config: 5 services, 5 ports
src/worker.js      JS source, loaded into isolate-a/b/c
src/worker.ts      TypeScript twin of worker.js, loaded into isolate-ts (via dist/worker.js)
src/bash-worker.ts just-bash wrapper, loaded into isolate-bash (via dist/bash-worker.js)
tsconfig.json      strict TS config for worker.ts, typed against @cloudflare/workers-types
tsconfig.bash.json type-check-only config for bash-worker.ts (esbuild does the actual bundling)
dist/              build output -- generated, not committed
demo.sh            starts workerd, exercises all five isolates, tears down
```

## Run it

```sh
npm install       # fetches the workerd binary + TypeScript + just-bash + esbuild via npm
npm run demo       # builds, starts workerd, runs the walkthrough, shuts down
```

Or drive it manually:

```sh
npm start          # builds, then `workerd serve` -- serves until Ctrl-C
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
```

`npm run build` compiles `src/worker.ts` → `dist/worker.js` (`tsc`) and
bundles `src/bash-worker.ts` + `just-bash` → `dist/bash-worker.js` (`esbuild`,
since it has npm dependencies that need to be inlined into one self-contained
module for workerd to load).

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
- **`curl`/`wget` are off by default here too, and need a manual workaround
  to use.** Network commands aren't even registered unless you pass `network`
  or `fetch` to `Bash()` — with neither, `curl` is `command not found` (exit
  127), which is what this demo currently does. If you *do* enable it (e.g.
  `network: { allowedUrlPrefixes: ["https://example.com"] } }`), it still
  fails with `Network access denied: DNS resolution failed for private IP
  check` — `just-bash`'s SSRF-protection layer wants to do a real DNS lookup
  to pin the connection against DNS-rebinding attacks, and its own source
  ([`dns-pin.ts`](https://github.com/vercel-labs/just-bash/blob/main/packages/just-bash/src/network/dns-pin.ts))
  notes that "edge runtimes that cannot construct this owner fail closed when
  private-range denial is enabled." Passing `denyPrivateRanges: false`
  explicitly fixes it — verified a real `curl https://example.com` returning
  actual HTML over real network egress from inside the isolate. Not wired
  into `bash-worker.ts`, since turning on real outbound network access from a
  sandbox is a deliberate security decision, not a default to flip silently.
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

## Requirements

- Node.js (to run `npm install` / fetch the `workerd` binary)
- `curl`, `bash`, `lsof` (used by `demo.sh`)
- `jq` optional, for pretty-printed output in `demo.sh`
