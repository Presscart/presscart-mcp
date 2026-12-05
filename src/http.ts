import { createPostHogMcpClient } from './analytics.js';
import { parseEnabledDirectoryProfiles } from './directory/policy.js';
import { env } from './env.js';
import { createHttpApp, type HttpAppOAuthConfig } from './http-app.js';
import {
  resolveOAuthAudiences,
  validatePublicOAuthUrl,
  validateUpstreamIssuer,
} from './oauth-protocol.js';
import { SupabaseOAuthVerifier } from './supabase-oauth.js';
import { formatHostForOrigin, isLoopbackHostname } from './utils/network.js';

const SESSION_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const SHUTDOWN_TIMEOUT_MS = 10_000;
const KNOWN_REMOTE_MCP_CLIENT_ORIGINS = ['https://claude.ai', 'https://claude.com'];

const mcpServerUrl = resolveMcpServerUrl();
const directoryProfiles = parseEnabledDirectoryProfiles(env.MCP_DIRECTORY_PROFILES);
const oauthConfig = resolveOAuthRuntimeConfig();
const allowedOrigins = resolveAllowedOrigins(mcpServerUrl);
const analytics = env.POSTHOG_PROJECT_TOKEN
  ? createPostHogMcpClient({
      apiKey: env.POSTHOG_PROJECT_TOKEN,
      host: env.POSTHOG_HOST,
      serverBuild: env.POSTHOG_MCP_SERVER_BUILD,
    })
  : undefined;

const httpApp = createHttpApp({
  host: env.MCP_HOST,
  mcpServerUrl,
  allowedHosts: resolveAllowedHostnames(mcpServerUrl),
  allowedOrigins,
  sessionIdleTtlMs: env.MCP_SESSION_IDLE_TTL_MS,
  presscartApiUrl: env.PRESSCART_API_URL,
  presscartApiTimeoutMs: env.PRESSCART_API_TIMEOUT_MS,
  directoryProfiles,
  oauth: oauthConfig,
  openaiAppsChallengeToken: env.OPENAI_APPS_CHALLENGE_TOKEN,
  analytics,
});

const cleanupTimer = setInterval(() => httpApp.cleanupExpiredState(), SESSION_CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

// Express 5 passes bind errors (e.g. EADDRINUSE) to this callback instead of throwing.
const server = httpApp.app.listen(env.MCP_PORT, env.MCP_HOST, error => {
  if (error) {
    console.error(`Presscart MCP server failed to listen on ${env.MCP_HOST}:${env.MCP_PORT}: ${error.message}`);
    process.exit(1);
  }
  console.info(`Presscart MCP server listening on http://${env.MCP_HOST}:${env.MCP_PORT}/mcp`);
  if (analytics) {
    console.info('PostHog MCP analytics enabled.');
  }
  for (const profile of directoryProfiles) {
    console.info(`Directory profile "${profile.id}" mounted at ${profile.path}`);
  }
});

let shuttingDown = false;
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExitTimer = setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref();
  httpApp.stopAcceptingNewSessions();
  const serverClosed = new Promise<void>(resolve => {
    server.close(() => resolve());
  });
  clearInterval(cleanupTimer);
  await httpApp.closeAllSessions();
  try {
    await analytics?.shutdown();
  } catch (error) {
    const reason =
      error instanceof Error || error instanceof DOMException ? error.name : typeof error;
    console.warn(
      JSON.stringify({ message: 'Failed to shut down PostHog MCP analytics cleanly.', reason }),
    );
  }
  await serverClosed;
  clearTimeout(forceExitTimer);
  process.exit(0);
}

function resolveMcpServerUrl() {
  if (env.MCP_SERVER_URL) return new URL(env.MCP_SERVER_URL);

  const host =
    env.MCP_HOST === '0.0.0.0' || env.MCP_HOST === '::' ? '127.0.0.1' : env.MCP_HOST;
  const protocol = isLoopbackHostname(host) ? 'http' : 'https';
  const urlHost = formatHostForOrigin(host);
  return new URL(`${protocol}://${urlHost}:${env.MCP_PORT}/mcp`);
}

function resolveIssuerUrl() {
  if (!env.MCP_OAUTH_ISSUER_URL) {
    throw new Error('MCP_OAUTH_ISSUER_URL is required when MCP_OAUTH_ENABLED=true.');
  }

  return new URL(env.MCP_OAUTH_ISSUER_URL);
}

function resolveOAuthRuntimeConfig(): HttpAppOAuthConfig | undefined {
  if (env.MCP_OAUTH_TRANSLATOR_ENABLED && !env.MCP_OAUTH_ENABLED) {
    throw new Error('MCP_OAUTH_TRANSLATOR_ENABLED requires MCP_OAUTH_ENABLED=true.');
  }

  if (!env.MCP_OAUTH_ENABLED) return undefined;

  validatePublicOAuthUrl(mcpServerUrl, 'MCP_SERVER_URL');
  const issuer = resolveIssuerUrl();
  validateUpstreamIssuer(issuer);
  const resource = new URL(env.MCP_OAUTH_AUDIENCE);
  validatePublicOAuthUrl(resource, 'MCP_OAUTH_AUDIENCE');
  validateOAuthResourceUrl(resource, mcpServerUrl);
  const legacy = env.MCP_OAUTH_LEGACY_AUDIENCE
    ? new URL(env.MCP_OAUTH_LEGACY_AUDIENCE)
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
    translatorEnabled: env.MCP_OAUTH_TRANSLATOR_ENABLED,
    upstreamTimeoutMs: env.MCP_OAUTH_UPSTREAM_TIMEOUT_MS,
    createVerifier: ({ resource: verifierResource, audiences: verifierAudiences, jwks }) =>
      new SupabaseOAuthVerifier({
        issuerUrl: issuer,
        audiences: verifierAudiences,
        resource: verifierResource,
        jwks,
      }),
  };
}

function validateOAuthResourceUrl(resource: URL, serverUrl: URL) {
  if (normalizeUrlForComparison(resource) !== normalizeUrlForComparison(serverUrl)) {
    throw new Error(
      'MCP_OAUTH_AUDIENCE must match MCP_SERVER_URL, allowing only a trailing-slash difference.'
    );
  }
}

function normalizeUrlForComparison(url: URL) {
  return url.href.endsWith('/') ? url.href.slice(0, -1) : url.href;
}

function resolveAllowedHostnames(serverUrl: URL) {
  if (env.MCP_ALLOWED_HOSTS !== undefined) {
    const hosts = parseCsvList(env.MCP_ALLOWED_HOSTS).map(entry => entry.toLowerCase());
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

function resolveAllowedOrigins(serverUrl: URL) {
  if (env.MCP_ALLOWED_ORIGINS !== undefined) {
    const origins = parseCsvList(env.MCP_ALLOWED_ORIGINS);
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

function parseCsvList(value: string) {
  return value
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);
}
