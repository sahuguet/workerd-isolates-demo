// A fifth isolate: a sandbox *inside* the sandbox. `just-bash` (Vercel Labs)
// simulates a full bash shell over a virtual, in-memory filesystem -- no real
// process spawning, no real disk access, nothing here can touch the host.
// Running it inside a workerd isolate stacks two independent security
// boundaries: V8's isolate boundary (this worker can't see other isolates or
// the host) and just-bash's own simulation boundary (the shell it runs can't
// see the real filesystem or spawn real processes, even in principle).
//
// python3 and js-exec are opt-in in just-bash and left OFF here -- they pull
// in CPython/QuickJS-over-Wasm and expand the security surface.
//
// Network access (curl/wget) IS on, as of docs/agent-credential-proxy-design.md:
// this isolate's globalOutbound (config.capnp) points at isolate-egress-proxy's
// default entrypoint, which applies its own hostname allow-list and never
// injects any credential. `denyPrivateRanges: false` below is required --
// just-bash's browser build can't do the real DNS-pinning check it wants for
// SSRF protection when that flag is left at its default, and fails closed
// (see the README's isolate-bash notes). allowedUrlPrefixes here is a SECOND,
// independent allow-list on top of the proxy's -- deliberate duplication, not
// redundancy: neither gate depends on the other being configured correctly.
import { Bash } from "just-bash/browser";

// The Bash instance -- and the virtual filesystem hanging off it -- lives at
// module scope, so it persists across requests for as long as THIS isolate
// stays warm. Same caveat as any module-level state in this demo: treat it as
// a cache, not a source of truth. If the isolate is evicted/restarted, the
// filesystem resets to a fresh /home/user. There's also no per-request
// locking here, so two /exec calls racing against each other on the same
// isolate (e.g. both doing `cd`) can interleave -- fine for a demo, not what
// you'd ship for anything that needs real concurrency control.
let bash: Bash | undefined;

function getBash(): Bash {
  if (!bash) {
    bash = new Bash({
      cwd: "/home/user",
      // just-bash's "normal" profile allows up to 256 MiB of command output
      // (see limits.ts), but workerd's nodejs_compat node:zlib polyfill caps
      // gzip/gunzip's maxOutputLength at 128 MiB -- so the default profile
      // makes every gzip/gunzip call fail validation, even on tiny input.
      // Capping well under that ceiling here fixes it.
      executionLimits: { maxOutputSize: 32 * 1024 * 1024 },
      network: {
        allowedUrlPrefixes: ["https://example.com"],
        allowedMethods: ["GET", "HEAD"],
        denyPrivateRanges: false,
      },
    });
  }
  return bash;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const b = getBash();

    if (request.method === "POST" && url.pathname === "/exec") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ error: "expected a JSON body" }, 400);
      }
      const cmd = (body as { cmd?: unknown })?.cmd;
      if (typeof cmd !== "string" || cmd.length === 0) {
        return json({ error: 'expected JSON body { "cmd": "<bash command>" }' }, 400);
      }
      const { stdout, stderr, exitCode } = await b.exec(cmd);
      return json({ cwd: b.getCwd(), stdout, stderr, exitCode });
    }

    if (url.pathname === "/file") {
      const path = url.searchParams.get("path");
      if (!path) return json({ error: "expected ?path=<absolute path>" }, 400);

      if (request.method === "GET") {
        try {
          const content = await b.readFile(path);
          return new Response(content, { headers: { "content-type": "text/plain" } });
        } catch (err) {
          return json({ error: String(err) }, 404);
        }
      }

      if (request.method === "PUT") {
        const content = await request.text();
        await b.writeFile(path, content);
        return json({ ok: true, path });
      }
    }

    return json({
      isolate: "isolate-bash",
      description: "just-bash running inside a workerd isolate",
      cwd: b.getCwd(),
      routes: {
        "POST /exec": 'body: { "cmd": "<bash command>" } -> { cwd, stdout, stderr, exitCode }',
        "GET /file?path=<path>": "read a file from the virtual filesystem",
        "PUT /file?path=<path>": "write the request body to a file in the virtual filesystem",
      },
    });
  },
} satisfies ExportedHandler;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json" },
  });
}
