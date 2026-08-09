// isolate-loader: dynamic Worker loading via the `workerLoader` binding.
//
// Every other isolate in this project is a static entry in config.capnp,
// loaded once when `workerd` starts (see the README's "No hot-adding
// isolates" callout). This isolate is the exception: it holds a
// `WorkerLoader` binding, which lets it compile and run brand-new JS code
// supplied AT RUNTIME -- no config.capnp entry, no restart, from inside a
// running process.
//
// This is an experimental, workerd-only API (must run `workerd serve
// --experimental` -- see package.json's `start`/`demo` scripts). Treat it as
// real-but-unstable: it works today, but the schema itself warns it "may
// change or go away in the future."
export interface Env {
  LOADER: WorkerLoader;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/load") {
      const name = url.searchParams.get("name");
      if (!name) {
        return json({ error: "expected ?name=<worker name> (and, optionally, &greeting=...)" }, 400);
      }
      const greeting = url.searchParams.get("greeting") ?? "hello";

      // env.LOADER.get(name, getCode) is a cache lookup keyed on `name`:
      // the first call for a given name compiles and boots a fresh isolate
      // from `getCode()`; every subsequent call with the SAME name reuses
      // that already-running isolate (and its state) without calling
      // getCode() again. A different `name` gets a genuinely separate
      // isolate with its own module-level state -- verified by the
      // per-isolate `callCount` below going 1, 2, 3... independently per
      // name.
      const stub = env.LOADER.get(name, () => ({
        compatibilityDate: "2025-01-01",
        mainModule: "main.js",
        modules: {
          "main.js": `
            // Date.now()/new Date() at MODULE scope would see a frozen clock
            // (a V8 Spectre mitigation -- same gotcha documented in
            // src/worker.ts) so bootedAt is captured lazily on first request
            // instead, same fix as the rest of this project.
            let callCount = 0;
            let bootedAt;
            export default {
              async fetch(request) {
                if (bootedAt === undefined) bootedAt = new Date().toISOString();
                callCount++;
                return new Response(JSON.stringify({
                  loadedName: ${JSON.stringify(name)},
                  greeting: ${JSON.stringify(greeting)},
                  bootedAt,
                  callCount,
                }), { headers: { "content-type": "application/json" } });
              }
            };
          `,
        },
      }));

      const entrypoint = stub.getEntrypoint();
      return entrypoint.fetch(request);
    }

    return json({
      isolate: "isolate-loader",
      description: "Loads brand-new Worker code at request time via env.LOADER -- no config.capnp entry needed.",
      routes: {
        "GET /load?name=<id>&greeting=<text>":
          "load (or reuse, if <id> was already loaded) a dynamically-defined isolate and call it",
      },
    });
  },
} satisfies ExportedHandler<Env>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json" },
  });
}
