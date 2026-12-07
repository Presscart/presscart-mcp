import {
  PROTOCOL_VERSION_META_KEY,
  createMcpHandler,
  isJsonContentType,
  type AuthInfo,
  type McpHttpHandler,
  type McpServer,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import {
  MCP_SESSION_HEADER,
  encodeSessionId,
  newSessionId,
  type McpAnalytics,
} from '@posthog/mcp';
import { Hono, type Context } from 'hono';

import type { PostHogMcpAnalyticsClient } from './analytics.js';
import { PresscartApiClient, PresscartApiError, type TokenSessionResponse } from './api.js';
import type { DirectoryProfile, DirectoryProfileId } from './directory/policy.js';
import { getProcessEnv } from './env.js';
import { classifyRequestPath, extractRawPathname } from './http-path.js';
import {
  HttpError,
  createHttpRouteErrorResponse,
  createJsonRpcErrorResponse,
} from './http-route-errors.js';
import { createOAuthHttpLayer, type OAuthResourceGuard } from './oauth-http.js';
import { resolveDirectoryResource } from './oauth-protocol.js';
import type { OAuthRateLimiter } from './oauth-router.js';
import {
  MODERN_PROTOCOL_VERSION,
  createServerCardHandler,
} from './server-card.js';
import {
  createDirectoryMcpServer,
  createPresscartMcpServerWithSkills,
  type CreateMcpServerOptions,
  type McpExchangeTracker,
} from './server.js';
import { createSupabaseJwkSet, type SupabaseJwkSet } from './supabase-oauth.js';
import { utf8ByteLength } from './utils/base64.js';
import { pruneExpiredEntries, setBoundedTtlEntry } from './utils/bounded-cache.js';
import { sha256Base64Url } from './utils/crypto.js';
import {
  HttpBodyError,
  decodeStrictUtf8,
  readBoundedBytes,
  wrapReadableStreamWithSettlement,
} from './utils/http-body.js';
import { isRecord } from './utils/is-record.js';
import { formatHostForOrigin, isLoopbackHostname } from './utils/network.js';
import type { RuntimeApiConfig } from './utils/tool-context.js';

export type OAuthVerifierFactory = (args: {
  resource: URL;
  audiences: readonly [URL, ...URL[]];
  jwks?: SupabaseJwkSet;
}) => OAuthTokenVerifier;

export type HttpAppOAuthConfig = {
  issuer: URL;
  resource: URL;
  audiences: readonly [URL, ...URL[]];
  translatorEnabled: boolean;
  upstreamTimeoutMs: number;
  createVerifier: OAuthVerifierFactory;
};

export type HttpAppConfig = {
  host: string;
  mcpServerUrl: URL;
  allowedHosts?: string[];
  allowedOrigins: string[];
  maxTokenCacheEntries?: number;
  presscartApiUrl: string;
  presscartApiTimeoutMs: number;
  runtimeEnv?: RuntimeApiConfig;
  directoryProfiles?: readonly DirectoryProfile[];
  oauth?: HttpAppOAuthConfig;
  // Served at /.well-known/openai-apps-challenge for OpenAI plugin-portal domain verification.
  openaiAppsChallengeToken?: string;
  analytics?: PostHogMcpAnalyticsClient;
  rateLimiter?: OAuthRateLimiter;
  resolveClientIp?: (request: Request) => string | undefined;
  resolvePresscartApiFetch?: (request: Request) => typeof fetch | undefined;
  isSecureRequest?: (request: Request) => boolean;
  onBackgroundWork?: (promise: Promise<void>) => void;
  now?: () => number;
};

export type SessionProfile = 'legacy' | DirectoryProfileId;

type McpEndpoint = {
  path: string;
  profile: SessionProfile;
  guard?: OAuthResourceGuard;
  handler: McpHttpHandler;
};

export type HttpApp = {
  app: Hono;
  fetch: (request: Request, rawPathname?: string) => Promise<Response>;
  validateHostHeader: (hostHeader: string | undefined) => Response | undefined;
  close: () => Promise<void>;
  cleanupExpiredState: (nowMs?: number) => void;
};

const PRESSCART_TOKEN_HEADER = 'x-presscart-api-token';
const TOKEN_CACHE_TTL_MS = 60_000;
const MAX_TOKEN_CACHE_ENTRIES = 5_000;
const MCP_JSON_BODY_LIMIT_BYTES = 100 * 1024;
const LOCALHOST_ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MCP_CORS_ALLOWED_METHODS = 'GET, POST, DELETE, OPTIONS';
const MCP_CORS_DEFAULT_ALLOWED_HEADERS = [
  'accept',
  'authorization',
  'content-type',
  'mcp-method',
  'mcp-name',
  'mcp-protocol-version',
  'mcp-session-id',
].join(', ');
const MCP_CORS_EXPOSED_HEADERS = [
  'mcp-protocol-version',
  'mcp-session-id',
  'www-authenticate',
].join(', ');
const MCP_CORS_VARY_HEADER =
  'Origin, Access-Control-Request-Method, Access-Control-Request-Headers';

export function createHttpApp(config: HttpAppConfig): HttpApp {
  const tokenCache = new Map<string, { authInfo: AuthInfo; verifiedAtMs: number }>();
  const rawTargetOverrides = new WeakMap<Request, string>();
  const exchangeTrackers = new WeakMap<Request, McpExchangeTracker>();
  const requestRuntimeEnvs = new WeakMap<Request, RuntimeApiConfig>();

  const allowedOrigins = config.allowedOrigins.map(origin => origin.trim()).filter(Boolean);
  const allowedOriginSet = new Set(allowedOrigins);
  const maxTokenCacheEntries = Math.max(1, config.maxTokenCacheEntries ?? MAX_TOKEN_CACHE_ENTRIES);
  const now = config.now ?? Date.now;
  const oauthEnabled = config.oauth !== undefined;
  const directoryProfiles = config.directoryProfiles ?? [];
  const runtimeEnv = resolveFallbackRuntimeEnv(config);
  const openaiAppsChallengeToken = config.openaiAppsChallengeToken?.length
    ? config.openaiAppsChallengeToken
    : undefined;
  let closed = false;

  const validateHostHeader = resolveHostValidator(config.host, config.allowedHosts);
  const guards = new Map<SessionProfile, OAuthResourceGuard>();

  let oauthLayer: ReturnType<typeof createOAuthHttpLayer> | undefined;
  if (config.oauth) {
    const oauth = config.oauth;
    if (directoryProfiles.length > 0 && oauth.resource.origin !== config.mcpServerUrl.origin) {
      throw new Error(
        `OAuth resource origin ${oauth.resource.origin} must equal the MCP server origin ${config.mcpServerUrl.origin} when directory profiles are enabled.`,
      );
    }

    const sharedJwks = createSupabaseJwkSet(oauth.issuer);
    const canonicalVerifier = oauth.createVerifier({
      resource: oauth.resource,
      audiences: oauth.audiences,
      jwks: sharedJwks,
    });
    const directoryResources = directoryProfiles.map(profile => {
      const resource = resolveDirectoryResource(oauth.resource, profile.path);
      // A directory route accepts only its own resource as the token audience.
      return {
        resource,
        verifier: oauth.createVerifier({ resource, audiences: [resource], jwks: sharedJwks }),
      };
    });

    oauthLayer = createOAuthHttpLayer({
      serverUrl: config.mcpServerUrl,
      protectedResources: [
        { resource: oauth.resource, verifier: canonicalVerifier },
        ...directoryResources,
      ],
      authorizationServer: new URL(config.mcpServerUrl.origin),
      upstreamIssuer: oauth.issuer,
      translatorEnabled: oauth.translatorEnabled,
      upstreamTimeoutMs: oauth.upstreamTimeoutMs,
      rateLimiter: config.rateLimiter,
      resolveClientIp: config.resolveClientIp,
      isSecureRequest: config.isSecureRequest,
      now,
    });

    const [canonicalGuard, ...directoryGuards] = oauthLayer.guards;
    guards.set('legacy', canonicalGuard);
    directoryProfiles.forEach((profile, index) => {
      const guard = directoryGuards[index];
      if (guard === undefined || guard.resource.href !== directoryResources[index]?.resource.href) {
        throw new Error(`Missing OAuth guard for directory profile "${profile.id}".`);
      }
      guards.set(profile.id, guard);
    });
  }

  const endpointsByProfile = new Map<SessionProfile, McpEndpoint>();

  function createMcpEndpoint(args: {
    path: string;
    profile: SessionProfile;
    guard: OAuthResourceGuard | undefined;
    createServer: (serverOptions: CreateMcpServerOptions) => McpServer | Promise<McpServer>;
  }): McpEndpoint {
    if (oauthEnabled && args.guard === undefined) {
      throw new Error(`Missing OAuth bearer guard for MCP endpoint "${args.path}".`);
    }
    return {
      path: args.path,
      profile: args.profile,
      guard: args.guard,
      handler: createMcpHandler(
        ctx => {
          const tracker = ctx.requestInfo ? exchangeTrackers.get(ctx.requestInfo) : undefined;
          const effectiveRuntimeEnv =
            (ctx.requestInfo ? requestRuntimeEnvs.get(ctx.requestInfo) : undefined) ?? runtimeEnv;
          const serverOptions = buildServerOptions(ctx.authInfo, effectiveRuntimeEnv, tracker);
          return args.createServer(serverOptions);
        },
        {
          legacy: 'stateless',
          maxRequestBodySize: MCP_JSON_BODY_LIMIT_BYTES,
          onerror: error => {
            logServerEvent('warn', 'MCP handler reported an error.', {
              path: args.path,
              error: readErrorMessage(error),
            });
          },
        },
      ),
    };
  }

  endpointsByProfile.set(
    'legacy',
    createMcpEndpoint({
      path: '/mcp',
      profile: 'legacy',
      guard: guards.get('legacy'),
      createServer: serverOptions => createPresscartMcpServerWithSkills(serverOptions, config.analytics),
    }),
  );

  for (const profile of directoryProfiles) {
    endpointsByProfile.set(
      profile.id,
      createMcpEndpoint({
        path: profile.path,
        profile: profile.id,
        guard: guards.get(profile.id),
        createServer: serverOptions => createDirectoryMcpServer(profile, serverOptions, config.analytics),
      }),
    );
  }

  const serverCardHandler = createServerCardHandler(config.mcpServerUrl);
  const preflightAllowedHeaders = buildPreflightAllowedHeaders(oauthEnabled);

  const app = new Hono();
  app.all('*', async c => {
    const request = c.req.raw;
    const rawTargetOverride = rawTargetOverrides.get(request);
    const scheduleBackgroundWork = config.onBackgroundWork ?? resolveExecutionCtxWaitUntil(c);
    return dispatchRequest(request, rawTargetOverride, scheduleBackgroundWork);
  });

  async function dispatchRequest(
    request: Request,
    rawTargetOverride: string | undefined,
    scheduleBackgroundWork: ((promise: Promise<void>) => void) | undefined,
  ): Promise<Response> {
    const hostRejection = validateHostHeader(request.headers.get('host') ?? undefined);
    if (hostRejection !== undefined) {
      return hostRejection;
    }

    const rawPathname =
      rawTargetOverride !== undefined
        ? extractRawPathname(rawTargetOverride)
        : extractRawPathname(request.url);

    const route = classifyRequestPath(rawPathname, {
      directoryProfiles,
      translatorEnabled: Boolean(config.oauth?.translatorEnabled),
      oauthEnabled,
      openaiAppsChallengeEnabled: openaiAppsChallengeToken !== undefined,
    });

    const method = request.method.toUpperCase();

    switch (route.kind) {
      case 'health': {
        if (method === 'GET') {
          return Response.json({ ok: true });
        }
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          });
        }
        return notFoundResponse();
      }

      case 'openai-apps-challenge': {
        if (openaiAppsChallengeToken === undefined) {
          return notFoundResponse();
        }
        return handleOpenAiAppsChallenge(method, openaiAppsChallengeToken);
      }

      case 'server-card': {
        return serverCardHandler(request);
      }

      case 'oauth-protected-resource':
      case 'oauth-authorization-server':
      case 'oauth-authorize':
      case 'oauth-register':
      case 'oauth-token': {
        if (oauthLayer === undefined) {
          return notFoundResponse();
        }
        const oauthResponse = await oauthLayer.router.handle(
          request,
          rawTargetOverride ?? rawPathname,
        );
        return oauthResponse ?? notFoundResponse();
      }

      case 'mcp': {
        const endpoint = endpointsByProfile.get(route.profile);
        if (endpoint === undefined) {
          return notFoundResponse();
        }
        return handleMcpEndpoint(request, endpoint, scheduleBackgroundWork);
      }

      case 'not-found': {
        return notFoundResponse();
      }
    }
  }

  async function handleMcpEndpoint(
    request: Request,
    endpoint: McpEndpoint,
    scheduleBackgroundWork: ((promise: Promise<void>) => void) | undefined,
  ): Promise<Response> {
    const origin = request.headers.get('origin');
    if (origin !== null && !allowedOriginSet.has(origin)) {
      return createJsonRpcErrorResponse(403, -32000, 'Invalid Origin header');
    }

    const corsOrigin = origin !== null && allowedOriginSet.has(origin) ? origin : undefined;
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS') {
      return createMcpPreflightResponse(request, preflightAllowedHeaders, corsOrigin);
    }

    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      return applyMcpCors(
        createJsonRpcErrorResponse(405, -32000, 'Method not allowed', { Allow: 'POST, OPTIONS' }),
        corsOrigin,
      );
    }

    try {
      if (closed) {
        return applyMcpCors(
          createJsonRpcErrorResponse(503, -32000, 'Server is shutting down'),
          corsOrigin,
        );
      }

      const presscartApiFetch = config.resolvePresscartApiFetch?.(request);
      const requestRuntimeEnv =
        presscartApiFetch !== undefined ? { ...runtimeEnv, presscartApiFetch } : runtimeEnv;

      let authInfo: AuthInfo | undefined;
      if (oauthEnabled) {
        rejectLegacyPresscartHeader(request, endpoint.path);
        const guard = endpoint.guard;
        if (guard === undefined) {
          throw new Error(`Missing OAuth bearer guard for MCP endpoint "${endpoint.path}".`);
        }
        const authResult = await guard.authenticate(request);
        if (authResult instanceof Response) {
          return applyMcpCors(authResult, corsOrigin);
        }
        authInfo = authResult;
      } else {
        authInfo = await resolveDirectApiTokenAuthInfo(request, requestRuntimeEnv);
      }

      if (method === 'GET' || method === 'DELETE') {
        const response = await endpoint.handler.fetch(request, { authInfo });
        return applyMcpCors(response, corsOrigin);
      }

      if (!isJsonContentType(request.headers.get('content-type'))) {
        const response = await endpoint.handler.fetch(request, { authInfo });
        return applyMcpCors(response, corsOrigin);
      }

      const parsedBody = await readBoundedMcpJsonBody(request);
      const forwardHeaders = new Headers(request.headers);

      let mintedLegacySessionToken: string | undefined;
      if (
        endpoint.profile === 'legacy' &&
        config.analytics !== undefined &&
        shouldMintLegacyPostHogSession(request.headers, parsedBody)
      ) {
        mintedLegacySessionToken = mintLegacyPostHogSessionToken(parsedBody);
        forwardHeaders.set(MCP_SESSION_HEADER, mintedLegacySessionToken);
      }

      const forwardRequest = new Request(request.url, {
        method: request.method,
        headers: forwardHeaders,
        signal: request.signal,
      });

      const shouldFlushPerRequest =
        config.analytics !== undefined && scheduleBackgroundWork !== undefined;
      const flushBarrier = shouldFlushPerRequest
        ? createAnalyticsFlushBarrier(scheduleBackgroundWork)
        : undefined;

      if (flushBarrier !== undefined) {
        exchangeTrackers.set(forwardRequest, flushBarrier.tracker);
      }
      if (presscartApiFetch !== undefined) {
        requestRuntimeEnvs.set(forwardRequest, requestRuntimeEnv);
      }

      let response: Response;
      try {
        response = await endpoint.handler.fetch(forwardRequest, { authInfo, parsedBody });
      } catch (error) {
        flushBarrier?.scheduleFlush(Promise.resolve());
        throw error;
      } finally {
        if (presscartApiFetch !== undefined) {
          requestRuntimeEnvs.delete(forwardRequest);
        }
      }

      if (flushBarrier !== undefined) {
        const { wrappedResponse, streamDone } = monitorSseCompletion(response);
        response = wrappedResponse;
        flushBarrier.scheduleFlush(streamDone);
      }

      return finalizeMcpResponse(response, {
        corsOrigin,
        legacySessionToken:
          mintedLegacySessionToken !== undefined &&
          response.status === 200 &&
          !response.headers.has(MCP_SESSION_HEADER)
            ? mintedLegacySessionToken
            : undefined,
      });
    } catch (error) {
      const errorResponse = createHttpRouteErrorResponse(request, error, {
        logRouteError,
        resourceMetadataUrl: endpoint.guard?.resourceMetadataUrl,
      });
      return applyMcpCors(errorResponse, corsOrigin);
    }
  }

  async function resolveDirectApiTokenAuthInfo(
    request: Request,
    requestRuntimeEnv: RuntimeApiConfig,
  ): Promise<AuthInfo | undefined> {
    if (request.headers.get('authorization')) {
      throw new HttpError(
        400,
        'Authorization is reserved for MCP OAuth. Use X-Presscart-API-Token to provide the upstream Presscart credential.',
      );
    }

    const providedToken = request.headers.get(PRESSCART_TOKEN_HEADER);
    if (!providedToken) {
      return undefined;
    }

    return verifyPresscartToken(providedToken, requestRuntimeEnv);
  }

  async function verifyPresscartToken(
    token: string,
    requestRuntimeEnv: RuntimeApiConfig,
  ): Promise<AuthInfo> {
    // Bypass shared tokenCache when a dynamic per-request fetcher (e.g. Workers Service Binding)
    // is active so a cached authorization from one upstream binding cannot satisfy another.
    const cacheKey =
      requestRuntimeEnv.presscartApiFetch === undefined ? await sha256Base64Url(token) : undefined;
    if (cacheKey !== undefined) {
      const cached = tokenCache.get(cacheKey);
      if (cached !== undefined) {
        if (!isTokenCacheEntryExpired(cached, now())) {
          return cached.authInfo;
        }
        tokenCache.delete(cacheKey);
      }
    }

    const api = new PresscartApiClient(
      requestRuntimeEnv.presscartApiUrl,
      token,
      requestRuntimeEnv.presscartApiTimeoutMs,
      requestRuntimeEnv.presscartApiFetch,
    );
    const session = await api.get<TokenSessionResponse>('/auth/token');

    if (session.source !== 'api_token') {
      throw new HttpError(401, 'Expected a Presscart API-token session.');
    }

    const nowMs = now();
    const authInfo: AuthInfo = {
      token,
      clientId: session.team_id,
      scopes: session.scopes,
      expiresAt: Math.floor(nowMs / 1000) + 300,
      extra: {
        ...session,
        presscart_api_token: token,
      },
    };

    if (cacheKey !== undefined) {
      setBoundedTtlEntry(
        tokenCache,
        cacheKey,
        { authInfo, verifiedAtMs: nowMs },
        maxTokenCacheEntries,
        entry => isTokenCacheEntryExpired(entry, nowMs),
      );
    }
    return authInfo;
  }

  async function fetchWithOptionalRawPathname(
    request: Request,
    rawPathname?: string,
  ): Promise<Response> {
    if (rawPathname !== undefined) {
      rawTargetOverrides.set(request, rawPathname);
    }
    try {
      return await app.fetch(request);
    } finally {
      if (rawPathname !== undefined) {
        rawTargetOverrides.delete(request);
      }
    }
  }

  function cleanupExpiredState(nowMs = now()) {
    pruneExpiredEntries(tokenCache, entry => isTokenCacheEntryExpired(entry, nowMs));
  }

  async function close() {
    closed = true;
    await Promise.allSettled(
      [...endpointsByProfile.values()].map(endpoint => endpoint.handler.close()),
    );
  }

  return {
    app,
    fetch: fetchWithOptionalRawPathname,
    validateHostHeader,
    close,
    cleanupExpiredState,
  };
}

export type AnalyticsFlushBarrier = {
  tracker: McpExchangeTracker;
  scheduleFlush: (streamDone: Promise<void>) => void;
};

/**
 * Coordinates per-request PostHog flushing in Workers (or any runtime providing background work):
 * waits for SSE stream completion, then dynamically drains all tracked MCP handler promises
 * (including any registered after `endpoint.handler.fetch` resolved) before flushing analytics.
 */
export function createAnalyticsFlushBarrier(
  scheduleBackgroundWork: (promise: Promise<void>) => void,
): AnalyticsFlushBarrier {
  let requestHandle: McpAnalytics | undefined;
  const handlerPromises: Promise<unknown>[] = [];
  let flushScheduled = false;

  const drainHandlers = async () => {
    while (handlerPromises.length > 0) {
      const batch = handlerPromises.splice(0, handlerPromises.length);
      await Promise.allSettled(batch);
    }
  };

  return {
    tracker: {
      setAnalyticsHandle(handle) {
        requestHandle = handle;
      },
      trackHandler(promise) {
        handlerPromises.push(promise);
      },
    },
    scheduleFlush(streamDone: Promise<void>) {
      if (flushScheduled) return;
      flushScheduled = true;
      const flushWork = streamDone
        .catch(() => undefined)
        .then(() => drainHandlers())
        .then(async () => {
          if (requestHandle !== undefined) {
            await requestHandle.flush();
          }
        })
        .catch(() => undefined);
      scheduleBackgroundWork(flushWork);
    },
  };
}

function resolveFallbackRuntimeEnv(config: HttpAppConfig): RuntimeApiConfig {
  if (config.runtimeEnv !== undefined) {
    return config.runtimeEnv;
  }

  let processEnv: ReturnType<typeof getProcessEnv> | undefined;
  try {
    processEnv = getProcessEnv();
  } catch {
    // Programmatic/Workers callers without process.env still use explicit config API settings.
  }

  return {
    presscartApiUrl: config.presscartApiUrl,
    presscartApiTimeoutMs: config.presscartApiTimeoutMs,
    ...(processEnv?.PRESSCART_APP_URL !== undefined
      ? { presscartAppUrl: processEnv.PRESSCART_APP_URL }
      : {}),
    ...(processEnv?.MCP_INTERNAL_AUTH_TOKEN !== undefined
      ? { mcpInternalAuthToken: processEnv.MCP_INTERNAL_AUTH_TOKEN }
      : {}),
  };
}

function buildServerOptions(
  authInfo: AuthInfo | undefined,
  runtimeEnv: RuntimeApiConfig | undefined,
  exchangeTracker: McpExchangeTracker | undefined,
): CreateMcpServerOptions {
  const hasPublisherTeam =
    typeof authInfo?.extra?.has_publisher_team === 'boolean'
      ? authInfo.extra.has_publisher_team
      : undefined;

  return {
    ...(runtimeEnv !== undefined ? { runtimeEnv } : {}),
    ...(hasPublisherTeam !== undefined ? { hasPublisherTeam } : {}),
    ...(exchangeTracker !== undefined ? { exchangeTracker } : {}),
  };
}

function resolveExecutionCtxWaitUntil(
  c: Context,
): ((promise: Promise<void>) => void) | undefined {
  try {
    const executionCtx = c.executionCtx;
    if (executionCtx && typeof executionCtx.waitUntil === 'function') {
      return promise => {
        executionCtx.waitUntil(promise);
      };
    }
  } catch {
    // Hono throws when c.executionCtx is accessed outside Cloudflare Workers.
  }
  return undefined;
}

function monitorSseCompletion(response: Response): {
  wrappedResponse: Response;
  streamDone: Promise<void>;
} {
  const contentType = response.headers.get('content-type') ?? '';
  if (response.body === null || !contentType.toLowerCase().includes('text/event-stream')) {
    return {
      wrappedResponse: response,
      streamDone: Promise.resolve(),
    };
  }

  let resolveDone = () => {};
  const streamDone = new Promise<void>(resolve => {
    resolveDone = resolve;
  });

  const monitoredBody = wrapReadableStreamWithSettlement(response.body, resolveDone);

  return {
    wrappedResponse: new Response(monitoredBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
    streamDone,
  };
}

function shouldMintLegacyPostHogSession(headers: Headers, parsedBody: unknown): boolean {
  if (headers.has(MCP_SESSION_HEADER) || headers.has('mcp-method')) {
    return false;
  }
  if (!isRecord(parsedBody) || parsedBody.method !== 'initialize') {
    return false;
  }
  const params = isRecord(parsedBody.params) ? parsedBody.params : undefined;
  const meta = isRecord(params?._meta) ? params._meta : undefined;
  if (meta !== undefined && PROTOCOL_VERSION_META_KEY in meta) {
    return false;
  }
  const requestedVersion =
    typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined;
  if (
    requestedVersion !== undefined &&
    (requestedVersion === 'draft' ||
      (/^\d{4}-\d{2}-\d{2}$/.test(requestedVersion) &&
        requestedVersion >= MODERN_PROTOCOL_VERSION))
  ) {
    return false;
  }
  return true;
}

function mintLegacyPostHogSessionToken(parsedBody: unknown): string {
  const params = isRecord(parsedBody) && isRecord(parsedBody.params) ? parsedBody.params : undefined;
  const clientInfo = isRecord(params?.clientInfo) ? params.clientInfo : undefined;
  return encodeSessionId({
    sessionId: newSessionId(),
    clientName: typeof clientInfo?.name === 'string' ? clientInfo.name : undefined,
    clientVersion: typeof clientInfo?.version === 'string' ? clientInfo.version : undefined,
    protocolVersion:
      typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined,
  });
}

async function readBoundedMcpJsonBody(request: Request): Promise<unknown> {
  try {
    const bytes = await readBoundedBytes(request, { maxBytes: MCP_JSON_BODY_LIMIT_BYTES });
    const text = decodeStrictUtf8(bytes);
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof HttpBodyError && error.code === 'too_large') {
      throw createBodyTooLargeError();
    }
    throw createInvalidJsonError();
  }
}

function createBodyTooLargeError() {
  return Object.assign(new Error('request entity too large'), {
    type: 'entity.too.large',
    status: 413,
    statusCode: 413,
  });
}

function createInvalidJsonError() {
  return Object.assign(new SyntaxError('Invalid JSON request body'), {
    type: 'entity.parse.failed',
    status: 400,
  });
}

function handleOpenAiAppsChallenge(method: string, token: string): Response {
  if (method === 'GET' || method === 'HEAD') {
    const headers = new Headers({
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(utf8ByteLength(token)),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    return new Response(method === 'HEAD' ? null : token, { status: 200, headers });
  }

  return Response.json(
    { error: 'Method not allowed' },
    {
      status: 405,
      headers: { Allow: 'GET, HEAD' },
    },
  );
}

function notFoundResponse(): Response {
  return Response.json({ error: 'Not found' }, { status: 404 });
}

function rejectLegacyPresscartHeader(request: Request, path: string) {
  if (request.headers.get(PRESSCART_TOKEN_HEADER)) {
    throw new HttpError(
      400,
      `X-Presscart-API-Token is not accepted on ${path} when MCP OAuth is enabled.`,
    );
  }
}

function isTokenCacheEntryExpired(
  entry: { verifiedAtMs: number },
  nowMs: number,
): boolean {
  return nowMs - entry.verifiedAtMs >= TOKEN_CACHE_TTL_MS;
}

function resolveHostValidator(
  host: string,
  allowedHosts: readonly string[] | undefined,
): (hostHeader: string | undefined) => Response | undefined {
  if (allowedHosts !== undefined) {
    const normalized = new Set<string>();
    for (const entry of allowedHosts) {
      const formatted = formatHostForOrigin(entry);
      if (!formatted) continue;
      normalized.add(formatted);
    }
    return createHostHeaderValidator(normalized);
  }

  const normalizedHost = host.trim().toLowerCase();
  if (isLoopbackHostname(normalizedHost)) {
    const formattedHost = formatHostForOrigin(normalizedHost);
    return createHostHeaderValidator(
      LOCALHOST_ALLOWED_HOSTS.has(formattedHost)
        ? LOCALHOST_ALLOWED_HOSTS
        : new Set([...LOCALHOST_ALLOWED_HOSTS, formattedHost]),
    );
  }

  if (normalizedHost === '0.0.0.0' || normalizedHost === '::') {
    console.warn(
      `Warning: Server is binding to ${host} without DNS rebinding protection. Consider using the allowedHosts option to restrict allowed hosts, or use authentication to protect your server.`,
    );
  }

  return () => undefined;
}

function createHostHeaderValidator(
  allowedHostnames: ReadonlySet<string>,
): (hostHeader: string | undefined) => Response | undefined {
  return hostHeader => {
    if (!hostHeader) {
      return createJsonRpcErrorResponse(403, -32000, 'Missing Host header');
    }

    const hostname = parseHostHeader(hostHeader);
    if (hostname === null) {
      return createJsonRpcErrorResponse(403, -32000, 'Invalid Host header');
    }

    if (!allowedHostnames.has(hostname)) {
      return createJsonRpcErrorResponse(403, -32000, 'Invalid Host');
    }

    return undefined;
  };
}

function parseHostHeader(hostHeader: string): string | null {
  if (hostHeader.length === 0 || /[\s@/?#\\,\u0000-\u001f\u007f]/.test(hostHeader)) {
    return null;
  }

  let rawHost: string;
  let rawPort: string | undefined;
  if (hostHeader.startsWith('[')) {
    const closeBracket = hostHeader.indexOf(']');
    if (closeBracket === -1) return null;
    rawHost = hostHeader.slice(0, closeBracket + 1);
    const rest = hostHeader.slice(closeBracket + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return null;
      rawPort = rest.slice(1);
    }
  } else {
    const colonIndex = hostHeader.indexOf(':');
    if (colonIndex === -1) {
      rawHost = hostHeader;
    } else {
      if (hostHeader.indexOf(':', colonIndex + 1) !== -1) return null;
      rawHost = hostHeader.slice(0, colonIndex);
      rawPort = hostHeader.slice(colonIndex + 1);
    }
  }

  if (rawHost.length === 0) return null;
  if (rawPort !== undefined) {
    if (!/^\d{1,5}$/.test(rawPort)) return null;
    const portNumber = Number(rawPort);
    if (portNumber < 1 || portNumber > 65535) return null;
  }

  try {
    const parsed = new URL(`http://${hostHeader}`);
    if (
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return null;
    }
    const normalizedHostname = parsed.hostname.toLowerCase();
    if (rawHost.toLowerCase() !== normalizedHostname) {
      return null;
    }
    return normalizedHostname;
  } catch {
    return null;
  }
}

function buildPreflightAllowedHeaders(oauthEnabled: boolean): ReadonlySet<string> {
  return new Set([
    'accept',
    'authorization',
    'content-type',
    'last-event-id',
    'mcp-method',
    'mcp-name',
    'mcp-protocol-version',
    'mcp-session-id',
    ...(oauthEnabled ? [] : [PRESSCART_TOKEN_HEADER]),
  ]);
}

function createMcpPreflightResponse(
  request: Request,
  allowedHeaders: ReadonlySet<string>,
  corsOrigin: string | undefined,
): Response {
  const requestedHeaders = request.headers.get('access-control-request-headers');
  let allowHeaders = MCP_CORS_DEFAULT_ALLOWED_HEADERS;
  if (requestedHeaders) {
    const matched: string[] = [];
    const seen = new Set<string>();
    for (const rawHeader of requestedHeaders.split(',')) {
      const normalized = rawHeader.trim().toLowerCase();
      if (normalized && allowedHeaders.has(normalized) && !seen.has(normalized)) {
        seen.add(normalized);
        matched.push(normalized);
      }
    }
    if (matched.length > 0) {
      allowHeaders = matched.join(', ');
    }
  }

  const headers = new Headers({
    'Access-Control-Allow-Methods': MCP_CORS_ALLOWED_METHODS,
    'Access-Control-Allow-Headers': allowHeaders,
    'Access-Control-Max-Age': '86400',
  });
  if (corsOrigin !== undefined) {
    headers.set('Access-Control-Allow-Origin', corsOrigin);
    headers.set('Access-Control-Expose-Headers', MCP_CORS_EXPOSED_HEADERS);
    headers.set('Vary', MCP_CORS_VARY_HEADER);
  }
  return new Response(null, { status: 204, headers });
}

function applyMcpCors(response: Response, corsOrigin: string | undefined): Response {
  return finalizeMcpResponse(response, { corsOrigin });
}

function finalizeMcpResponse(
  response: Response,
  options: {
    corsOrigin?: string;
    legacySessionToken?: string;
  },
): Response {
  if (options.corsOrigin === undefined && options.legacySessionToken === undefined) {
    return response;
  }
  const headers = new Headers(response.headers);
  if (options.legacySessionToken !== undefined) {
    headers.set('Mcp-Session-Id', options.legacySessionToken);
  }
  if (options.corsOrigin !== undefined) {
    headers.set('Access-Control-Allow-Origin', options.corsOrigin);
    headers.set('Access-Control-Expose-Headers', MCP_CORS_EXPOSED_HEADERS);
    headers.set('Vary', MCP_CORS_VARY_HEADER);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function logRouteError(request: Request, statusCode: number, error: unknown) {
  const level = statusCode >= 500 ? 'error' : 'warn';
  logServerEvent(level, 'MCP request failed.', {
    method: request.method,
    path: extractRawPathname(request.url),
    statusCode,
    error: readErrorMessage(error),
  });
}

function logServerEvent(
  level: 'info' | 'warn' | 'error',
  message: string,
  context: Record<string, unknown>,
) {
  const payload = JSON.stringify({ message, ...context });
  if (level === 'error') {
    console.error(payload);
    return;
  }

  // console.warn writes to stderr, which log platforms render as error-level;
  // routine events must go to stdout
  if (level === 'info') {
    console.info(payload);
    return;
  }

  console.warn(payload);
}

function readErrorMessage(error: unknown) {
  if (error instanceof PresscartApiError) {
    return `${error.message} (${error.status})`;
  }

  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }

  return String(error);
}
