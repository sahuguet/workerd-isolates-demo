// TypeScript twin of worker.js -- same behavior, same JSON shape, run side by
// side as "isolate-ts" (see config.capnp) so you can diff the two source files
// directly. This one gets compile-time checking of Env, the fetch handler
// signature, and the runtime globals (via @cloudflare/workers-types), instead
// of JS's structural "hope it's shaped right."

export interface Env {
  NAME: string;
  SECRET: string;
}

// Module-level state lives for as long as THIS isolate stays warm. It is never
// shared with the other isolates, and it is never shared across a full isolate
// restart (see /crash below).
let requestCount = 0;
let bootId: string | undefined;   // assigned lazily -- crypto/random calls aren't allowed at module scope
let bootTime: number | undefined; // same for Date.now(): module scope sees a frozen clock (Spectre mitigation)

export default {
  async fetch(request, env, ctx): Promise<Response> {
    if (bootId === undefined) {
      bootId = crypto.randomUUID();
      bootTime = Date.now();
    }
    const url = new URL(request.url);
    requestCount++;

    if (url.pathname === "/crash") {
      // Throwing here only fails THIS request (workerd returns a 500). The other
      // isolates (running in the same workerd process, on other ports) are
      // completely unaffected -- and so is this isolate's own state: bootId and
      // requestCount survive the crash, because the isolate itself isn't torn
      // down, only the one in-flight request is. Compare curling this endpoint
      // vs. the others right after.
      throw new Error(`${env.NAME}: intentionally crashed at request #${requestCount}`);
    }

    if (url.pathname === "/spin") {
      // Cheap CPU-bound work, useful for the concurrency demo: fire this at
      // several isolates at once and watch them make progress independently.
      const start = performance.now();
      let x = 0;
      for (let i = 0; i < 5_000_000; i++) x += Math.sqrt(i);
      const ms = performance.now() - start;
      return json({ isolate: env.NAME, work: "spin", tookMs: ms.toFixed(2) });
    }

    return json({
      isolate: env.NAME,
      secret: env.SECRET,        // per-isolate binding, never visible to the other isolates
      bootId,                    // stable while this isolate is alive; changes after /crash
      isolateUptimeMs: Date.now() - bootTime!,
      requestCount,               // private counter -- proves state isn't shared across isolates
      path: url.pathname,
      timestamp: new Date().toISOString(),
    });
  },
} satisfies ExportedHandler<Env>;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body, null, 2), {
    headers: { "content-type": "application/json" },
  });
}
