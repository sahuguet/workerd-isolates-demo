// An MCP client running inside a workerd isolate, talking to isolate-mcp-server
// -- a *different* isolate -- entirely through a workerd service binding
// (env.MCP_SERVER), not a real network socket. No loopback fetch, no SSRF
// allowlisting needed for the isolate-to-isolate call itself; that's what
// service bindings are for. See docs/mcp-in-an-isolate.md.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";

export interface Env {
  MCP_SERVER: Fetcher;
}

// A fresh Client + transport per request, same reasoning as the server's
// fresh-transport-per-request: MCP sessions aren't meant to be multiplexed
// across unrelated HTTP requests to this worker.
async function withClient<T>(env: Env, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client(
    { name: "isolate-mcp-client", version: "1.0.0" },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  const transport = new StreamableHTTPClientTransport(new URL("http://isolate-mcp-server/mcp"), {
    fetch: (input, init) => env.MCP_SERVER.fetch(input, init),
  });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/call") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ error: "expected a JSON body" }, 400);
      }
      const { name, arguments: args } = body as { name?: unknown; arguments?: unknown };
      if (typeof name !== "string") {
        return json({ error: 'expected JSON body { "name": "<tool name>", "arguments": {...} }' }, 400);
      }
      const result = await withClient(env, (client) =>
        client.callTool({ name, arguments: (args as Record<string, unknown>) ?? {} }),
      );
      return json(result);
    }

    const tools = await withClient(env, (client) => client.listTools());
    return json({
      isolate: "isolate-mcp-client",
      description: "MCP client calling isolate-mcp-server over a workerd service binding",
      tools: tools.tools.map((t) => ({ name: t.name, description: t.description })),
      routes: {
        "GET /": "this message, plus a live tools/list against isolate-mcp-server",
        'POST /call': 'body: { "name": "<tool name>", "arguments": {...} } -> tool result',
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
