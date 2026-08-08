// An MCP server running inside a workerd isolate. Exposed on its own port so
// you can speak raw MCP-over-HTTP to it directly with curl, and *also*
// reachable from isolate-mcp-client via a workerd service binding (see
// config.capnp) -- the idiomatic way to call one isolate from another,
// without a real network hop or the SSRF-allowlisting a loopback fetch would
// need (see docs/mcp-in-an-isolate.md).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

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
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await buildServer().connect(transport);
    return transport.handleRequest(request);
  },
} satisfies ExportedHandler;
