/** Bindings the presscart-mcp Worker reads; values come from wrangler.jsonc vars, ratelimits, and `wrangler secret`. */
interface Env {
  // Retained inert during Stage 1 rollback safety; removed in Stage 2 retirement.
  MCP_CONTAINER?: DurableObjectNamespace<import('./worker.js').McpContainer>;
  OAUTH_AUTHORIZE_LIMITER?: RateLimit;
  OAUTH_REGISTER_LIMITER?: RateLimit;
  OAUTH_TOKEN_LIMITER?: RateLimit;
  PRESSCART_API?: Fetcher;
  MCP_ALLOWED_HOSTS: string;
  MCP_ALLOWED_ORIGINS?: string;
  MCP_DIRECTORY_PROFILES: string;
  MCP_HOST: string;
  MCP_INTERNAL_AUTH_TOKEN: string;
  MCP_OAUTH_AUDIENCE: string;
  MCP_OAUTH_ENABLED: string;
  MCP_OAUTH_ISSUER_URL: string;
  MCP_OAUTH_LEGACY_AUDIENCE?: string;
  MCP_OAUTH_TRANSLATOR_ENABLED: string;
  MCP_OAUTH_UPSTREAM_TIMEOUT_MS: string;
  MCP_SERVER_URL: string;
  MCP_SESSION_IDLE_TTL_MS?: string;
  OPENAI_APPS_CHALLENGE_TOKEN?: string;
  POSTHOG_HOST?: string;
  POSTHOG_KEY?: string;
  POSTHOG_MCP_SERVER_BUILD?: string;
  POSTHOG_PROJECT_TOKEN?: string;
  PRESSCART_API_TIMEOUT_MS?: string;
  PRESSCART_API_URL: string;
  PRESSCART_APP_URL?: string;
}
