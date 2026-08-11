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
  MCP_BACKEND_TOKEN: string | null;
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
      // Illustrative: isolate-mcp-server doesn't check this today (see
      // docs/agent-credential-proxy-design.md's "tool-level vs.
      // transport-level credentials" section) -- this is where a backend
      // that DID require transport auth would have it injected.
      forwarded.headers.set("authorization", `Bearer ${env.MCP_BACKEND_TOKEN}`);
      return env.MCP_SERVER.fetch(forwarded);
    }

    return new Response(`egress denied: ${url.hostname} is not one of the two trusted destinations`, { status: 403 });
  },
};
