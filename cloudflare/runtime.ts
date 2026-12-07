import type { ExecutionContext as HonoExecutionContext } from 'hono';

import { parseEnv } from '../src/env.js';
import { createHttpApp, type HttpApp } from '../src/http-app.js';
import {
  isHttpsOrLoopbackUrl,
  type OAuthRateLimiter,
  type OAuthRateLimiterEndpoint,
} from '../src/oauth-router.js';
import { resolveRuntimeConfig, toHttpAppConfig } from '../src/runtime-config.js';
import { wrapReadableStreamWithSettlement } from '../src/utils/http-body.js';

export const WORKERS_OAUTH_RATE_LIMIT_PERIOD_SECONDS = 60;

export type WorkerRateLimitBinding = {
  limit(options: { key: string }): Promise<{ success: boolean }>;
};

export type WorkerServiceBinding = {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
};

export type WorkerEnvironment = {
  OAUTH_AUTHORIZE_LIMITER?: WorkerRateLimitBinding;
  OAUTH_REGISTER_LIMITER?: WorkerRateLimitBinding;
  OAUTH_TOKEN_LIMITER?: WorkerRateLimitBinding;
  PRESSCART_API?: WorkerServiceBinding;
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
  bindingsByRequest: WeakMap<Request, RequiredRateLimitBindings>;
  apiFetchByRequest: WeakMap<Request, typeof fetch>;
  httpApp: HttpApp;
  activeRequests: number;
  pendingClose: boolean;
  closed: boolean;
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
  return isHttpsOrLoopbackUrl(request.url);
}

export function createWorkerRuntime(options: WorkerRuntimeOptions = {}): WorkerRuntimeHandler {
  const createApp = options.createApp ?? createHttpApp;
  let cached: CachedWorkerRuntime | undefined;

  function closeReplacedRuntimeIfIdle(
    runtime: CachedWorkerRuntime,
    context?: WorkerExecutionContext,
  ): void {
    if (!runtime.pendingClose || runtime.activeRequests !== 0 || runtime.closed) {
      return;
    }
    runtime.closed = true;
    let closePromise: Promise<unknown>;
    try {
      closePromise = Promise.resolve(runtime.httpApp.close()).catch(() => undefined);
    } catch {
      return;
    }
    if (typeof context?.waitUntil === 'function') {
      context.waitUntil(closePromise);
    }
  }

  function getOrBuildRuntime(
    environment: WorkerEnvironment,
    context: WorkerExecutionContext,
  ): CachedWorkerRuntime {
    const envStrings = extractWorkerEnvStrings(environment);
    const fingerprint = computeEnvFingerprint(envStrings);

    if (cached !== undefined && cached.fingerprint === fingerprint) {
      return cached;
    }

    const appEnv = parseEnv(envStrings);
    const requiresRateLimiters =
      appEnv.MCP_OAUTH_ENABLED && appEnv.MCP_OAUTH_TRANSLATOR_ENABLED;
    if (requiresRateLimiters) {
      requireWorkersRateLimitBindings(environment);
    }

    const runtime = resolveRuntimeConfig(appEnv, { edgeMode: true });
    const bindingsByRequest = new WeakMap<Request, RequiredRateLimitBindings>();
    const apiFetchByRequest = new WeakMap<Request, typeof fetch>();
    const rateLimiter = requiresRateLimiters
      ? createWorkersOAuthRateLimiter(bindingsByRequest)
      : undefined;

    const httpApp = createApp(
      toHttpAppConfig(runtime, {
        rateLimiter,
        resolveClientIp: resolveWorkerClientIp,
        resolvePresscartApiFetch: request => apiFetchByRequest.get(request),
        isSecureRequest: isWorkerRequestSecure,
      }),
    );

    const previous = cached;
    cached = {
      fingerprint,
      requiresRateLimiters,
      bindingsByRequest,
      apiFetchByRequest,
      httpApp,
      activeRequests: 0,
      pendingClose: false,
      closed: false,
    };
    if (previous !== undefined) {
      previous.pendingClose = true;
      closeReplacedRuntimeIfIdle(previous, context);
    }
    return cached;
  }

  return {
    async fetch(request, environment, context) {
      const runtime = getOrBuildRuntime(environment, context);
      const requestBindings = runtime.requiresRateLimiters
        ? requireWorkersRateLimitBindings(environment)
        : undefined;
      const apiBinding = isServiceBinding(environment.PRESSCART_API)
        ? environment.PRESSCART_API
        : undefined;
      if (requestBindings !== undefined) {
        runtime.bindingsByRequest.set(request, requestBindings);
      }
      if (apiBinding !== undefined) {
        runtime.apiFetchByRequest.set(request, (input, init) =>
          apiBinding.fetch(
            input as Parameters<WorkerServiceBinding['fetch']>[0],
            init as Parameters<WorkerServiceBinding['fetch']>[1],
          ),
        );
      }

      const executionCtx: HonoExecutionContext = {
        waitUntil(promise) {
          context.waitUntil(promise);
        },
        passThroughOnException() {
          context.passThroughOnException?.();
        },
        props: context.props ?? {},
      };

      runtime.activeRequests += 1;
      let released = false;
      const releaseRuntime = () => {
        if (released) {
          return;
        }
        released = true;
        if (apiBinding !== undefined) {
          runtime.apiFetchByRequest.delete(request);
        }
        runtime.activeRequests -= 1;
        closeReplacedRuntimeIfIdle(runtime, context);
      };

      let holdingForStream = false;
      try {
        const response = await runtime.httpApp.app.fetch(request, environment, executionCtx);
        const body = response.body;
        if (
          body !== null &&
          (response.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')
        ) {
          const wrappedResponse = wrapSseResponseForRuntimeRelease(response, body, releaseRuntime);
          holdingForStream = true;
          return wrappedResponse;
        }
        return response;
      } finally {
        if (requestBindings !== undefined) {
          runtime.bindingsByRequest.delete(request);
        }
        if (!holdingForStream) {
          releaseRuntime();
        }
      }
    },
    scheduled(_controller, _environment, _context) {
      // Stage 1 rollback safety: no-op handler absorbs any in-flight cron ticks while
      // Cloudflare propagates `triggers.crons: []` removal (up to ~15 minutes).
    },
  };
}

function wrapSseResponseForRuntimeRelease(
  response: Response,
  body: ReadableStream<Uint8Array>,
  onSettled: () => void,
): Response {
  const wrappedBody = wrapReadableStreamWithSettlement(body, onSettled);

  return new Response(wrappedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function isRateLimitBinding(value: unknown): value is WorkerRateLimitBinding {
  return (
    typeof value === 'object' &&
    value !== null &&
    'limit' in value &&
    typeof (value as { limit?: unknown }).limit === 'function'
  );
}

function isServiceBinding(value: unknown): value is WorkerServiceBinding {
  return (
    typeof value === 'object' &&
    value !== null &&
    'fetch' in value &&
    typeof (value as { fetch?: unknown }).fetch === 'function'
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
  bindingsByRequest: WeakMap<Request, RequiredRateLimitBindings>,
): OAuthRateLimiter {
  return {
    async limit(endpoint, key, request) {
      const bindings = request === undefined ? undefined : bindingsByRequest.get(request);
      if (bindings === undefined) {
        throw new Error('Workers OAuth rate-limit bindings are unavailable.');
      }
      const outcome = await bindings[endpoint].limit({ key });
      return {
        success: outcome.success,
        retryAfterSeconds: WORKERS_OAUTH_RATE_LIMIT_PERIOD_SECONDS,
      };
    },
  };
}
