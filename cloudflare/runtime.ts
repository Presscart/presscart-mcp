import type { ExecutionContext as HonoExecutionContext } from 'hono';

import type { PostHogMcpAnalyticsClient } from '../src/analytics.js';
import { parseEnv } from '../src/env.js';
import { createHttpApp, type HttpApp } from '../src/http-app.js';
import type { OAuthRateLimiter, OAuthRateLimiterEndpoint } from '../src/oauth-router.js';
import { resolveRuntimeConfig } from '../src/runtime-config.js';
import { isLoopbackHostname } from '../src/utils/network.js';

export const WORKERS_OAUTH_RATE_LIMIT_PERIOD_SECONDS = 60;

export type WorkerRateLimitBinding = {
  limit(options: { key: string }): Promise<{ success: boolean }>;
};

export type WorkerEnvironment = {
  OAUTH_AUTHORIZE_LIMITER?: WorkerRateLimitBinding;
  OAUTH_REGISTER_LIMITER?: WorkerRateLimitBinding;
  OAUTH_TOKEN_LIMITER?: WorkerRateLimitBinding;
};

export type WorkerExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?: () => void;
  props?: unknown;
};

export type WorkerRuntimeOptions = {
  createApp?: typeof createHttpApp;
};

export type WorkerRuntimeHandler = {
  fetch(
    request: Request,
    environment: WorkerEnvironment,
    context: WorkerExecutionContext,
  ): Promise<Response>;
  scheduled(
    controller: unknown,
    environment: WorkerEnvironment,
    context: WorkerExecutionContext,
  ): void;
};

type RequiredRateLimitBindings = Record<OAuthRateLimiterEndpoint, WorkerRateLimitBinding>;

type CachedWorkerRuntime = {
  fingerprint: string;
  requiresRateLimiters: boolean;
  bindingsBox: { current: RequiredRateLimitBindings | undefined };
  httpApp: HttpApp;
  analytics: PostHogMcpAnalyticsClient | undefined;
};

export function extractWorkerEnvStrings(environment: object): Record<string, string> {
  const envStrings: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (typeof value === 'string') {
      envStrings[key] = value;
    }
  }
  return envStrings;
}

export function computeEnvFingerprint(envStrings: Record<string, string>): string {
  const entries = Object.keys(envStrings)
    .sort()
    .map(key => [key, envStrings[key]]);
  return JSON.stringify(entries);
}

export function resolveWorkerClientIp(request: Request): string | undefined {
  const clientIp = request.headers.get('cf-connecting-ip')?.trim();
  return clientIp && clientIp.length > 0 ? clientIp : undefined;
}

export function isWorkerRequestSecure(request: Request): boolean {
  try {
    const url = new URL(request.url);
    return (
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && isLoopbackHostname(url.hostname))
    );
  } catch {
    return false;
  }
}

export function createWorkerRuntime(options: WorkerRuntimeOptions = {}): WorkerRuntimeHandler {
  const createApp = options.createApp ?? createHttpApp;
  let cached: CachedWorkerRuntime | undefined;

  function getOrBuildRuntime(environment: WorkerEnvironment): CachedWorkerRuntime {
    const envStrings = extractWorkerEnvStrings(environment);
    const fingerprint = computeEnvFingerprint(envStrings);

    if (cached !== undefined && cached.fingerprint === fingerprint) {
      if (cached.requiresRateLimiters) {
        cached.bindingsBox.current = requireWorkersRateLimitBindings(environment);
      }
      return cached;
    }

    const appEnv = parseEnv(envStrings);
    const requiresRateLimiters =
      appEnv.MCP_OAUTH_ENABLED && appEnv.MCP_OAUTH_TRANSLATOR_ENABLED;
    const initialBindings = requiresRateLimiters
      ? requireWorkersRateLimitBindings(environment)
      : undefined;

    const runtime = resolveRuntimeConfig(appEnv, { edgeMode: true });
    const bindingsBox: { current: RequiredRateLimitBindings | undefined } = {
      current: initialBindings,
    };
    const rateLimiter = requiresRateLimiters
      ? createWorkersOAuthRateLimiter(() => {
          if (bindingsBox.current === undefined) {
            throw new Error('Workers OAuth rate-limit bindings are unavailable.');
          }
          return bindingsBox.current;
        })
      : undefined;

    const httpApp = createApp({
      host: runtime.host,
      mcpServerUrl: runtime.mcpServerUrl,
      allowedHosts: runtime.allowedHosts,
      allowedOrigins: runtime.allowedOrigins,
      sessionIdleTtlMs: appEnv.MCP_SESSION_IDLE_TTL_MS,
      presscartApiUrl: runtime.runtimeEnv.presscartApiUrl,
      presscartApiTimeoutMs: runtime.runtimeEnv.presscartApiTimeoutMs,
      runtimeEnv: runtime.runtimeEnv,
      directoryProfiles: runtime.directoryProfiles,
      oauth: runtime.oauth,
      openaiAppsChallengeToken: runtime.openaiAppsChallengeToken,
      analytics: runtime.analytics,
      rateLimiter,
      resolveClientIp: resolveWorkerClientIp,
      isSecureRequest: isWorkerRequestSecure,
    });

    cached = {
      fingerprint,
      requiresRateLimiters,
      bindingsBox,
      httpApp,
      analytics: runtime.analytics,
    };
    return cached;
  }

  return {
    async fetch(request, environment, context) {
      const runtime = getOrBuildRuntime(environment);
      const executionCtx: HonoExecutionContext = {
        waitUntil(promise) {
          context.waitUntil(promise);
        },
        passThroughOnException() {
          context.passThroughOnException?.();
        },
        props: context.props ?? {},
      };
      return runtime.httpApp.app.fetch(request, environment, executionCtx);
    },
    scheduled(_controller, _environment, _context) {
      // Stage 1 rollback safety: no-op handler absorbs any in-flight cron ticks while
      // Cloudflare propagates `triggers.crons: []` removal (up to ~15 minutes).
    },
  };
}

function isRateLimitBinding(value: unknown): value is WorkerRateLimitBinding {
  return (
    typeof value === 'object' &&
    value !== null &&
    'limit' in value &&
    typeof (value as { limit?: unknown }).limit === 'function'
  );
}

function requireWorkersRateLimitBindings(
  environment: WorkerEnvironment,
): RequiredRateLimitBindings {
  const authorize = isRateLimitBinding(environment.OAUTH_AUTHORIZE_LIMITER)
    ? environment.OAUTH_AUTHORIZE_LIMITER
    : undefined;
  const register = isRateLimitBinding(environment.OAUTH_REGISTER_LIMITER)
    ? environment.OAUTH_REGISTER_LIMITER
    : undefined;
  const token = isRateLimitBinding(environment.OAUTH_TOKEN_LIMITER)
    ? environment.OAUTH_TOKEN_LIMITER
    : undefined;

  const missing: string[] = [];
  if (authorize === undefined) missing.push('OAUTH_AUTHORIZE_LIMITER');
  if (register === undefined) missing.push('OAUTH_REGISTER_LIMITER');
  if (token === undefined) missing.push('OAUTH_TOKEN_LIMITER');

  if (authorize === undefined || register === undefined || token === undefined) {
    throw new Error(
      `Missing required Cloudflare Workers OAuth rate-limit binding(s): ${missing.join(', ')}. Configure "ratelimits" in wrangler.jsonc when MCP_OAUTH_ENABLED=true and MCP_OAUTH_TRANSLATOR_ENABLED=true.`,
    );
  }

  return { authorize, register, token };
}

function createWorkersOAuthRateLimiter(
  getBindings: () => RequiredRateLimitBindings,
): OAuthRateLimiter {
  return {
    async limit(endpoint, key) {
      const binding = getBindings()[endpoint];
      const outcome = await binding.limit({ key });
      return {
        success: outcome.success,
        retryAfterSeconds: WORKERS_OAUTH_RATE_LIMIT_PERIOD_SECONDS,
      };
    },
  };
}
