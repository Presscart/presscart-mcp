import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

import express, { type Express, type Request, type RequestHandler, type Response, type Router } from 'express';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import type { PostHogMcpAnalyticsClient } from './analytics.js';
import { PresscartApiClient, PresscartApiError, type TokenSessionResponse } from './api.js';
import type { DirectoryProfile, DirectoryProfileId } from './directory/policy.js';
import { HttpError, createHttpRouteErrorHandler } from './http-route-errors.js';
import {
  createOAuthHttpLayer,
  validateOAuthSessionAuth,
  type OAuthResourceGuard,
} from './oauth-http.js';
import { resolveDirectoryResource } from './oauth-protocol.js';
import { createDirectoryMcpServer, createPresscartMcpServer } from './server.js';
import { createSupabaseJwkSet, type SupabaseJwkSet } from './supabase-oauth.js';
import { pruneExpiredEntries, setBoundedTtlEntry } from './utils/bounded-cache.js';
import { formatHostForOrigin, isLoopbackHostname } from './utils/network.js';
import type { ServerOptions } from './utils/tool-context.js';
import { createServerCardHandler, SERVER_CARD_PATH_SUFFIX } from './server-card.js';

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
  sessionIdleTtlMs: number;
  maxSessions?: number;
  maxTokenCacheEntries?: number;
  presscartApiUrl: string;
  presscartApiTimeoutMs: number;
  directoryProfiles?: readonly DirectoryProfile[];
  oauth?: HttpAppOAuthConfig;
  // Served at OPENAI_APPS_CHALLENGE_PATH for OpenAI plugin-portal domain verification.
  openaiAppsChallengeToken?: string;
  analytics?: PostHogMcpAnalyticsClient;
  now?: () => number;
};

export type SessionProfile = 'legacy' | DirectoryProfileId;

export type SessionState = {
  transport: StreamableHTTPServerTransport;
  authInfo?: AuthInfo;
  // Fixed from the route the session was initialized on; nothing in the request changes it.
  profile: SessionProfile;
  lastSeenAtMs: number;
};

type McpEndpoint = {
  path: string;
  profile: SessionProfile;
  guard?: OAuthResourceGuard;
  createServer: (options: ServerOptions) => McpServer;
};

export type HttpApp = {
  app: Express;
  sessions: ReadonlyMap<string, SessionState>;
  cleanupExpiredState: (nowMs?: number) => void;
  stopAcceptingNewSessions: () => void;
  closeAllSessions: () => Promise<void>;
};

const PRESSCART_TOKEN_HEADER = 'x-presscart-api-token';
const TOKEN_CACHE_TTL_MS = 60_000;
const MAX_SESSIONS = 10_000;
const MAX_TOKEN_CACHE_ENTRIES = 5_000;
const MCP_JSON_BODY_LIMIT = '100kb';
const LOCALHOST_ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const OPENAI_APPS_CHALLENGE_PATH = '/.well-known/openai-apps-challenge';
const MCP_CORS_ALLOWED_METHODS = 'GET, POST, DELETE, OPTIONS';
const MCP_CORS_ALLOWED_HEADERS = [
  'accept',
  'authorization',
  'content-type',
  'mcp-protocol-version',
  'mcp-session-id',
].join(', ');
const MCP_CORS_EXPOSED_HEADERS = [
  'mcp-protocol-version',
  'mcp-session-id',
  'www-authenticate',
].join(', ');

export function createHttpApp(config: HttpAppConfig): HttpApp {
  const sessions = new Map<string, SessionState>();
  const tokenCache = new Map<string, { authInfo: AuthInfo; verifiedAtMs: number }>();
  const allowedOrigins = config.allowedOrigins.map(origin => origin.trim()).filter(Boolean);
  const allowedOriginSet = new Set(allowedOrigins);
  const maxSessions = Math.max(1, config.maxSessions ?? MAX_SESSIONS);
  const maxTokenCacheEntries = Math.max(1, config.maxTokenCacheEntries ?? MAX_TOKEN_CACHE_ENTRIES);
  const now = config.now ?? Date.now;
  const oauthEnabled = config.oauth !== undefined;
  const directoryProfiles = config.directoryProfiles ?? [];
  let acceptingNewSessions = true;

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  const hostValidation = resolveHostValidationMiddleware(config.host, config.allowedHosts);
  if (hostValidation !== undefined) {
    app.use(hostValidation);
  }

  const guards = new Map<SessionProfile, OAuthResourceGuard>();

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
    const oauthLayer = createOAuthHttpLayer({
      serverUrl: config.mcpServerUrl,
      protectedResources: [
        { resource: oauth.resource, verifier: canonicalVerifier },
        ...directoryResources,
      ],
      authorizationServer: new URL(config.mcpServerUrl.origin),
      upstreamIssuer: oauth.issuer,
      translatorEnabled: oauth.translatorEnabled,
      upstreamTimeoutMs: oauth.upstreamTimeoutMs,
    });

    app.use(oauthLayer.router);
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

  const endpoints: McpEndpoint[] = [
    {
      path: '/mcp',
      profile: 'legacy',
      guard: guards.get('legacy'),
      createServer: options => createPresscartMcpServer(options, config.analytics),
    },
    ...directoryProfiles.map((profile): McpEndpoint => ({
      path: profile.path,
      profile: profile.id,
      guard: guards.get(profile.id),
      createServer: options => createDirectoryMcpServer(profile, options, config.analytics),
    })),
  ];
  const mcpPaths = new Set(endpoints.map(endpoint => endpoint.path));

  // Legacy /mcp keeps Express's default matching (case-insensitive, non-strict) for
  // existing clients. Each directory endpoint is mounted on an exact-path router so
  // undeclared case/slash variants fall through to the 404 handler instead of
  // reaching the profile. Mounted in place, so middleware order is unchanged.
  function mountEndpointRouter(endpoint: McpEndpoint): Router {
    const router = endpoint.profile === 'legacy'
      ? express.Router()
      : express.Router({ caseSensitive: true, strict: true });
    app.use(router);
    return router;
  }

  // Public discovery metadata for the canonical endpoint. Mounted before the /mcp CORS and Origin
  // checks, which would refuse the cross-origin browser reads the Server Card spec requires.
  const serverCard = createServerCardHandler(config.mcpServerUrl);
  app.get(`/mcp${SERVER_CARD_PATH_SUFFIX}`, serverCard);
  app.options(`/mcp${SERVER_CARD_PATH_SUFFIX}`, serverCard);

  // app.use('/mcp') also matches every /mcp/<profile> path.
  const handleMcpPreflight = createMcpPreflightHandler(oauthEnabled);
  app.use('/mcp', applyMcpCorsHeaders(allowedOriginSet));
  for (const endpoint of endpoints) {
    mountEndpointRouter(endpoint).options(
      endpoint.path,
      validateOriginHeader(allowedOriginSet),
      handleMcpPreflight,
    );
  }
  app.use('/mcp', validateOriginHeader(allowedOriginSet));
  // Scoped to /mcp so OAuth endpoints (/oauth/register 32 KB JSON, /oauth/token 16 KB form)
  // enforce their own parsers and RFC 6749/7591 error formats without shadowing.
  app.use('/mcp', express.json({ limit: MCP_JSON_BODY_LIMIT }));

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  if (config.openaiAppsChallengeToken) {
    app.use(createOpenAiAppsChallengeRouter(config.openaiAppsChallengeToken));
  }

  for (const endpoint of endpoints) {
    mountMcpEndpoint(endpoint);
  }

  app.use(createHttpRouteErrorHandler({
    logRouteError,
    resourceMetadataUrl: guards.get('legacy')?.resourceMetadataUrl,
  }));

  app.use((req, res) => {
    if (mcpPaths.has(req.path) || req.path.toLowerCase().replace(/\/+$/, '') === '/mcp') {
      sendJsonRpcError(res, 405, -32000, 'Method not allowed');
      return;
    }

    res.status(404).json({ error: 'Not found' });
  });

  function mountMcpEndpoint(endpoint: McpEndpoint) {
    // Fail closed: with OAuth on, an endpoint without a bearer guard would be served unauthenticated.
    if (oauthEnabled && endpoint.guard === undefined) {
      throw new Error(`Missing OAuth bearer guard for MCP endpoint "${endpoint.path}".`);
    }
    const auth = endpoint.guard ? [endpoint.guard.bearerAuth] : [];
    // Route-level error handler so OAuth session errors name this route's metadata.
    const routeErrorHandler = createHttpRouteErrorHandler({
      logRouteError,
      resourceMetadataUrl: endpoint.guard?.resourceMetadataUrl,
    });

    // A session is only visible on the route whose profile it was created with; a
    // mismatch is indistinguishable from an unknown session.
    const findSession = (sessionId: string) => {
      const session = sessions.get(sessionId);
      return session?.profile === endpoint.profile ? session : undefined;
    };

    const handlePost: RequestHandler = async (req, res, next) => {
      try {
        if (oauthEnabled) {
          rejectLegacyPresscartHeader(req, endpoint.path);
        }

        const sessionId = readHeader(req, 'mcp-session-id');
        const existingSession = sessionId ? findSession(sessionId) : undefined;

        if (sessionId && !existingSession) {
          sendJsonRpcError(res, 404, -32001, 'Session not found');
          return;
        }

        if (!sessionId && isInitializeRequest(req.body) && !acceptingNewSessions) {
          sendJsonRpcError(res, 503, -32000, 'Server is shutting down');
          return;
        }

        const authInfo = oauthEnabled
          ? req.auth
          : await resolveLegacyRequestAuthInfo(req, existingSession);

        if (sessionId && sessions.get(sessionId) !== existingSession) {
          sendJsonRpcError(res, 404, -32001, 'Session not found');
          return;
        }

        if (oauthEnabled && existingSession) {
          existingSession.authInfo = validateOAuthSessionAuth(existingSession.authInfo, authInfo);
        }

        req.auth = authInfo;

        if (existingSession && sessionId) {
          touchSession(sessionId, existingSession);
          await existingSession.transport.handleRequest(req, res, req.body);
          return;
        }

        if (!isInitializeRequest(req.body)) {
          sendJsonRpcError(res, 400, -32000, 'Bad Request: Mcp-Session-Id header is required');
          return;
        }

        if (!acceptingNewSessions) {
          sendJsonRpcError(res, 503, -32000, 'Server is shutting down');
          return;
        }

        const transport = createTransport(req.auth, endpoint.profile);
        const server = endpoint.createServer({
          getSessionAuthInfo: sid => (sid ? findSession(sid)?.authInfo : undefined),
        });

        await server.connect(transport);
        if (!acceptingNewSessions) {
          await transport.close().catch(() => undefined);
          sendJsonRpcError(res, 503, -32000, 'Server is shutting down');
          return;
        }
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        next(error);
      }
    };

    const handleSessionRequest: RequestHandler = async (req, res, next) => {
      try {
        if (oauthEnabled) {
          rejectLegacyPresscartHeader(req, endpoint.path);
        }

        const sessionId = readHeader(req, 'mcp-session-id');
        if (!sessionId) {
          sendJsonRpcError(res, 400, -32000, 'Bad Request: Mcp-Session-Id header is required');
          return;
        }

        const existingSession = findSession(sessionId);
        if (!existingSession) {
          sendJsonRpcError(res, 404, -32001, 'Session not found');
          return;
        }

        req.auth = oauthEnabled
          ? req.auth
          : await resolveLegacyRequestAuthInfo(req, existingSession);

        if (sessions.get(sessionId) !== existingSession) {
          sendJsonRpcError(res, 404, -32001, 'Session not found');
          return;
        }

        if (oauthEnabled) {
          existingSession.authInfo = validateOAuthSessionAuth(existingSession.authInfo, req.auth);
        }

        touchSession(sessionId, existingSession);
        await existingSession.transport.handleRequest(req, res);
      } catch (error) {
        next(error);
      }
    };

    const router = mountEndpointRouter(endpoint);
    router.post(endpoint.path, ...auth, handlePost, routeErrorHandler);
    router.get(endpoint.path, ...auth, handleSessionRequest, routeErrorHandler);
    router.delete(endpoint.path, ...auth, handleSessionRequest, routeErrorHandler);
  }

  function createTransport(authInfo: AuthInfo | undefined, profile: SessionProfile) {
    let transport: StreamableHTTPServerTransport;
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableDnsRebindingProtection: true,
      allowedOrigins,
      onsessioninitialized: initializedSessionId => {
        if (!acceptingNewSessions) {
          void transport.close().catch(() => undefined);
          return;
        }
        if (sessions.size >= maxSessions && !sessions.has(initializedSessionId)) {
          cleanupExpiredState();
          while (sessions.size >= maxSessions) {
            const oldestSessionId = sessions.keys().next().value;
            if (oldestSessionId === undefined) break;
            const oldestSession = sessions.get(oldestSessionId);
            sessions.delete(oldestSessionId);
            if (oldestSession) {
              void oldestSession.transport.close().catch(error => {
                logServerEvent('warn', 'Failed to close evicted MCP session.', {
                  error: readErrorMessage(error),
                });
              });
            }
          }
        }
        sessions.set(initializedSessionId, {
          transport,
          authInfo,
          profile,
          lastSeenAtMs: now(),
        });
      },
    });

    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid) sessions.delete(sid);
    };

    return transport;
  }

  function touchSession(sessionId: string, session: SessionState) {
    if (sessions.get(sessionId) !== session) return;
    session.lastSeenAtMs = now();
    sessions.delete(sessionId);
    sessions.set(sessionId, session);
  }

  async function resolveLegacyRequestAuthInfo(
    req: Request,
    existingSession: SessionState | undefined
  ): Promise<AuthInfo | undefined> {
    const authorization = readHeader(req, 'authorization');
    if (authorization) {
      throw new HttpError(
        400,
        'Authorization is reserved for MCP OAuth. Use X-Presscart-API-Token to provide the upstream Presscart credential.'
      );
    }

    const providedToken = readHeader(req, PRESSCART_TOKEN_HEADER);
    if (!providedToken) {
      return existingSession?.authInfo;
    }

    if (
      existingSession?.authInfo
      && !constantTimeEqual(existingSession.authInfo.token, providedToken)
    ) {
      throw new HttpError(
        400,
        'X-Presscart-API-Token does not match the credential bound to the active MCP session.'
      );
    }

    const authInfo = await verifyPresscartToken(providedToken);

    if (existingSession && !existingSession.authInfo) {
      existingSession.authInfo = authInfo;
    }

    return existingSession?.authInfo ?? authInfo;
  }

  async function verifyPresscartToken(token: string): Promise<AuthInfo> {
    const cacheKey = hashToken(token);
    const cached = tokenCache.get(cacheKey);
    if (cached !== undefined) {
      if (!isTokenCacheEntryExpired(cached, now())) {
        return cached.authInfo;
      }
      tokenCache.delete(cacheKey);
    }

    const api = new PresscartApiClient(
      config.presscartApiUrl,
      token,
      config.presscartApiTimeoutMs,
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

    setBoundedTtlEntry(
      tokenCache,
      cacheKey,
      { authInfo, verifiedAtMs: nowMs },
      maxTokenCacheEntries,
      entry => isTokenCacheEntryExpired(entry, nowMs),
    );
    return authInfo;
  }

  function cleanupExpiredState(nowMs = now()) {
    for (const [sessionId, session] of sessions.entries()) {
      if (nowMs - session.lastSeenAtMs <= config.sessionIdleTtlMs) continue;

      sessions.delete(sessionId);
      logServerEvent('info', 'Closed idle MCP session.', {
        sessionId,
        idleMs: nowMs - session.lastSeenAtMs,
        ttlMs: config.sessionIdleTtlMs,
      });
      void session.transport.close().catch(error => {
        logServerEvent('warn', 'Failed to close idle MCP session.', { error: readErrorMessage(error) });
      });
    }

    pruneExpiredEntries(tokenCache, entry => isTokenCacheEntryExpired(entry, nowMs));
  }

  function stopAcceptingNewSessions() {
    acceptingNewSessions = false;
  }

  async function closeAllSessions() {
    acceptingNewSessions = false;
    for (const [sessionId, session] of [...sessions.entries()]) {
      sessions.delete(sessionId);
      try {
        await session.transport.close();
      } catch {
        // Ignore shutdown cleanup errors.
      }
    }
  }

  return { app, sessions, cleanupExpiredState, stopAcceptingNewSessions, closeAllSessions };
}

// OpenAI's plugin portal verifies the MCP hostname by fetching this path from the
// host's origin and expecting the bare token: plain text, no JSON, no trailing newline.
// Public and unauthenticated by design; exact-path so only the declared URL answers.
function createOpenAiAppsChallengeRouter(token: string): Router {
  const router = express.Router({ caseSensitive: true, strict: true });
  router
    .route(OPENAI_APPS_CHALLENGE_PATH)
    .get((_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.type('text/plain').send(token);
    })
    .all((_req, res) => {
      res.setHeader('Allow', 'GET, HEAD');
      res.status(405).json({ error: 'Method not allowed' });
    });
  return router;
}

function rejectLegacyPresscartHeader(req: Request, path: string) {
  if (readHeader(req, PRESSCART_TOKEN_HEADER)) {
    throw new HttpError(
      400,
      `X-Presscart-API-Token is not accepted on ${path} when MCP OAuth is enabled.`
    );
  }
}

function isTokenCacheEntryExpired(
  entry: { verifiedAtMs: number },
  nowMs: number,
): boolean {
  return nowMs - entry.verifiedAtMs >= TOKEN_CACHE_TTL_MS;
}

function resolveHostValidationMiddleware(
  host: string,
  allowedHosts: readonly string[] | undefined,
): RequestHandler | undefined {
  if (allowedHosts !== undefined) {
    const normalized = new Set<string>();
    for (const entry of allowedHosts) {
      const formatted = formatHostForOrigin(entry);
      if (!formatted) continue;
      normalized.add(formatted);
    }
    return createHostHeaderValidation(normalized);
  }

  const normalizedHost = host.trim().toLowerCase();
  if (isLoopbackHostname(normalizedHost)) {
    const formattedHost = formatHostForOrigin(normalizedHost);
    return createHostHeaderValidation(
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

  return undefined;
}

function createHostHeaderValidation(allowedHostnames: ReadonlySet<string>): RequestHandler {
  return (req, res, next) => {
    const hostHeader = readHeader(req, 'host');
    if (!hostHeader) {
      sendJsonRpcError(res, 403, -32000, 'Missing Host header');
      return;
    }

    const hostname = parseHostHeader(hostHeader);
    if (hostname === null) {
      sendJsonRpcError(res, 403, -32000, 'Invalid Host header');
      return;
    }

    if (!allowedHostnames.has(hostname)) {
      sendJsonRpcError(res, 403, -32000, 'Invalid Host');
      return;
    }

    next();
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

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('base64url');
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftDigest = createHash('sha256').update(left).digest();
  const rightDigest = createHash('sha256').update(right).digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function validateOriginHeader(allowed: ReadonlySet<string>) {
  return (req: Request, res: Response, next: () => void) => {
    const origin = readHeader(req, 'origin');
    if (!origin) {
      next();
      return;
    }

    if (!isAllowedOrigin(origin, allowed)) {
      sendJsonRpcError(res, 403, -32000, 'Invalid Origin header');
      return;
    }

    next();
  };
}

function applyMcpCorsHeaders(allowed: ReadonlySet<string>) {
  return (req: Request, res: Response, next: () => void) => {
    const origin = readHeader(req, 'origin');
    if (origin && isAllowedOrigin(origin, allowed)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Expose-Headers', MCP_CORS_EXPOSED_HEADERS);
      res.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
    }

    next();
  };
}

function createMcpPreflightHandler(oauthEnabled: boolean): RequestHandler {
  const allowedHeaders = new Set([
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

  return (req: Request, res: Response) => {
    const requestedHeaders = readHeader(req, 'access-control-request-headers');
    let allowHeaders = MCP_CORS_ALLOWED_HEADERS;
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

    res.setHeader('Access-Control-Allow-Methods', MCP_CORS_ALLOWED_METHODS);
    res.setHeader('Access-Control-Allow-Headers', allowHeaders);
    res.setHeader('Access-Control-Max-Age', '86400');
    res.status(204).send();
  };
}

function isAllowedOrigin(origin: string, allowed: ReadonlySet<string>) {
  return allowed.has(origin);
}

function readHeader(req: Request, key: string) {
  const value = req.headers[key];
  if (Array.isArray(value)) return value[0];
  return value;
}

function sendJsonRpcError(
  res: Response,
  statusCode: number,
  code: number,
  message: string
) {
  res.status(statusCode).json({
    jsonrpc: '2.0',
    error: { code, message },
    id: null,
  });
}

function logRouteError(req: Request, statusCode: number, error: unknown) {
  const level = statusCode >= 500 ? 'error' : 'warn';
  logServerEvent(level, 'MCP request failed.', {
    method: req.method,
    path: req.path,
    statusCode,
    error: readErrorMessage(error),
  });
}

function logServerEvent(
  level: 'info' | 'warn' | 'error',
  message: string,
  context: Record<string, unknown>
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
