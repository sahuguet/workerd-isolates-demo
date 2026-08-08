// An agentic tool-calling loop running inside a workerd isolate: calls an
// LLM (Anthropic, via its OpenAI-compatible chat/completions endpoint --
// requested explicitly so this stays a plain `fetch()` call, no SDK to
// bundle), hands it the tools discovered from isolate-mcp-server (over the
// same service binding isolate-mcp-client uses), executes whichever tools
// the model calls, and feeds results back until the model stops calling
// tools or a turn cap is hit. See docs/mcp-in-an-isolate.md for the
// background on why isolate-to-isolate calls use a service binding rather
// than a real network hop.
//
// The API key is never written to config.capnp (which is committed to a
// public repo) -- it's sourced from a real process environment variable via
// workerd's `fromEnvironment` binding. Run with:
//   LLM_API_KEY=sk-ant-... npm start
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";

export interface Env {
  MCP_SERVER: Fetcher;
  LLM_API_KEY: string | null;
  LLM_BASE_URL: string | null;
  LLM_MODEL: string | null;
}

const DEFAULT_BASE_URL = "https://api.anthropic.com/v1/";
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
  const transport = new StreamableHTTPClientTransport(new URL("http://isolate-mcp-server/mcp"), {
    fetch: (input, init) => env.MCP_SERVER.fetch(input, init),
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
    fetch: (input, init) => env.MCP_SERVER.fetch(input, init),
  });
  await client.connect(transport);
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  return result;
}

async function callLlm(env: Env, messages: ChatMessage[], tools: unknown[]): Promise<ChatCompletionResponse> {
  const baseUrl = env.LLM_BASE_URL ?? DEFAULT_BASE_URL;
  const url = new URL("chat/completions", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.LLM_API_KEY}`,
    },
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
      if (!env.LLM_API_KEY) {
        return json({ error: "LLM_API_KEY is not set -- start workerd with LLM_API_KEY=sk-ant-... in the environment" }, 500);
      }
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
      description: "Agentic tool-calling loop: LLM (OpenAI-compatible) + MCP tools, both over service bindings",
      llmConfigured: env.LLM_API_KEY !== null,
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
