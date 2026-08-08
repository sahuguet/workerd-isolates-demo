# Running MCP (and agentic tool-calling) inside a workerd isolate

This started as a question: could an agentic loop -- an LLM call, a tool-use
loop, and MCP for tools -- run inside a `workerd` isolate the way `just-bash`
does? Filesystem/sandboxing questions were set aside deliberately; this is
about the agent/tool-calling side specifically. Everything below was verified
against a running isolate, not assumed from docs.

## The short answer

- **LLM calls, the agent loop itself, and any HTTP or Streamable-HTTP MCP
  server**: yes, and it's now a real part of this project (`isolate-mcp-server`
  / `isolate-mcp-client` / `isolate-agent`, ports 8792/8793/8794) -- including
  an actual end-to-end run: an LLM decides to call a tool, the tool makes its
  own real outbound `fetch()`, the result goes back to the LLM.
- **stdio-based MCP servers**: no, and this isn't fixable. They require
  spawning a child process (`cross-spawn` in the official SDK), and isolates
  categorically cannot spawn OS processes -- there is no such capability to
  polyfill, unlike the `node:zlib`-style gaps elsewhere in this project. A lot
  of the MCP ecosystem (typical `npx @modelcontextprotocol/server-*` packages)
  is stdio-only. If a tool you want only ships that way, it has to run
  somewhere else and be exposed over HTTP -- it can't run inside the isolate
  itself.

## What's actually in this project

`isolate-mcp-server` ([`src/mcp-server-worker.ts`](../src/mcp-server-worker.ts))
is a real MCP server, built with the official `@modelcontextprotocol/sdk`,
registering two tools: `add` (pure computation) and `get_weather` (real live
data from [Open-Meteo](https://open-meteo.com) -- geocodes a place name, then
fetches current conditions, no API key needed). `isolate-mcp-client`
([`src/mcp-client-worker.ts`](../src/mcp-client-worker.ts)) is a real MCP
client, same SDK, that does a full handshake (`initialize` → `tools/list` →
`tools/call`) against it. They're two separate isolates in the same `workerd`
process -- exactly the same "many isolates, one process" pattern as the rest
of this demo, just with MCP as the protocol between them instead of a shared
filesystem.

`isolate-mcp-server` is also exposed on its own port (8792), so you can speak
raw MCP-over-HTTP to it directly with `curl` and see the actual JSON-RPC/SSE
wire format -- see the README for the exact command.

`isolate-agent` ([`src/agent-worker.ts`](../src/agent-worker.ts)) is the
piece that actually closes the loop: it calls an LLM, hands it the tool
definitions from `isolate-mcp-server`'s live `tools/list`, and executes
whichever tools the model decides to call -- see "The agent loop" below.

## What had to be figured out to make this work

**The MCP SDK bundles clean for a browser/edge target, with zero Node
built-in issues** -- unlike `just-bash`, which needed the `node:zlib` external +
`nodejs_compat` treatment. `client/index.js` doesn't import the stdio
transport at all, so `--platform=browser` esbuild bundling of `client/index.js`
+ `client/streamableHttp.js` produced zero unresolved imports. Same for the
server side: `server/webStandardStreamableHttp.js` bundled clean, and its own
doc comment ships a Cloudflare Workers `fetch()` handler as the canonical
usage example -- this is an officially supported target, not something forced
to fit.

**workerd has its own SSRF guard, separate from `just-bash`'s.** The first
version of this (a scratch test, not what's in the repo) had the client
isolate call the server isolate over `fetch("http://localhost:8794/...")` --
a real network hop. That failed with `connect() blocked by restrictPeers()`.
workerd's schema explains why directly: "To prevent SSRF, by default Workers
will not be permitted to reach internal network addresses using global
fetch()." Same category of protection as `just-bash`'s `denyPrivateRanges`,
different layer.

**The fix that's actually in the repo: a service binding, not a network
allowlist.** Rather than opening up private-network access to route around
the guard above, `isolate-mcp-client` reaches `isolate-mcp-server` through a
workerd `service` binding (`config.capnp`'s `MCP_SERVER` binding, backed by
`env.MCP_SERVER.fetch(...)` in the worker code). This isn't a real network
socket at all -- it's workerd's internal service-to-service dispatch, so
`restrictPeers()` never enters into it. This is also just the more idiomatic
way to call one isolate from another in this runtime; the loopback-fetch
version was a scratch-test shortcut, not the right design.

**Stateless MCP transports need a fresh instance per request.** The server
uses `WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined
})` (stateless mode). Sharing one transport instance across a client's
`initialize` → `tools/list` → `tools/call` sequence throws `"Stateless
transport cannot be reused across requests. Create a new transport per
request."` -- `mcp-server-worker.ts` creates a fresh `McpServer` + transport
per incoming HTTP request specifically because of this.

**One hypothesis that turned out to be wrong, worth recording as a
correction rather than quietly fixing:** the SDK ships a
`@modelcontextprotocol/sdk/validation/cfworker` validator (backed by the
`@cfworker/json-schema` package -- literally named for this runtime), as an
alternative to the default `ajv`-based one. The assumption going in was that
the default `ajv` validator would fail in workerd because it typically
compiles validators via `new Function()`, and dynamic code generation is
restricted in Workers-like runtimes by default. **Tested it directly: the
default `ajv` validator worked fine too**, in this case. So `cfworker` is
clearly the "designed for this runtime" option (it's what's wired up in
`mcp-client-worker.ts`), but it isn't demonstrably required for a schema this
simple -- more complex schemas or stricter workerd configurations might
still hit the issue the hypothesis predicted, but that wasn't observed here.

## The agent loop

The MCP server/client pair proves an isolate can host the *tool* half of an
agent. `isolate-agent` adds the missing piece: an actual LLM deciding which
tools to call. It uses Anthropic's
[OpenAI-compatible `chat/completions` endpoint](https://platform.claude.com/docs/en/api/openai-sdk)
rather than the native Messages API or the Anthropic SDK -- a deliberate,
explicit choice for this isolate specifically, verified against Anthropic's
actual compatibility docs before writing any code (not assumed):

- Endpoint: `POST https://api.anthropic.com/v1/chat/completions`
- Auth: `Authorization: Bearer <key>` (not `x-api-key`, which is the native
  API's header)
- `model`: a real Claude model ID (e.g. `claude-opus-5`)
- Tool calling (`tools`, `tool_calls`) is fully supported and uses the same
  shape as OpenAI's API -- `{ type: "function", function: { name,
  description, parameters } }` on the way in, `choices[0].message.tool_calls`
  on the way out
- System messages are hoisted and concatenated into a single leading system
  turn (Anthropic only supports one); the `strict` field on tool definitions
  is silently ignored (no guaranteed schema conformance, unlike native
  Structured Outputs)

Because it's a plain OpenAI-shaped JSON API, `isolate-agent` talks to it with
a single `fetch()` call -- no SDK to bundle, consistent with everything else
in this project being callable straight from an isolate's own code.

**MCP tool schemas convert to OpenAI tool schemas for free.** Both `tools[].function.parameters`
(OpenAI) and MCP's `inputSchema` are JSON Schema -- `isolate-agent` calls
`client.listTools()` against `isolate-mcp-server` (over the same service
binding `isolate-mcp-client` uses) and maps the result directly, no
translation layer needed.

**The loop itself:** send `messages` + `tools` to the LLM; if the response
has `tool_calls`, execute each one against `isolate-mcp-server` and append
the results as `role: "tool"` messages; repeat. Capped at 8 turns -- the
same "bounded, not unbounded" instinct as `just-bash`'s own execution
limits, here enforced by the isolate's own code since the LLM call itself
has no such guardrail.

**The API key never touches `config.capnp`.** This repo is public, so
literal secrets in a committed config file would leak into git history
permanently. `LLM_API_KEY` (and `LLM_BASE_URL`/`LLM_MODEL`) use workerd's
`fromEnvironment` binding type -- the binding's value is read from the real
process environment (`getenv()`) at `workerd` startup, never written as a
`text` value in the config. Confirmed this actually works end-to-end: with
no env var set, `GET /` reports `llmConfigured: false` and `POST /run`
returns a clear error instead of a confusing failure partway through the
loop, verified against a real running isolate before ever touching a real
key.

**`get_weather` is real, not a mock, specifically to make this demo
useful for something concrete.** It calls Open-Meteo's free geocoding +
forecast APIs directly via `fetch()` from `isolate-mcp-server`'s own code --
no key required, no sandbox layer involved (this isolate isn't running
`just-bash`, so there's no `curl`-inside-a-simulated-shell question here at
all, just a normal outbound HTTP call from a normal isolate). Verified with
real queries during development, including a "no results" case
(`isError: true` in the tool result) and a cosmetic bug (country-level
geocoding returning `name === country`, producing "France, France") that got
caught and fixed by actually running it rather than eyeballing the code.
