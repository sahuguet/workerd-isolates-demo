// A single egress proxy isolate, reached two different ways by two different
// callers with two different trust levels -- see
// docs/agent-credential-proxy-design.md for the full design rationale.
//
// isolate-agent reaches this isolate through a named service binding
// (env.EGRESS in agent-worker.ts) targeting the "trusted" entrypoint below.
// isolate-bash reaches it through globalOutbound, targeting the DEFAULT
// entrypoint -- just-bash's own curl implementation calls the isolate's
// global fetch() once network access is enabled, and globalOutbound is what
// controls where that goes.
//
// The split matters: both entrypoints receive a plain Request and, on their
// own, cannot tell which isolate sent it. If both callers hit the same
// handler, whatever host-matching logic decides "inject a credential here"
// would have to be perfectly right about who's asking, every time. Instead,
// isolate-bash physically cannot reach the "trusted" entrypoint's code at
// all -- there's no routing path to it from a globalOutbound binding -- so
// the credential-bearing logic and the open-ended bash-egress logic never
// share a code path, regardless of what URL isolate-bash's curl constructs.
export interface Env {
  LLM_API_KEY: string | null;
  MCP_REFRESH_TOKEN: string | null;
  MCP_SERVER: Fetcher;
}

// The two hosts the "trusted" entrypoint will ever forward to, and the ONLY
// two. This is not meant to grow into a general allow-list -- if isolate-agent
// needs to reach a new destination, that's a new, deliberate line here, not
// something dynamic.
const LLM_HOST = "api.anthropic.com";
const MCP_SENTINEL_HOST = "isolate-mcp-server"; // not a real DNS name -- see mcp-in-an-isolate.md

// The hosts isolate-bash's curl is allowed to reach through the default
// entrypoint. Deliberately does NOT include LLM_HOST or MCP_SENTINEL_HOST --
// even if it did, the "trusted" entrypoint's credential-injection code isn't
// reachable from here, so there'd be nothing to leak. This list exists to
// keep isolate-bash from becoming an open proxy to the whole internet, which
// is a separate concern from credential safety.
const BASH_ALLOWED_HOSTS = new Set(["example.com"]);

// Must match isolate-mcp-server's own default (src/mcp-server-worker.ts) --
// two separate isolates, two separate `fromEnvironment` bindings of the same
// name, so when neither is set they still need to agree on the same demo
// value. Set MCP_REFRESH_TOKEN in the environment on both sides to use a
// real one instead.
const DEFAULT_REFRESH_TOKEN = "demo-mcp-refresh-token";

// -- Refresh-token -> access-token exchange, for the MCP route --
//
// isolate-mcp-server (a stand-in for a real backend) hands out short-lived
// access tokens in exchange for a long-lived MCP_REFRESH_TOKEN, via
// POST /token (OAuth2 refresh_token grant shape). This isolate holds only
// the refresh token as a binding; the access token is fetched on demand and
// cached here, in memory, for as long as it stays valid. The blast radius of
// a leaked access token is bounded by its short TTL; the refresh token
// itself is used far less often, so it has far fewer chances to end up
// somewhere it shouldn't.
//
// A `memoryCache` binding was tried here first and deliberately NOT used --
// see docs/agent-credential-proxy-design.md's "what was verified" section.
// Live testing showed `memoryCache.read(key, loader)` only deduplicates
// CONCURRENT calls racing on an empty cache; sequential awaited calls for
// the same key re-invoke the loader every time, so it doesn't behave as a
// TTL-persistent cache the way its name suggests. A plain module-level
// variable does exactly what's needed here -- survives across requests for
// as long as this isolate stays warm, same as every other isolate's
// module-level state in this project -- plus an in-flight-refresh promise
// for the concurrent-request case `memoryCache` turned out not to help with.
let mcpTokenCache: { accessToken: string; expiresAt: number } | null = null;
let mcpTokenRefresh: Promise<string> | null = null;

// Refreshed this much before actual expiry so a request that's mid-flight
// when the token turns over doesn't get handed something that's about to
// (or has just) expired.
const MCP_TOKEN_SAFETY_MARGIN_MS = 1000;

async function getMcpAccessToken(env: Env): Promise<string> {
  const now = Date.now();
  if (mcpTokenCache && now < mcpTokenCache.expiresAt - MCP_TOKEN_SAFETY_MARGIN_MS) {
    return mcpTokenCache.accessToken;
  }
  // A refresh is already in flight (e.g. several requests arrived at once
  // while the cache was empty/stale) -- await that one instead of firing a
  // second, redundant exchange against the token endpoint.
  if (mcpTokenRefresh) {
    return mcpTokenRefresh;
  }
  mcpTokenRefresh = (async () => {
    try {
      const response = await env.MCP_SERVER.fetch("http://isolate-mcp-server/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: env.MCP_REFRESH_TOKEN ?? DEFAULT_REFRESH_TOKEN,
        }),
      });
      if (!response.ok) {
        throw new Error(`MCP token refresh failed (${response.status}): ${await response.text()}`);
      }
      const body = (await response.json()) as { access_token: string; expires_in: number };
      mcpTokenCache = { accessToken: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
      return mcpTokenCache.accessToken;
    } finally {
      // Clear this whether the refresh succeeded or failed, so the next
      // call (whether that's a retry after a failure, or the next natural
      // expiry) starts a fresh exchange rather than reusing a settled
      // promise forever.
      mcpTokenRefresh = null;
    }
  })();
  return mcpTokenRefresh;
}

// Default entrypoint -- isolate-bash's curl, via globalOutbound. Open-ended
// destination (whatever URL a bash session's curl was given), narrow
// allow-list, and NO code path here ever reads a credential binding or sets
// an Authorization header.
export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (!BASH_ALLOWED_HOSTS.has(url.hostname)) {
      return new Response(`egress denied: ${url.hostname} is not on the bash-egress allow-list`, { status: 403 });
    }
    return fetch(request);
  },
} satisfies ExportedHandler<Env>;

// Named entrypoint -- isolate-agent's LLM and MCP calls, via a service
// binding with `entrypoint = "trusted"`. Fixed, operator-known destinations
// only; injects the real credential for each on match, 403 on anything else.
export const trusted: ExportedHandler<Env> = {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.hostname === LLM_HOST) {
      const forwarded = new Request(request);
      forwarded.headers.set("authorization", `Bearer ${env.LLM_API_KEY}`);
      return fetch(forwarded);
    }

    if (url.hostname === MCP_SENTINEL_HOST) {
      const forwarded = new Request(request);
      // isolate-mcp-server's /mcp route doesn't check this today (see
      // docs/agent-credential-proxy-design.md's "tool-level vs.
      // transport-level credentials" section) -- this is where a backend
      // that DID require transport auth would have it injected. The token
      // itself, and the caching/refresh around it, are real: see
      // getMcpAccessToken above and isolate-mcp-server's /token endpoint.
      const accessToken = await getMcpAccessToken(env);
      forwarded.headers.set("authorization", `Bearer ${accessToken}`);
      return env.MCP_SERVER.fetch(forwarded);
    }

    return new Response(`egress denied: ${url.hostname} is not one of the two trusted destinations`, { status: 403 });
  },
};
