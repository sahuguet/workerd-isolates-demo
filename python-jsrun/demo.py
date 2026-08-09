"""jsrun demo: the same isolation properties as the workerd demo one level up,
but from Python, with isolates as objects you create/destroy in code instead
of entries in a static config file.

See ../README.md's "No hot-adding isolates" callout for why this file exists:
workerd's config.capnp is loaded once at startup, so adding/removing an
isolate there means editing a file and restarting the whole process. jsrun
(github.com/imfing/jsrun) wraps V8 via Deno's `deno_core` Rust crate and
exposes the isolate as a first-class Python object (`Runtime`), so all of
this runs in one Python process with no restart, no config file, no ports.

Run with: uv run python demo.py
"""

import asyncio

from jsrun import Runtime, RuntimeConfig


def section(title: str) -> None:
    print(f"\n## {title}")


def main() -> None:
    section("1. State isolation -- create three isolates, same code, private state")
    # Mirrors isolate-a/b/c in the workerd demo: identical script, independent
    # in-memory state, because each Runtime() is a genuinely separate V8 isolate.
    runtimes = {}
    for name, secret in [("isolate-a", "tenant-a-secret-42"), ("isolate-b", "tenant-b-secret-99"), ("isolate-c", "tenant-c-secret-07")]:
        r = Runtime()
        r.bind_function("get_secret", lambda s=secret: s)
        r.eval("globalThis.requestCount = 0;")
        runtimes[name] = r

    for name in ["isolate-a", "isolate-a", "isolate-b", "isolate-c"]:
        r = runtimes[name]
        count = r.eval("++globalThis.requestCount")
        secret = r.eval("get_secret()")
        print(f"{name}: requestCount={count} secret={secret}")

    section("2. Programmatic add/remove -- the thing workerd can't do without a restart")
    # No config file, no process restart: just create and dispose Runtime()
    # objects at will, from a running Python process.
    print("spinning up 3 more isolates on the fly...")
    extra = [Runtime() for _ in range(3)]
    for i, r in enumerate(extra):
        r.eval(f"globalThis.id = {i}")
        print(f"  extra isolate {i}: id={r.eval('id')}")
    print("disposing them...")
    for r in extra:
        r.close()
    print(f"disposed. isolate-a/b/c from section 1 are still alive and warm: "
          f"isolate-a requestCount={runtimes['isolate-a'].eval('requestCount')}")

    section("3. Fault isolation -- but with two different recovery outcomes")
    # A crash in one workerd isolate (see /crash in the main demo) only fails
    # that one request; the isolate survives with its state intact. jsrun
    # draws the same "only this isolate is affected" line, but split into two
    # distinct outcomes depending on WHAT killed the runtime:
    with_timeout = Runtime()
    with_timeout.eval("globalThis.tag = 'timeout-runtime'")

    async def run_timeout_case() -> None:
        try:
            await with_timeout.eval_async("while(true) {}", timeout=1.0)
        except Exception as e:
            print(f"timeout case: {type(e).__name__}: {e}")
        # Unlike a heap-limit kill, a timeout leaves the runtime alive and reusable.
        print(f"  still usable after timeout? tag={with_timeout.eval('tag')} "
              f"(runtime survived, state intact)")

    asyncio.run(run_timeout_case())

    heap_limited = Runtime(RuntimeConfig(max_heap_size=10 * 1024 * 1024))
    try:
        heap_limited.eval(
            "let a=[]; for(let i=0;i<50_000_000;i++){a.push('x'.repeat(100));}; a.length"
        )
    except Exception as e:
        print(f"heap-limit case: {type(e).__name__}: {e}")
    try:
        heap_limited.eval("1+1")
        print("  still usable after heap limit? yes (unexpected)")
    except Exception as e:
        print(f"  still usable after heap limit? no -- {type(e).__name__}: {e} "
              f"(runtime is dead, must create a fresh one)")

    print(f"\nmeanwhile isolate-b (unrelated) never noticed: "
          f"requestCount={runtimes['isolate-b'].eval('requestCount')}")

    section("4. Binding isolation -- Python functions bound into one isolate stay there")
    runtimes["isolate-a"].bind_function("only_in_a", lambda: "visible only in isolate-a")
    print("isolate-a can call its own binding:", runtimes["isolate-a"].eval("only_in_a()"))
    try:
        runtimes["isolate-b"].eval("only_in_a()")
        print("isolate-b could call it too (unexpected)")
    except Exception as e:
        print(f"isolate-b cannot see isolate-a's binding (expected): {type(e).__name__}: {e}")

    for r in runtimes.values():
        r.close()
    with_timeout.close()
    # heap_limited is already dead; closing a dead runtime should still be safe
    heap_limited.close()

    print("\n== done ==")


if __name__ == "__main__":
    main()
