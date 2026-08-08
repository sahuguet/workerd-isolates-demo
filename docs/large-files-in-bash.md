# Handling larger files in isolate-bash

`isolate-bash` (see [`src/bash-worker.ts`](../src/bash-worker.ts)) puts a
whole simulated shell + filesystem inside one V8 isolate. That filesystem is
entirely in-memory, and one of its execution limits was already tuned once
(to fix `gzip`/`gunzip` — see the README's "known limitations" section). This
note is about what happens when the file you're moving through it is large,
verified empirically against the running isolate rather than assumed from
docs.

## Three separate ceilings, and they don't move together

### 1. `/exec` (the shell interpreter) enforces `executionLimits.maxOutputSize`

`bash-worker.ts` currently sets this to 32 MiB, down from `just-bash`'s
256 MiB default, specifically to stay under workerd's `node:zlib` polyfill's
128 MiB `maxOutputLength` cap (see the README). That number governs *all*
output that flows through the interpreter, not just gzip.

Verified:

```sh
# wc -c doesn't emit the file content -- fine on a 40MB file
curl -X POST localhost:8791/exec -H 'content-type: application/json' \
  -d '{"cmd":"wc -c big.txt"}'
# -> exitCode 0

# cat pipes the full 40MB through stdout -- hits the 32MB cap
curl -X POST localhost:8791/exec -H 'content-type: application/json' \
  -d '{"cmd":"cat big.txt | wc -c"}'
# -> stderr: "bash: cat: output size limit exceeded (33554432 bytes)", exitCode 126
```

### 2. `/file` (direct `readFile`/`writeFile`) bypasses that limit entirely

`Bash.readFile()`/`Bash.writeFile()` are plain filesystem methods, not
interpreter commands — they don't go through the execution-limit accounting
that `exec()` does at all.

Verified:

```sh
curl -X PUT "localhost:8791/file?path=/home/user/big.txt" --data-binary @big40mb.txt
# -> { "ok": true, "path": "/home/user/big.txt" }, HTTP 200, no size complaint
```

A 40 MB file written via `PUT /file` landed with no issue, well above the
32 MiB `/exec` ceiling.

### 3. The isolate's own memory is the ceiling underneath both of those

`just-bash`'s default filesystem (`InMemoryFs`) holds every byte as JS-heap
objects — there's no disk behind it. Whichever API you use, the isolate's own
memory budget is the real limit eventually. We measured this isolate's RSS at
roughly 30–90 MB under light load in earlier testing; real Cloudflare Workers
isolates cap around 128 MB in production. Neither `executionLimits` nor which
endpoint you use changes that ceiling — they just decide how soon you hit it.

## Options, in order of "already works" to "needs more digging"

**1. Route large payloads through `/file`, not `/exec`.** No code changes
needed — this already works today, verified above. Use `/exec` for commands
that don't need to move the whole file through stdout (`wc`, `grep -c`,
`mv`, `mkdir`, ...), and `PUT`/`GET /file` for getting the bytes in and out.
This covers most realistic "upload a file, do something to it, download the
result" workflows without touching the 32 MiB interpreter cap at all.

**2. Raise `executionLimits.maxOutputSize` if you need large output *through
the shell itself* (e.g. `cat`, pipelines).** Possible, but two caveats:
it's one setting for the whole `Bash` instance's lifetime, not overridable
per `exec()` call (`ExecOptions` has no per-call limits override); and
workerd's `node:zlib` polyfill hard-caps at 128 MiB regardless of what you
set here, so raising it back above 128 MiB re-breaks `gzip`/`gunzip` the same
way it was broken before this fix. If you need both "large `cat` output" and
"working gzip," you'd need two `Bash` instances with different limits, or
accept the tradeoff.

**3. For files in the hundreds of MB, don't put them in the virtual FS at
all.** The isolate's memory budget is the real ceiling no matter which knob
you tune. The right architecture at that size is treating the isolate as a
processing layer over external storage (R2, KV, a URL fetched with `curl`
once network access is enabled) rather than trying to hold the whole file in
`InMemoryFs`.

**4. Unverified: `LazyFileEntry`/`LazyFileProvider`.** `just-bash` exports
these types from `fs/interface.d.ts`, and they look like they're meant for
on-demand/streaming file content instead of eager in-memory loading. Whether
they actually avoid the isolate memory ceiling (vs. just deferring it) hasn't
been tested against a running isolate yet — worth investigating if option 3
becomes a real need.
