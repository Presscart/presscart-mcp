import { z } from 'zod';

import { parseTrustProxyPolicy } from './node-proxy.js';

export const booleanEnvSchema = z.preprocess(value => {
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  return value;
}, z.boolean());

// Blank values count as unset; surrounding whitespace (e.g. a pasted newline) is dropped.
export const optionalTrimmedEnvSchema = z.preprocess(
  value => (typeof value === 'string' ? value.trim() || undefined : value),
  z.string().min(1).optional(),
);

// Accepts POSTHOG_KEY (matching presscart-app Cloudflare Workers) with POSTHOG_PROJECT_TOKEN as an alias.
export function resolvePostHogProjectToken(source: Record<string, unknown>): string | undefined {
  return (
    optionalTrimmedEnvSchema.parse(source.POSTHOG_KEY) ??
    optionalTrimmedEnvSchema.parse(source.POSTHOG_PROJECT_TOKEN)
  );
}

export const optionalTrimmedUrlEnvSchema = z.preprocess(
  value => (typeof value === 'string' ? value.trim() || undefined : value),
  z
    .url()
    .refine(
      value => {
        try {
          const protocol = new URL(value).protocol;
          return protocol === 'http:' || protocol === 'https:';
        } catch {
          return false;
        }
      },
      { message: 'URL must use http or https protocol' },
    )
    .optional(),
);

export const trustProxyEnvSchema = z.preprocess(
  value => (typeof value === 'string' ? value.trim() || undefined : value),
  z
    .string()
    .refine(
      value => {
        try {
          parseTrustProxyPolicy(value);
          return true;
        } catch {
          return false;
        }
      },
      {
        message:
          'MCP_TRUST_PROXY must be "false", "0", "loopback", "private", or a comma-separated list of IP addresses',
      },
    )
    .default('false'),
);

const envSchema = z.object({
  PRESSCART_API_URL: z.url(),
  PRESSCART_APP_URL: z.url().optional(),
  MCP_HOST: z.string().default('0.0.0.0'),
  MCP_PORT: z.coerce.number().int().positive().default(8080),
  MCP_SERVER_URL: z.url().optional(),
  MCP_ALLOWED_HOSTS: z.string().min(1).optional(),
  MCP_ALLOWED_ORIGINS: z.string().min(1).optional(),
  MCP_TRUST_PROXY: trustProxyEnvSchema,
  MCP_OAUTH_ENABLED: booleanEnvSchema.default(false),
  MCP_OAUTH_TRANSLATOR_ENABLED: booleanEnvSchema.default(false),
  MCP_OAUTH_ISSUER_URL: z.url().optional(),
  MCP_OAUTH_AUDIENCE: z.url().default('https://mcp.presscart.com/mcp'),
  MCP_OAUTH_LEGACY_AUDIENCE: z.url().optional(),
  MCP_OAUTH_UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().max(30_000).default(10_000),
  MCP_INTERNAL_AUTH_TOKEN: z.string().min(1).optional(),
  MCP_SESSION_IDLE_TTL_MS: z.coerce.number().int().positive().default(12 * 60 * 60 * 1000),
  PRESSCART_API_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  MCP_DIRECTORY_PROFILES: z.string().default(''),
  OPENAI_APPS_CHALLENGE_TOKEN: optionalTrimmedEnvSchema,
  POSTHOG_PROJECT_TOKEN: optionalTrimmedEnvSchema,
  POSTHOG_HOST: optionalTrimmedUrlEnvSchema,
  POSTHOG_MCP_SERVER_BUILD: optionalTrimmedEnvSchema,
});

export type AppEnv = z.infer<typeof envSchema>;

export function parseEnv(source: Record<string, unknown>): AppEnv {
  return envSchema.parse({
    PRESSCART_API_URL: source.PRESSCART_API_URL,
    PRESSCART_APP_URL: source.PRESSCART_APP_URL,
    MCP_HOST: source.MCP_HOST,
    // Railway injects PORT at runtime; keep MCP_PORT as an override for local/dev use.
    MCP_PORT: source.PORT ?? source.MCP_PORT,
    MCP_SERVER_URL: source.MCP_SERVER_URL,
    MCP_ALLOWED_HOSTS: source.MCP_ALLOWED_HOSTS,
    MCP_ALLOWED_ORIGINS: source.MCP_ALLOWED_ORIGINS,
    MCP_TRUST_PROXY: source.MCP_TRUST_PROXY,
    MCP_OAUTH_ENABLED: source.MCP_OAUTH_ENABLED,
    MCP_OAUTH_TRANSLATOR_ENABLED: source.MCP_OAUTH_TRANSLATOR_ENABLED,
    MCP_OAUTH_ISSUER_URL: source.MCP_OAUTH_ISSUER_URL,
    MCP_OAUTH_AUDIENCE: source.MCP_OAUTH_AUDIENCE,
    MCP_OAUTH_LEGACY_AUDIENCE: source.MCP_OAUTH_LEGACY_AUDIENCE,
    MCP_OAUTH_UPSTREAM_TIMEOUT_MS: source.MCP_OAUTH_UPSTREAM_TIMEOUT_MS,
    MCP_INTERNAL_AUTH_TOKEN: source.MCP_INTERNAL_AUTH_TOKEN,
    MCP_SESSION_IDLE_TTL_MS: source.MCP_SESSION_IDLE_TTL_MS,
    PRESSCART_API_TIMEOUT_MS: source.PRESSCART_API_TIMEOUT_MS,
    MCP_DIRECTORY_PROFILES: source.MCP_DIRECTORY_PROFILES,
    OPENAI_APPS_CHALLENGE_TOKEN: source.OPENAI_APPS_CHALLENGE_TOKEN,
    POSTHOG_PROJECT_TOKEN: resolvePostHogProjectToken(source),
    POSTHOG_HOST: source.POSTHOG_HOST,
    POSTHOG_MCP_SERVER_BUILD: source.POSTHOG_MCP_SERVER_BUILD,
  });
}

function readProcessEnv(): Record<string, unknown> {
  const maybeProcess = (globalThis as { process?: { env?: Record<string, unknown> } }).process;
  return maybeProcess?.env ?? {};
}

let cachedProcessEnv: AppEnv | undefined;

export function getProcessEnv(): AppEnv {
  if (cachedProcessEnv === undefined) {
    cachedProcessEnv = parseEnv(readProcessEnv());
  }
  return cachedProcessEnv;
}

// Lazy proxy so importing env.ts never parses process.env at module load time (required in Workers).
export const env: AppEnv = new Proxy({} as AppEnv, {
  get(_target, prop) {
    return Reflect.get(getProcessEnv(), prop);
  },
  set(_target, prop, value) {
    return Reflect.set(getProcessEnv(), prop, value);
  },
  has(_target, prop) {
    return Reflect.has(getProcessEnv(), prop);
  },
  ownKeys() {
    return Reflect.ownKeys(getProcessEnv());
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(getProcessEnv(), prop);
  },
});
