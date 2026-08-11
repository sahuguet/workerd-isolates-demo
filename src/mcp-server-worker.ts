// An MCP server running inside a workerd isolate. Exposed on its own port so
// you can speak raw MCP-over-HTTP to it directly with curl, and *also*
// reachable from isolate-mcp-client via a workerd service binding (see
// config.capnp) -- the idiomatic way to call one isolate from another,
// without a real network hop or the SSRF-allowlisting a loopback fetch would
// need (see docs/mcp-in-an-isolate.md).
//
// Also acts as a minimal mock OAuth2-style token issuer (POST /token) so
// isolate-egress-proxy has something real to exchange a long-lived refresh
// token for a short-lived access token against -- see
// docs/agent-credential-proxy-design.md's "refresh-token exchange" section.
// The /mcp route itself deliberately still does NOT check for a valid access
// token: this isolate is intentionally kept reachable without auth on its
// own debug port (see the README), so the refresh-token flow is real and
// independently verifiable (mint it, cache it, watch it expire and get
// refreshed via GET /token/stats) without changing that. Scope, not oversight.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

export interface Env {
  MCP_REFRESH_TOKEN: string | null;
}

// Demo default so this works out of the box without extra setup -- matches
// the pattern already used for LLM_MODEL's default in agent-worker.ts. Not a
// real secret; a real deployment would set MCP_REFRESH_TOKEN for real.
const DEFAULT_REFRESH_TOKEN = "demo-mcp-refresh-token";
// Deliberately short so a `demo.sh` run can observe a real expiry + refresh
// without a long sleep. A real deployment would use something like 3600.
const ACCESS_TOKEN_TTL_SECONDS = 5;

// Tracks every access token this isolate has ever minted (token -> expiry) --
// not checked by /mcp today (see above), but real enough to inspect via
// GET /token/stats, which is the thing this demo actually verifies.
const mintedTokens = new Map<string, number>();
let tokensMinted = 0;

function mintAccessToken(): { access_token: string; token_type: "Bearer"; expires_in: number } {
  const token = crypto.randomUUID();
  mintedTokens.set(token, Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000);
  tokensMinted++;
  return { access_token: token, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_SECONDS };
}

// Stateless mode (sessionIdGenerator: undefined) requires a fresh transport
// per request -- the SDK throws "Stateless transport cannot be reused across
// requests" if you try to share one across the handshake/list/call sequence
// a client makes. registerTool() is cheap, so a fresh McpServer per request
// costs nothing and keeps this isolate-safe under concurrent requests too.
// Minimal WMO weather-code -> description mapping, just for readability.
const WEATHER_CODES: Record<number, string> = {
  0: "clear sky",
  1: "mainly clear",
  2: "partly cloudy",
  3: "overcast",
  45: "fog",
  48: "depositing rime fog",
  51: "light drizzle",
  61: "slight rain",
  63: "moderate rain",
  65: "heavy rain",
  71: "slight snow",
  73: "moderate snow",
  75: "heavy snow",
  80: "rain showers",
  95: "thunderstorm",
};

function buildServer(): McpServer {
  const server = new McpServer({ name: "isolate-mcp-server", version: "1.0.0" });
  server.registerTool(
    "add",
    {
      title: "Add two numbers",
      description: "Adds two numbers together",
      inputSchema: { a: z.number(), b: z.number() },
    },
    async ({ a, b }) => ({
      content: [{ type: "text", text: String(a + b) }],
    }),
  );
  server.registerTool(
    "get_weather",
    {
      title: "Get current weather",
      description: "Gets the current weather for a place name (city, region, or country). Uses real, live data (Open-Meteo).",
      inputSchema: { location: z.string() },
    },
    async ({ location }) => {
      // This isolate calls fetch() directly -- no just-bash sandbox involved,
      // no network-access flag to flip. Real outbound HTTP, same as the
      // fetch("https://example.com") test earlier in this project's history.
      const geo = await fetch(
        `https://geocoding-api.open-meteo.com/v1/search?count=1&name=${encodeURIComponent(location)}`,
      ).then((r) => r.json() as Promise<{ results?: { name: string; country?: string; latitude: number; longitude: number }[] }>);
      const place = geo.results?.[0];
      if (!place) {
        return { content: [{ type: "text", text: `No location found for "${location}"` }], isError: true };
      }
      const wx = await fetch(
        `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current_weather=true`,
      ).then((r) => r.json() as Promise<{ current_weather: { temperature: number; windspeed: number; weathercode: number } }>);
      const cw = wx.current_weather;
      const description = WEATHER_CODES[cw.weathercode] ?? `weather code ${cw.weathercode}`;
      const placeName = place.country && place.country !== place.name ? `${place.name}, ${place.country}` : place.name;
      return {
        content: [
          {
            type: "text",
            text: `${placeName}: ${cw.temperature}°C, ${description}, wind ${cw.windspeed} km/h`,
          },
        ],
      };
    },
  );
  return server;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/token") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ error: "invalid_request", error_description: "expected a JSON body" }, 400);
      }
      const { grant_type, refresh_token } = (body as { grant_type?: unknown; refresh_token?: unknown }) ?? {};
      if (grant_type !== "refresh_token") {
        return json({ error: "unsupported_grant_type" }, 400);
      }
      if (refresh_token !== (env.MCP_REFRESH_TOKEN ?? DEFAULT_REFRESH_TOKEN)) {
        return json({ error: "invalid_grant", error_description: "refresh_token did not match" }, 401);
      }
      return json(mintAccessToken());
    }

    if (request.method === "GET" && url.pathname === "/token/stats") {
      // Debug-only introspection, same spirit as this isolate's other
      // debug-port routes -- lets you WATCH the cache/refresh behavior in
      // isolate-egress-proxy from the outside instead of taking it on faith.
      const now = Date.now();
      const active = [...mintedTokens.values()].filter((expiresAt) => expiresAt > now).length;
      return json({ tokensMinted, activeTokens: active, accessTokenTtlSeconds: ACCESS_TOKEN_TTL_SECONDS });
    }

    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await buildServer().connect(transport);
    return transport.handleRequest(request);
  },
} satisfies ExportedHandler<Env>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json" },
  });
}
