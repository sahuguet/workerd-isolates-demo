// An agentic tool-calling loop running inside a workerd isolate: calls an
// LLM (Anthropic, via its OpenAI-compatible chat/completions endpoint --
// requested explicitly so this stays a plain `fetch()` call, no SDK to
// bundle), hands it the tools discovered from isolate-mcp-server, executes
// whichever tools the model calls, and feeds results back until the model
// stops calling tools or a turn cap is hit.
//
// This isolate holds NO credentials at all -- not the LLM API key, not any
// MCP backend auth. Every outbound call (LLM and MCP alike) goes through the
// single EGRESS binding to isolate-egress-proxy's "trusted" entrypoint,
// which holds the real credentials and injects them. See
// docs/agent-credential-proxy-design.md for the full design and why this is
// enforced structurally (no binding to leak, plus globalOutbound = deny-all
// in config.capnp) rather than just by convention.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";

export interface Env {
  EGRESS: Fetcher;
  LLM_MODEL: string | null;
}

// Not secrets -- just the destination this isolate asks the proxy to reach.
// The proxy is what decides whether to actually honor that request and what
// credential (if any) to attach.
const LLM_URL = "https://api.anthropic.com/v1/chat/completions";
const DEFAULT_MODEL = "claude-opus-5";
const MAX_TURNS = 8;

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface ChatCompletionResponse {
  choices: { message: ChatMessage; finish_reason: string }[];
  error?: { message: string };
}

async function listMcpTools(env: Env) {
  const client = new Client(
    { name: "isolate-agent", version: "1.0.0" },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  // The URL here is a sentinel the egress proxy's "trusted" entrypoint
  // matches on -- it's never resolved as a real DNS name, since env.EGRESS
  // intercepts the fetch before it would need to be.
  const transport = new StreamableHTTPClientTransport(new URL("http://isolate-mcp-server/mcp"), {
    fetch: (input, init) => env.EGRESS.fetch(input, init),
  });
  await client.connect(transport);
  const tools = await client.listTools();
  await client.close();
  return tools.tools;
}

async function callMcpTool(env: Env, name: string, args: Record<string, unknown>) {
  const client = new Client(
    { name: "isolate-agent", version: "1.0.0" },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  const transport = new StreamableHTTPClientTransport(new URL("http://isolate-mcp-server/mcp"), {
    fetch: (input, init) => env.EGRESS.fetch(input, init),
  });
  await client.connect(transport);
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  return result;
}

async function callLlm(env: Env, messages: ChatMessage[], tools: unknown[]): Promise<ChatCompletionResponse> {
  // No Authorization header -- this isolate has no credential to put in one.
  // env.EGRESS's "trusted" entrypoint recognizes api.anthropic.com and
  // injects the real key; every other host it rejects outright.
  const response = await env.EGRESS.fetch(LLM_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: env.LLM_MODEL ?? DEFAULT_MODEL,
      messages,
      tools,
      tool_choice: "auto",
    }),
  });
  const body = (await response.json()) as ChatCompletionResponse;
  if (!response.ok) {
    throw new Error(`LLM request failed (${response.status}): ${body.error?.message ?? JSON.stringify(body)}`);
  }
  return body;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/run") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ error: "expected a JSON body" }, 400);
      }
      const prompt = (body as { prompt?: unknown })?.prompt;
      if (typeof prompt !== "string" || prompt.length === 0) {
        return json({ error: 'expected JSON body { "prompt": "<question>" }' }, 400);
      }

      const mcpTools = await listMcpTools(env);
      const tools = mcpTools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.inputSchema },
      }));

      const messages: ChatMessage[] = [{ role: "user", content: prompt }];
      let turns = 0;

      while (turns < MAX_TURNS) {
        turns++;
        const completion = await callLlm(env, messages, tools);
        const message = completion.choices[0]?.message;
        if (!message) {
          return json({ error: "LLM returned no choices", turns, transcript: messages }, 502);
        }
        messages.push(message);

        if (!message.tool_calls || message.tool_calls.length === 0) {
          return json({ finalAnswer: message.content, turns, transcript: messages });
        }

        for (const call of message.tool_calls) {
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(call.function.arguments || "{}");
          } catch {
            // leave args empty; the tool call below will surface the bad input
          }
          const result = await callMcpTool(env, call.function.name, args);
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: JSON.stringify(result.content),
          });
        }
      }

      return json({ error: `stopped after ${MAX_TURNS} turns without a final answer`, transcript: messages }, 500);
    }

    return json({
      isolate: "isolate-agent",
      description:
        "Agentic tool-calling loop: LLM + MCP tools, both reached only through isolate-egress-proxy. " +
        "This isolate holds no credentials, so it cannot report whether the LLM key is configured -- " +
        "see docs/agent-credential-proxy-design.md.",
      routes: {
        "POST /run": 'body: { "prompt": "<question>" } -> { finalAnswer, turns, transcript }',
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
