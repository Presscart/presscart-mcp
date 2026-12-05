import { z } from 'zod';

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
export function resolvePostHogProjectToken(source: {
  POSTHOG_KEY?: string;
  POSTHOG_PROJECT_TOKEN?: string;
}): string | undefined {
  return (
    optionalTrimmedEnvSchema.parse(source.POSTHOG_KEY) ??
    optionalTrimmedEnvSchema.parse(source.POSTHOG_PROJECT_TOKEN)
  );
}

export const optionalTrimmedUrlEnvSchema = z.preprocess(
  value => (typeof value === 'string' ? value.trim() || undefined : value),
  z
    .string()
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

const envSchema = z.object({
  PRESSCART_API_URL: z.string().url(),
  PRESSCART_APP_URL: z.string().url().optional(),
  MCP_HOST: z.string().default('0.0.0.0'),
  MCP_PORT: z.coerce.number().int().positive().default(8080),
  MCP_SERVER_URL: z.string().url().optional(),
  MCP_ALLOWED_HOSTS: z.string().min(1).optional(),
  MCP_ALLOWED_ORIGINS: z.string().min(1).optional(),
  MCP_OAUTH_ENABLED: booleanEnvSchema.default(false),
  MCP_OAUTH_TRANSLATOR_ENABLED: booleanEnvSchema.default(false),
  MCP_OAUTH_ISSUER_URL: z.string().url().optional(),
  MCP_OAUTH_AUDIENCE: z.string().url().default('https://mcp.presscart.com/mcp'),
  MCP_OAUTH_LEGACY_AUDIENCE: z.string().url().optional(),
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

export const env = envSchema.parse({
  PRESSCART_API_URL: process.env.PRESSCART_API_URL,
  PRESSCART_APP_URL: process.env.PRESSCART_APP_URL,
  MCP_HOST: process.env.MCP_HOST,
  // Railway injects PORT at runtime; keep MCP_PORT as an override for local/dev use.
  MCP_PORT: process.env.PORT ?? process.env.MCP_PORT,
  MCP_SERVER_URL: process.env.MCP_SERVER_URL,
  MCP_ALLOWED_HOSTS: process.env.MCP_ALLOWED_HOSTS,
  MCP_ALLOWED_ORIGINS: process.env.MCP_ALLOWED_ORIGINS,
  MCP_OAUTH_ENABLED: process.env.MCP_OAUTH_ENABLED,
  MCP_OAUTH_TRANSLATOR_ENABLED: process.env.MCP_OAUTH_TRANSLATOR_ENABLED,
  MCP_OAUTH_ISSUER_URL: process.env.MCP_OAUTH_ISSUER_URL,
  MCP_OAUTH_AUDIENCE: process.env.MCP_OAUTH_AUDIENCE,
  MCP_OAUTH_LEGACY_AUDIENCE: process.env.MCP_OAUTH_LEGACY_AUDIENCE,
  MCP_OAUTH_UPSTREAM_TIMEOUT_MS: process.env.MCP_OAUTH_UPSTREAM_TIMEOUT_MS,
  MCP_INTERNAL_AUTH_TOKEN: process.env.MCP_INTERNAL_AUTH_TOKEN,
  MCP_SESSION_IDLE_TTL_MS: process.env.MCP_SESSION_IDLE_TTL_MS,
  PRESSCART_API_TIMEOUT_MS: process.env.PRESSCART_API_TIMEOUT_MS,
  MCP_DIRECTORY_PROFILES: process.env.MCP_DIRECTORY_PROFILES,
  OPENAI_APPS_CHALLENGE_TOKEN: process.env.OPENAI_APPS_CHALLENGE_TOKEN,
  POSTHOG_PROJECT_TOKEN: resolvePostHogProjectToken(process.env),
  POSTHOG_HOST: process.env.POSTHOG_HOST,
  POSTHOG_MCP_SERVER_BUILD: process.env.POSTHOG_MCP_SERVER_BUILD,
});
