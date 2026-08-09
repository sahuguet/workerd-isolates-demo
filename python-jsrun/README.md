# jsrun isolate demo (Python)

A companion to the `workerd` demo one directory up — same isolation
properties, but from Python, using [`jsrun`](https://github.com/imfing/jsrun)
(V8 via Deno's `deno_core` Rust crate, bridged with PyO3) instead of
`workerd`.

The point of putting this next to the `workerd` demo: `workerd`'s isolates
are entries in a static `config.capnp` file, loaded once at process startup
(see the root [README](../README.md)'s "No hot-adding isolates" callout).
`jsrun` takes the opposite approach — an isolate (`Runtime`) is a plain
Python object you create and dispose of in code, no config file, no
restart, no ports. `demo.py` exercises that directly.

## What it shows

1. **State isolation** — three `Runtime()`s running identical code, each
   with its own `requestCount` and secret, mirroring `isolate-a/b/c` in the
   `workerd` demo.
2. **Programmatic add/remove** — spins up three more isolates on the fly and
   disposes them, from inside a running process. This is the thing `workerd`
   can't do without editing `config.capnp` and restarting.
3. **Fault isolation, with two different recovery outcomes** — a runaway
   script killed by a `timeout` leaves the isolate alive and reusable
   afterward; a script killed by exceeding its `max_heap_size` leaves the
   isolate permanently dead (`RuntimeTerminated` on every subsequent call) —
   verified live, not assumed. Either way, an unrelated isolate never
   notices.
4. **Binding isolation** — a Python function bound into one isolate
   (`bind_function`) is invisible to every other isolate.

## Run it

```sh
cd python-jsrun
uv run python demo.py
```

`uv` resolves and installs `jsrun` (a prebuilt wheel, no Rust toolchain
needed) into an isolated `.venv` on first run. Requires Python 3.10+, which
`uv` will fetch itself if the system Python is older (this demo was
developed and tested against Python 3.12 via `uv`, since this project's
Node/`workerd` side sits next to a Python 3.9 system install).

## A real caveat found while testing this

`jsrun` is pitched for running LLM-generated code in a memory/time-limited
sandbox. Time limits are enforced cleanly and recoverably. Memory limits are
too, **as long as `max_heap_size` is set high enough that V8 can actually
finish booting the isolate** — a limit set too low (tested: 1 MiB) doesn't
raise a catchable Python exception, it crashes the entire host process with
a native V8 `Fatal JavaScript out of memory` abort, before your script ever
runs. 10 MiB (the value used in `jsrun`'s own README example, and in
`demo.py`) works fine. Worth tuning conservatively and testing directly
rather than pushing the limit as low as it'll go.
