import { createPostHogMcpClient, type PostHogMcpAnalyticsClient } from './analytics.js';
import { parseEnabledDirectoryProfiles, type DirectoryProfile } from './directory/policy.js';
import type { AppEnv } from './env.js';
import type {
  HttpAppConfig,
  HttpAppOAuthConfig,
  OAuthVerifierFactory,
} from './http-app.js';
import { parseTrustProxyPolicy, type TrustProxyPolicy } from './node-proxy.js';
import {
  resolveOAuthAudiences,
  validatePublicOAuthUrl,
  validateUpstreamIssuer,
} from './oauth-protocol.js';
import { SupabaseOAuthVerifier } from './supabase-oauth.js';
import { formatHostForOrigin, isLoopbackHostname } from './utils/network.js';
import type { RuntimeApiConfig } from './utils/tool-context.js';

export type { HttpAppOAuthConfig, OAuthVerifierFactory };
export type ResolvedOAuthRuntimeConfig = HttpAppOAuthConfig;

export const KNOWN_REMOTE_MCP_CLIENT_ORIGINS = Object.freeze([
  'https://claude.ai',
  'https://claude.com',
] as const);

export type ResolveRuntimeConfigOptions = {
  edgeMode?: boolean;
};

export type ResolvedRuntimeConfig = {
  mcpServerUrl: URL;
  directoryProfiles: readonly DirectoryProfile[];
  oauth: ResolvedOAuthRuntimeConfig | undefined;
  allowedHosts: string[];
  allowedOrigins: string[];
  runtimeEnv: RuntimeApiConfig;
  analytics: PostHogMcpAnalyticsClient | undefined;
  openaiAppsChallengeToken: string | undefined;
  trustProxy: TrustProxyPolicy;
  host: string;
  port: number;
};

export type HttpAppRuntimeHooks = Pick<
  HttpAppConfig,
  | 'rateLimiter'
  | 'resolveClientIp'
  | 'resolvePresscartApiFetch'
  | 'isSecureRequest'
  | 'onBackgroundWork'
  | 'now'
  | 'maxTokenCacheEntries'
>;

export function resolveMcpServerUrl(appEnv: AppEnv): URL {
  if (appEnv.MCP_SERVER_URL) return new URL(appEnv.MCP_SERVER_URL);

  const host =
    appEnv.MCP_HOST === '0.0.0.0' || appEnv.MCP_HOST === '::' ? '127.0.0.1' : appEnv.MCP_HOST;
  const protocol = isLoopbackHostname(host) ? 'http' : 'https';
  const urlHost = formatHostForOrigin(host);
  return new URL(`${protocol}://${urlHost}:${appEnv.MCP_PORT}/mcp`);
}

export function resolveOAuthRuntimeConfig(
  appEnv: AppEnv,
  mcpServerUrl: URL,
): ResolvedOAuthRuntimeConfig | undefined {
  if (appEnv.MCP_OAUTH_TRANSLATOR_ENABLED && !appEnv.MCP_OAUTH_ENABLED) {
    throw new Error('MCP_OAUTH_TRANSLATOR_ENABLED requires MCP_OAUTH_ENABLED=true.');
  }

  if (!appEnv.MCP_OAUTH_ENABLED) return undefined;

  validatePublicOAuthUrl(mcpServerUrl, 'MCP_SERVER_URL');
  const issuer = resolveIssuerUrl(appEnv);
  validateUpstreamIssuer(issuer);
  const resource = new URL(appEnv.MCP_OAUTH_AUDIENCE);
  validatePublicOAuthUrl(resource, 'MCP_OAUTH_AUDIENCE');
  validateOAuthResourceUrl(resource, mcpServerUrl);
  const legacy = appEnv.MCP_OAUTH_LEGACY_AUDIENCE
    ? new URL(appEnv.MCP_OAUTH_LEGACY_AUDIENCE)
    : undefined;
  const audiences = resolveOAuthAudiences({
    resource,
    serverUrl: mcpServerUrl,
    legacyAudience: legacy,
  });

  return {
    issuer,
    resource,
    audiences,
    translatorEnabled: appEnv.MCP_OAUTH_TRANSLATOR_ENABLED,
    upstreamTimeoutMs: appEnv.MCP_OAUTH_UPSTREAM_TIMEOUT_MS,
    createVerifier: ({ resource: verifierResource, audiences: verifierAudiences, jwks }) =>
      new SupabaseOAuthVerifier({
        issuerUrl: issuer,
        audiences: verifierAudiences,
        resource: verifierResource,
        jwks,
      }),
  };
}

export function resolveAllowedHostnames(appEnv: AppEnv, serverUrl: URL): string[] {
  if (appEnv.MCP_ALLOWED_HOSTS !== undefined) {
    const hosts = parseCsvList(appEnv.MCP_ALLOWED_HOSTS).map(entry => entry.toLowerCase());
    if (hosts.length === 0) {
      throw new Error('MCP_ALLOWED_HOSTS must contain at least one non-empty hostname.');
    }
    return hosts;
  }

  const hostname = serverUrl.hostname.toLowerCase();
  if (isLoopbackHostname(hostname)) {
    return [...new Set(['127.0.0.1', 'localhost', '::1', '[::1]', hostname])];
  }
  return [hostname];
}

export function resolveAllowedOrigins(appEnv: AppEnv, serverUrl: URL): string[] {
  if (appEnv.MCP_ALLOWED_ORIGINS !== undefined) {
    const origins = parseCsvList(appEnv.MCP_ALLOWED_ORIGINS);
    if (origins.length === 0) {
      throw new Error('MCP_ALLOWED_ORIGINS must contain at least one non-empty origin.');
    }
    return origins;
  }

  const hostname = serverUrl.hostname.toLowerCase();
  if (isLoopbackHostname(hostname)) {
    const portSuffix = serverUrl.port ? `:${serverUrl.port}` : '';
    return [
      ...new Set([
        `${serverUrl.protocol}//127.0.0.1${portSuffix}`,
        `${serverUrl.protocol}//localhost${portSuffix}`,
        `${serverUrl.protocol}//[::1]${portSuffix}`,
        serverUrl.origin,
      ]),
    ];
  }

  return [serverUrl.origin, ...KNOWN_REMOTE_MCP_CLIENT_ORIGINS];
}

export function parseCsvList(value: string): string[] {
  return value
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);
}

export function resolveRuntimeConfig(
  appEnv: AppEnv,
  options: ResolveRuntimeConfigOptions = {},
): ResolvedRuntimeConfig {
  const mcpServerUrl = resolveMcpServerUrl(appEnv);
  const directoryProfiles = parseEnabledDirectoryProfiles(appEnv.MCP_DIRECTORY_PROFILES);
  const oauth = resolveOAuthRuntimeConfig(appEnv, mcpServerUrl);
  const allowedHosts = resolveAllowedHostnames(appEnv, mcpServerUrl);
  const allowedOrigins = resolveAllowedOrigins(appEnv, mcpServerUrl);
  const trustProxy = parseTrustProxyPolicy(appEnv.MCP_TRUST_PROXY);
  const runtimeEnv: RuntimeApiConfig = {
    presscartApiUrl: appEnv.PRESSCART_API_URL,
    presscartAppUrl: appEnv.PRESSCART_APP_URL,
    presscartApiTimeoutMs: appEnv.PRESSCART_API_TIMEOUT_MS,
    mcpInternalAuthToken: appEnv.MCP_INTERNAL_AUTH_TOKEN,
  };
  const analytics = appEnv.POSTHOG_PROJECT_TOKEN
    ? createPostHogMcpClient({
        apiKey: appEnv.POSTHOG_PROJECT_TOKEN,
        host: appEnv.POSTHOG_HOST,
        serverBuild: appEnv.POSTHOG_MCP_SERVER_BUILD,
        edgeMode: options.edgeMode,
      })
    : undefined;

  return {
    mcpServerUrl,
    directoryProfiles,
    oauth,
    allowedHosts,
    allowedOrigins,
    runtimeEnv,
    analytics,
    openaiAppsChallengeToken: appEnv.OPENAI_APPS_CHALLENGE_TOKEN,
    trustProxy,
    host: appEnv.MCP_HOST,
    port: appEnv.MCP_PORT,
  };
}

export function toHttpAppConfig(
  runtime: ResolvedRuntimeConfig,
  hooks: HttpAppRuntimeHooks = {},
): HttpAppConfig {
  return {
    host: runtime.host,
    mcpServerUrl: runtime.mcpServerUrl,
    allowedHosts: runtime.allowedHosts,
    allowedOrigins: runtime.allowedOrigins,
    presscartApiUrl: runtime.runtimeEnv.presscartApiUrl,
    presscartApiTimeoutMs: runtime.runtimeEnv.presscartApiTimeoutMs,
    runtimeEnv: runtime.runtimeEnv,
    directoryProfiles: runtime.directoryProfiles,
    oauth: runtime.oauth,
    openaiAppsChallengeToken: runtime.openaiAppsChallengeToken,
    analytics: runtime.analytics,
    ...hooks,
  };
}

function resolveIssuerUrl(appEnv: AppEnv): URL {
  if (!appEnv.MCP_OAUTH_ISSUER_URL) {
    throw new Error('MCP_OAUTH_ISSUER_URL is required when MCP_OAUTH_ENABLED=true.');
  }
  return new URL(appEnv.MCP_OAUTH_ISSUER_URL);
}

function validateOAuthResourceUrl(resource: URL, serverUrl: URL): void {
  if (normalizeUrlForComparison(resource) !== normalizeUrlForComparison(serverUrl)) {
    throw new Error(
      'MCP_OAUTH_AUDIENCE must match MCP_SERVER_URL, allowing only a trailing-slash difference.',
    );
  }
}

function normalizeUrlForComparison(url: URL): string {
  return url.href.endsWith('/') ? url.href.slice(0, -1) : url.href;
}
