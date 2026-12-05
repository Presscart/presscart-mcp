import { z } from 'zod';

import {
  OAUTH_AUTHORIZATION_SERVER_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_PROTECTED_RESOURCE_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_TOKEN_PATH,
  OPENID_CONFIGURATION_PATH,
  extractRawPathname,
  extractRawRequestTarget,
  matchCanonicalPath,
} from './http-path.js';
import {
  OAuthProtocolError,
  createAuthorizationServerMetadata,
  createProtectedResourceMetadata,
  parseAcceptedResource,
  parseFacadeScope,
  parseRedirectUri,
  translateRegistrationRequest,
  translateRegistrationResponse,
  translateTokenResponse,
  validateUpstreamIssuer,
} from './oauth-protocol.js';
import { concatBytes, decodeStrictBase64, encodeBase64, utf8ByteLength } from './utils/base64.js';
import { pruneExpiredEntries, setBoundedTtlEntry } from './utils/bounded-cache.js';
import { isIpv4, isLoopbackHostname } from './utils/network.js';

export type OAuthRateLimiterEndpoint = 'authorize' | 'register' | 'token';

export type OAuthRateLimitResult = {
  success: boolean;
  retryAfterSeconds: number;
};

export type OAuthRateLimiter = {
  limit(endpoint: OAuthRateLimiterEndpoint, key: string): Promise<OAuthRateLimitResult>;
};

export type OAuthRouterOptions = {
  // Ordered list: the canonical /mcp resource first, then each enabled directory resource.
  resources: readonly [URL, ...URL[]];
  authorizationServer: URL;
  upstreamIssuer: URL;
  translatorEnabled: boolean;
  upstreamTimeoutMs: number;
  fetchImpl?: typeof globalThis.fetch;
  now?: () => number;
  rateLimiter?: OAuthRateLimiter;
  resolveClientIp?: (request: Request) => string | undefined;
  isSecureRequest?: (request: Request) => boolean;
};

export type OAuthRouter = {
  handle: (request: Request, rawIncomingTarget?: string) => Promise<Response | undefined>;
};

const REQUEST_URL_LIMIT = 8 * 1024;
const FORM_BODY_LIMIT_BYTES = 16 * 1024;
const JSON_BODY_LIMIT_BYTES = 32 * 1024;
const UPSTREAM_RESPONSE_LIMIT = 64 * 1024;
const MAX_RATE_LIMIT_ENTRIES = 10_000;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const METADATA_CACHE_CONTROL = 'public, max-age=300';
const CANONICAL_METADATA_SUFFIXES = new Set(['', '/mcp']);
const RATE_LIMITS = {
  authorize: { max: 60, windowMs: 60_000 },
  register: { max: 20, windowMs: 60_000 },
  token: { max: 120, windowMs: 60_000 },
} as const;

const DISCOVERY_CORS_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['Access-Control-Allow-Origin', '*'],
  ['Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS'],
  ['Access-Control-Allow-Headers', 'content-type, accept'],
  ['Cache-Control', METADATA_CACHE_CONTROL],
];

const TRANSLATOR_CORS_RESPONSE_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['Access-Control-Allow-Origin', '*'],
  ['Access-Control-Expose-Headers', 'WWW-Authenticate, Retry-After'],
];

const TRANSLATOR_CORS_PREFLIGHT_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['Access-Control-Allow-Origin', '*'],
  ['Access-Control-Allow-Methods', 'POST, OPTIONS'],
  ['Access-Control-Allow-Headers', 'authorization, content-type'],
  ['Access-Control-Expose-Headers', 'WWW-Authenticate, Retry-After'],
  ['Access-Control-Max-Age', '86400'],
];

const authorizationParameters = new Set([
  'response_type',
  'client_id',
  'redirect_uri',
  'code_challenge',
  'code_challenge_method',
  'state',
  'resource',
  'scope',
  'prompt',
]);

// OIDC-defined prompt values; MCP clients such as Claude Code send prompt=consent
const promptValues = new Set(['none', 'login', 'consent', 'select_account']);

const textField = z.string().min(1);
const optionalClientFields = {
  client_id: textField.optional(),
  client_secret: textField.optional(),
  resource: textField.optional(),
  scope: z.string().optional(),
} as const;
const authorizationCodeTokenRequestSchema = z.strictObject({
  grant_type: z.literal('authorization_code'),
  code: textField,
  code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  redirect_uri: textField,
  ...optionalClientFields,
});
const refreshTokenRequestSchema = z.strictObject({
  grant_type: z.literal('refresh_token'),
  refresh_token: textField,
  ...optionalClientFields,
});
const tokenRequestSchema = z.discriminatedUnion('grant_type', [
  authorizationCodeTokenRequestSchema,
  refreshTokenRequestSchema,
]);
const upstreamErrorUriSchema = z.string().max(2_048).refine(isAllowedHttpUri);
const upstreamOAuthErrorSchema = z.object({
  error: z.string().min(1).max(128).regex(/^[A-Za-z0-9._~-]+$/),
  error_description: z.string().max(2_048).optional(),
  error_uri: upstreamErrorUriSchema.optional(),
}).loose();
const supabaseDcrValidationErrorSchema = z.object({
  code: z.literal(400),
  error_code: z.literal('validation_failed'),
  msg: z.string().min(1).max(2_048),
}).loose();
// Supabase Auth's native error body; the refresh path returns it instead of an OAuth error.
const supabaseAuthErrorSchema = z.object({
  code: z.number().int(),
  error_code: z.string().min(1),
  msg: z.string(),
}).loose();
// Supabase runs the access-token hook inside the refresh transaction, so a hook
// timeout or a concurrent-refresh conflict leaves the refresh token unconsumed:
// these are retryable, not a dead grant.
const retryableSupabaseTokenErrorCodes = new Set([
  'hook_timeout',
  'hook_timeout_after_retry',
  'conflict',
  'over_request_rate_limit',
]);

type OAuthErrorPayload = {
  error: string;
  error_description?: string;
  error_uri?: string;
};

type TokenRequest = z.infer<typeof tokenRequestSchema>;

class FacadeOAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly errorUri?: string,
  ) {
    super(message);
    this.name = 'FacadeOAuthError';
  }
}

class UpstreamOAuthError extends Error {
  constructor(
    readonly status: number,
    readonly payload: OAuthErrorPayload,
  ) {
    super('upstream authorization server rejected the request');
    this.name = 'UpstreamOAuthError';
  }
}

class RequestBodyError extends Error {
  constructor(readonly status: 400 | 413) {
    super('request body is invalid');
    this.name = 'RequestBodyError';
  }
}

export function createInMemoryOAuthRateLimiter(
  now: () => number = Date.now,
): OAuthRateLimiter {
  const buckets: Record<
    OAuthRateLimiterEndpoint,
    { entries: Map<string, { count: number; resetAt: number }>; checks: number }
  > = {
    authorize: { entries: new Map(), checks: 0 },
    register: { entries: new Map(), checks: 0 },
    token: { entries: new Map(), checks: 0 },
  };

  return {
    async limit(endpoint: OAuthRateLimiterEndpoint, key: string): Promise<OAuthRateLimitResult> {
      const bucket = buckets[endpoint];
      const config = RATE_LIMITS[endpoint];
      const currentTime = now();
      const isExpired = (candidate: { resetAt: number }) => candidate.resetAt <= currentTime;

      bucket.checks += 1;
      if (bucket.checks % 100 === 0) {
        pruneExpiredEntries(bucket.entries, isExpired);
      }

      const entry = bucket.entries.get(key);
      if (entry === undefined || isExpired(entry)) {
        setBoundedTtlEntry(
          bucket.entries,
          key,
          { count: 1, resetAt: currentTime + config.windowMs },
          MAX_RATE_LIMIT_ENTRIES,
          isExpired,
        );
        return { success: true, retryAfterSeconds: 0 };
      }

      if (entry.count >= config.max) {
        const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - currentTime) / 1_000));
        return { success: false, retryAfterSeconds };
      }

      entry.count += 1;
      return { success: true, retryAfterSeconds: 0 };
    },
  };
}

export function isLoopbackIpAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  const normalized = address.trim().toLowerCase();
  if (normalized === '::1') return true;
  const ipv4 = normalized.startsWith('::ffff:') ? normalized.slice('::ffff:'.length) : normalized;
  return isIpv4(ipv4) && ipv4.startsWith('127.');
}

export function createOAuthRouter(options: OAuthRouterOptions): OAuthRouter {
  const customFetch = options.fetchImpl;
  const fetchImpl: typeof globalThis.fetch =
    customFetch === undefined
      ? (input, init) => globalThis.fetch(input, init)
      : (input, init) => customFetch(input, init);
  const now = options.now ?? Date.now;
  const rateLimiter = options.rateLimiter ?? createInMemoryOAuthRateLimiter(now);
  const resolveClientIp = options.resolveClientIp ?? defaultResolveClientIp;
  const isSecureRequest = options.isSecureRequest ?? defaultIsSecureRequest;

  const canonicalResource = new URL(options.resources[0].href);
  const directoryResources = options.resources.slice(1).map(resource => new URL(resource.href));
  const acceptedResources = [canonicalResource, ...directoryResources];
  const directoryMetadataSuffixes = resolveDirectoryMetadataSuffixes(directoryResources);
  const authorizationServer = new URL(options.authorizationServer.href);
  const upstreamIssuer = new URL(options.upstreamIssuer.href);
  validateUpstreamIssuer(upstreamIssuer);
  const upstreamBase = ensureTrailingSlash(upstreamIssuer);
  const upstreamAuthorize = new URL('oauth/authorize', upstreamBase);
  const upstreamRegister = new URL('oauth/clients/register', upstreamBase);
  const upstreamToken = new URL('oauth/token', upstreamBase);

  const metadataAuthorizationServer = options.translatorEnabled
    ? authorizationServer
    : upstreamIssuer;

  const canonicalProtectedResourceBody = JSON.stringify(
    createProtectedResourceMetadata({
      resource: canonicalResource,
      authorizationServer: metadataAuthorizationServer,
      translatorEnabled: options.translatorEnabled,
    }),
  );

  // RFC 9728 §3.3: each directory resource has its own exact-path metadata document
  // whose `resource` exactly matches the URL the client connected to.
  const directoryProtectedResourceBodies = new Map<string, string>();
  directoryResources.forEach((resource, index) => {
    const suffix = directoryMetadataSuffixes[index];
    if (suffix !== undefined) {
      directoryProtectedResourceBodies.set(
        `${OAUTH_PROTECTED_RESOURCE_PATH}${suffix}`,
        JSON.stringify(
          createProtectedResourceMetadata({
            resource,
            authorizationServer: metadataAuthorizationServer,
            translatorEnabled: options.translatorEnabled,
          }),
        ),
      );
    }
  });

  const authorizationServerMetadataBody = options.translatorEnabled
    ? JSON.stringify(createAuthorizationServerMetadata(authorizationServer))
    : undefined;

  const directoryAuthorizationServerPaths = new Set<string>();
  if (options.translatorEnabled) {
    for (const suffix of directoryMetadataSuffixes) {
      directoryAuthorizationServerPaths.add(`${OAUTH_AUTHORIZATION_SERVER_PATH}${suffix}`);
      directoryAuthorizationServerPaths.add(`${OPENID_CONFIGURATION_PATH}${suffix}`);
    }
  }

  function matchDiscoveryDocument(rawPathname: string): string | undefined {
    const directoryProtectedResource = directoryProtectedResourceBodies.get(rawPathname);
    if (directoryProtectedResource !== undefined) {
      return directoryProtectedResource;
    }

    if (
      matchCanonicalPath(rawPathname, OAUTH_PROTECTED_RESOURCE_PATH) ||
      matchCanonicalPath(rawPathname, `${OAUTH_PROTECTED_RESOURCE_PATH}/mcp`)
    ) {
      return canonicalProtectedResourceBody;
    }

    if (authorizationServerMetadataBody !== undefined) {
      if (directoryAuthorizationServerPaths.has(rawPathname)) {
        return authorizationServerMetadataBody;
      }

      if (
        matchCanonicalPath(rawPathname, OAUTH_AUTHORIZATION_SERVER_PATH) ||
        matchCanonicalPath(rawPathname, `${OAUTH_AUTHORIZATION_SERVER_PATH}/mcp`) ||
        matchCanonicalPath(rawPathname, OPENID_CONFIGURATION_PATH) ||
        matchCanonicalPath(rawPathname, `${OPENID_CONFIGURATION_PATH}/mcp`)
      ) {
        return authorizationServerMetadataBody;
      }
    }

    return undefined;
  }

  async function enforceRateLimit(
    endpoint: OAuthRateLimiterEndpoint,
    request: Request,
    extraHeaders?: ReadonlyArray<readonly [string, string]>,
  ): Promise<Response | undefined> {
    const resolvedIp = resolveClientIp(request)?.trim();
    const key = resolvedIp && resolvedIp.length > 0 ? resolvedIp : 'unknown';

    let result: OAuthRateLimitResult;
    try {
      result = await rateLimiter.limit(endpoint, key);
    } catch (error) {
      logOAuthEvent('error', 'OAuth rate limiter failed.', {
        endpoint,
        statusCode: 503,
        reason: readSafeErrorName(error),
      });
      return createOAuthErrorResponse(
        'temporarily_unavailable',
        'rate limiter unavailable',
        503,
        { extraHeaders },
      );
    }

    if (!result.success) {
      const retryAfterSeconds = Math.max(1, Math.ceil(result.retryAfterSeconds));
      logOAuthEvent('warn', 'OAuth rate limit exceeded.', {
        endpoint,
        statusCode: 429,
        retryAfterSeconds,
      });
      return createOAuthErrorResponse(
        'temporarily_unavailable',
        'request rate limit exceeded',
        429,
        {
          retryAfterSeconds,
          extraHeaders,
        },
      );
    }

    return undefined;
  }

  async function handle(
    request: Request,
    rawIncomingTarget?: string,
  ): Promise<Response | undefined> {
    const rawPathname =
      rawIncomingTarget !== undefined
        ? extractRawPathname(rawIncomingTarget)
        : extractRawPathname(request.url);
    const rawTarget = extractRawRequestTarget(request.url, rawIncomingTarget);
    const method = request.method.toUpperCase();

    const discoveryBody = matchDiscoveryDocument(rawPathname);
    if (discoveryBody !== undefined) {
      if (method === 'OPTIONS') {
        if (rawTarget.length > REQUEST_URL_LIMIT) {
          return createOAuthErrorResponse('invalid_request', 'request URL is too long', 414);
        }
        return new Response(null, {
          status: 204,
          headers: buildHeaders(DISCOVERY_CORS_HEADERS),
        });
      }

      if (method !== 'GET' && method !== 'HEAD') {
        return undefined;
      }

      if (!isSecureRequest(request)) {
        return createOAuthErrorResponse('invalid_request', 'HTTPS is required', 400);
      }

      if (rawTarget.length > REQUEST_URL_LIMIT) {
        return createOAuthErrorResponse('invalid_request', 'request URL is too long', 414);
      }

      const headers = buildHeaders(DISCOVERY_CORS_HEADERS);
      headers.set('Content-Type', 'application/json; charset=utf-8');
      headers.set('Content-Length', String(utf8ByteLength(discoveryBody)));
      return new Response(method === 'HEAD' ? null : discoveryBody, { status: 200, headers });
    }

    if (!options.translatorEnabled) {
      return undefined;
    }

    if (rawPathname === OAUTH_AUTHORIZE_PATH) {
      if (method !== 'GET') return undefined;

      if (!isSecureRequest(request)) {
        return createOAuthErrorResponse('invalid_request', 'HTTPS is required', 400);
      }
      if (rawTarget.length > REQUEST_URL_LIMIT) {
        return createOAuthErrorResponse('invalid_request', 'request URL is too long', 414);
      }
      const limited = await enforceRateLimit('authorize', request);
      if (limited !== undefined) return limited;

      try {
        const authRequest = parseAuthorizationRequest(request, acceptedResources);
        const location = new URL(upstreamAuthorize.href);
        location.searchParams.set('response_type', authRequest.responseType);
        location.searchParams.set('client_id', authRequest.clientId);
        location.searchParams.set('redirect_uri', authRequest.redirectUri);
        location.searchParams.set('code_challenge', authRequest.codeChallenge);
        location.searchParams.set('code_challenge_method', authRequest.codeChallengeMethod);
        location.searchParams.set('scope', authRequest.scope);
        if (authRequest.state !== undefined) location.searchParams.set('state', authRequest.state);
        if (authRequest.resource !== undefined) {
          location.searchParams.set('resource', authRequest.resource);
        }
        if (authRequest.prompt !== undefined) {
          location.searchParams.set('prompt', authRequest.prompt);
        }

        return new Response(null, {
          status: 302,
          headers: {
            Location: location.href,
            'Cache-Control': 'no-store',
          },
        });
      } catch (error) {
        return handleRouteError(error);
      }
    }

    if (rawPathname === OAUTH_REGISTER_PATH) {
      if (method === 'OPTIONS') {
        if (rawTarget.length > REQUEST_URL_LIMIT) {
          return createOAuthErrorResponse('invalid_request', 'request URL is too long', 414, {
            extraHeaders: TRANSLATOR_CORS_RESPONSE_HEADERS,
          });
        }
        return new Response(null, {
          status: 204,
          headers: buildHeaders(TRANSLATOR_CORS_PREFLIGHT_HEADERS),
        });
      }

      if (method !== 'POST') return undefined;

      if (!isSecureRequest(request)) {
        return createOAuthErrorResponse('invalid_request', 'HTTPS is required', 400, {
          extraHeaders: TRANSLATOR_CORS_RESPONSE_HEADERS,
        });
      }
      if (rawTarget.length > REQUEST_URL_LIMIT) {
        return createOAuthErrorResponse('invalid_request', 'request URL is too long', 414, {
          extraHeaders: TRANSLATOR_CORS_RESPONSE_HEADERS,
        });
      }
      const limited = await enforceRateLimit('register', request, TRANSLATOR_CORS_RESPONSE_HEADERS);
      if (limited !== undefined) return limited;

      try {
        const rawBody = await readRegisterJsonBody(request);
        const registration = translateRegistrationRequest(rawBody);
        const upstream = await fetchUpstreamJson({
          fetchImpl,
          url: upstreamRegister,
          timeoutMs: options.upstreamTimeoutMs,
          translateSupabaseDcrValidationErrors: true,
          init: {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(registration.upstream),
          },
        });
        const response = translateWithLog('/oauth/register', () =>
          translateRegistrationResponse({
            request: registration.facade,
            upstream: upstream.body,
          }),
        );
        return createOAuthSuccessResponse(
          upstream.status,
          response,
          TRANSLATOR_CORS_RESPONSE_HEADERS,
        );
      } catch (error) {
        return handleRouteError(error, false, TRANSLATOR_CORS_RESPONSE_HEADERS);
      }
    }

    if (rawPathname === OAUTH_TOKEN_PATH) {
      if (method === 'OPTIONS') {
        if (rawTarget.length > REQUEST_URL_LIMIT) {
          return createOAuthErrorResponse('invalid_request', 'request URL is too long', 414, {
            extraHeaders: TRANSLATOR_CORS_RESPONSE_HEADERS,
          });
        }
        return new Response(null, {
          status: 204,
          headers: buildHeaders(TRANSLATOR_CORS_PREFLIGHT_HEADERS),
        });
      }

      if (method !== 'POST') return undefined;

      if (!isSecureRequest(request)) {
        return createOAuthErrorResponse('invalid_request', 'HTTPS is required', 400, {
          extraHeaders: TRANSLATOR_CORS_RESPONSE_HEADERS,
        });
      }
      if (rawTarget.length > REQUEST_URL_LIMIT) {
        return createOAuthErrorResponse('invalid_request', 'request URL is too long', 414, {
          extraHeaders: TRANSLATOR_CORS_RESPONSE_HEADERS,
        });
      }
      const limited = await enforceRateLimit('token', request, TRANSLATOR_CORS_RESPONSE_HEADERS);
      if (limited !== undefined) return limited;

      const basicClientAuthAttempted = isBasicClientAuthAttempt(request);
      try {
        const rawBody = await readTokenFormBody(request);
        const authorization = parseBasicAuthorization(request);
        const tokenRequest = parseTokenRequest(rawBody, authorization, acceptedResources);
        const upstreamBody = buildUpstreamTokenBody(tokenRequest);
        const headers = new Headers({
          'content-type': 'application/x-www-form-urlencoded',
        });
        if (authorization !== undefined) headers.set('authorization', authorization);

        const upstream = await fetchUpstreamJson({
          fetchImpl,
          url: upstreamToken,
          timeoutMs: options.upstreamTimeoutMs,
          supabaseTokenGrantType: tokenRequest.grant_type,
          init: {
            method: 'POST',
            headers,
            body: upstreamBody,
          },
        });
        const response = translateWithLog('/oauth/token', () =>
          translateTokenResponse({
            grantType: tokenRequest.grant_type,
            upstream: upstream.body,
          }),
        );
        return createOAuthSuccessResponse(
          upstream.status,
          response,
          TRANSLATOR_CORS_RESPONSE_HEADERS,
        );
      } catch (error) {
        return handleRouteError(
          error,
          basicClientAuthAttempted,
          TRANSLATOR_CORS_RESPONSE_HEADERS,
        );
      }
    }

    return undefined;
  }

  return { handle };
}

function defaultResolveClientIp(request: Request): string | undefined {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim();
  return cfIp && cfIp.length > 0 ? cfIp : undefined;
}

function defaultIsSecureRequest(request: Request): boolean {
  try {
    const parsed = new URL(request.url);
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

function getMediaTypeEssence(contentType: string | null): string | undefined {
  if (contentType === null) return undefined;
  const semicolonIndex = contentType.indexOf(';');
  const essence = (semicolonIndex === -1 ? contentType : contentType.slice(0, semicolonIndex))
    .trim()
    .toLowerCase();
  return essence.length > 0 ? essence : undefined;
}

async function readLimitedRequestBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new RequestBodyError(413);
    }
  }

  if (request.body === null) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RequestBodyError(413);
      }
      chunks.push(chunk.value);
    }
    return concatBytes(chunks, length);
  } catch (error) {
    if (error instanceof RequestBodyError) throw error;
    throw new RequestBodyError(400);
  } finally {
    reader.releaseLock();
  }
}

async function readRegisterJsonBody(request: Request): Promise<unknown> {
  if (getMediaTypeEssence(request.headers.get('content-type')) !== 'application/json') {
    return undefined;
  }

  const bytes = await readLimitedRequestBytes(request, JSON_BODY_LIMIT_BYTES);
  if (bytes.byteLength === 0) {
    return {};
  }

  let parsed: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new RequestBodyError(400);
  }

  // Matches express.json({ strict: true }): reject JSON primitives (strings, numbers, booleans, null).
  if (typeof parsed !== 'object' || parsed === null) {
    throw new RequestBodyError(400);
  }

  return parsed;
}

async function readTokenFormBody(request: Request): Promise<unknown> {
  if (
    getMediaTypeEssence(request.headers.get('content-type')) !==
    'application/x-www-form-urlencoded'
  ) {
    return undefined;
  }

  const bytes = await readLimitedRequestBytes(request, FORM_BODY_LIMIT_BYTES);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new RequestBodyError(400);
  }

  const params = new URLSearchParams(text);
  const record: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const key of new Set(params.keys())) {
    if (params.getAll(key).length > 1) {
      throw invalidRequest('token request is invalid');
    }
    const value = params.get(key);
    if (value !== null) {
      record[key] = value;
    }
  }

  return record;
}

function resolveDirectoryMetadataSuffixes(resources: readonly URL[]) {
  const suffixes = resources.map(resource => resource.pathname.replace(/\/+$/, ''));
  const unique = new Set(suffixes);
  if (
    unique.size !== suffixes.length
    || suffixes.some(suffix => CANONICAL_METADATA_SUFFIXES.has(suffix))
  ) {
    throw new Error('OAuth resources must have distinct, non-root paths.');
  }
  return suffixes;
}

function parseAuthorizationRequest(request: Request, resources: readonly URL[]) {
  const searchParams = new URL(request.url).searchParams;
  for (const name of new Set(searchParams.keys())) {
    if (!authorizationParameters.has(name) || searchParams.getAll(name).length !== 1) {
      throw invalidRequest('authorization request is invalid');
    }
  }

  const responseType = requiredParameter(searchParams, 'response_type');
  const clientId = requiredParameter(searchParams, 'client_id');
  const redirectUri = parseRedirectUri(requiredParameter(searchParams, 'redirect_uri'));
  const codeChallenge = requiredParameter(searchParams, 'code_challenge');
  const codeChallengeMethod = requiredParameter(searchParams, 'code_challenge_method');
  if (
    responseType !== 'code'
    || !/^[A-Za-z0-9._~-]{43,128}$/.test(codeChallenge)
    || codeChallengeMethod !== 'S256'
  ) {
    throw invalidRequest('authorization request is invalid');
  }

  const scope = parseFacadeScope(optionalParameter(searchParams, 'scope'));
  const acceptedResource = parseAcceptedResource(
    optionalParameter(searchParams, 'resource'),
    resources,
  );
  return {
    responseType,
    clientId,
    redirectUri,
    codeChallenge,
    codeChallengeMethod,
    state: optionalParameter(searchParams, 'state'),
    resource: acceptedResource,
    scope: scope.upstream,
    prompt: parsePrompt(optionalParameter(searchParams, 'prompt')),
  };
}

function parsePrompt(value: string | undefined) {
  if (value === undefined) return undefined;
  const tokens = value.split(' ');
  const unique = new Set(tokens);
  if (
    tokens.length === 0
    || unique.size !== tokens.length
    || (unique.has('none') && tokens.length > 1)
    || !tokens.every(token => promptValues.has(token))
  ) {
    throw invalidRequest('authorization request is invalid');
  }
  return value;
}

function requiredParameter(searchParams: URLSearchParams, name: string) {
  const value = optionalParameter(searchParams, name);
  if (value === undefined || value.length === 0) throw invalidRequest('authorization request is invalid');
  return value;
}

function optionalParameter(searchParams: URLSearchParams, name: string) {
  const values = searchParams.getAll(name);
  if (values.length > 1) throw invalidRequest('authorization request is invalid');
  return values[0];
}

function parseBasicAuthorization(request: Request): string | undefined {
  const authorization = request.headers.get('authorization');
  if (authorization === null) return undefined;
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization);
  const encoded = match?.[1];
  if (encoded === undefined || encoded.length % 4 === 1) {
    throw new FacadeOAuthError('invalid_client', 'client authentication is invalid', 401);
  }

  if (encoded.includes('=') && encoded.length % 4 !== 0) {
    throw new FacadeOAuthError('invalid_client', 'client authentication is invalid', 401);
  }

  const unpadded = encoded.replace(/=+$/, '');
  const padded = unpadded + '='.repeat((4 - (unpadded.length % 4)) % 4);

  let decoded: Uint8Array;
  try {
    decoded = decodeStrictBase64(padded);
  } catch {
    throw new FacadeOAuthError('invalid_client', 'client authentication is invalid', 401);
  }

  const canonical = encodeBase64(decoded).replace(/=+$/, '');
  if (canonical !== unpadded || decoded.indexOf(0x3a) <= 0) {
    throw new FacadeOAuthError('invalid_client', 'client authentication is invalid', 401);
  }
  return `Basic ${encoded}`;
}

function isBasicClientAuthAttempt(request: Request): boolean {
  return /^Basic(?:\s|$)/i.test(request.headers.get('authorization') ?? '');
}

function parseTokenRequest(
  body: unknown,
  authorization: string | undefined,
  resources: readonly URL[],
): TokenRequest {
  const parsed = tokenRequestSchema.safeParse(body);
  if (!parsed.success) throw invalidRequest('token request is invalid');

  if (authorization !== undefined && parsed.data.client_secret !== undefined) {
    throw invalidRequest('multiple client authentication methods are not allowed');
  }
  if (authorization === undefined && parsed.data.client_id === undefined) {
    throw new FacadeOAuthError('invalid_client', 'client authentication is required', 401);
  }
  if (parsed.data.client_secret !== undefined && parsed.data.client_id === undefined) {
    throw invalidRequest('client_id is required with client_secret');
  }

  parseAcceptedResource(parsed.data.resource, resources);
  if (parsed.data.grant_type === 'authorization_code') parseRedirectUri(parsed.data.redirect_uri);
  if (parsed.data.scope !== undefined) parseFacadeScope(parsed.data.scope);
  return parsed.data;
}

function buildUpstreamTokenBody(request: TokenRequest) {
  const body = new URLSearchParams();
  body.set('grant_type', request.grant_type);
  if (request.grant_type === 'authorization_code') {
    body.set('code', request.code);
    body.set('code_verifier', request.code_verifier);
    body.set('redirect_uri', request.redirect_uri);
  } else {
    body.set('refresh_token', request.refresh_token);
  }
  if (request.client_id !== undefined) body.set('client_id', request.client_id);
  if (request.client_secret !== undefined) body.set('client_secret', request.client_secret);
  if (request.resource !== undefined) body.set('resource', request.resource);
  if (request.scope !== undefined) body.set('scope', parseFacadeScope(request.scope).upstream);
  return body;
}

async function fetchUpstreamJson(args: {
  fetchImpl: typeof fetch;
  url: URL;
  timeoutMs: number;
  translateSupabaseDcrValidationErrors?: boolean;
  supabaseTokenGrantType?: TokenRequest['grant_type'];
  init: RequestInit;
}) {
  const { fetchImpl } = args;
  let response: globalThis.Response;
  try {
    response = await fetchImpl(args.url, {
      ...args.init,
      redirect: 'manual',
      signal: AbortSignal.timeout(args.timeoutMs),
    });
  } catch (error) {
    logOAuthEvent('error', 'Upstream OAuth request failed.', {
      endpoint: args.url.pathname,
      statusCode: 503,
      reason: readSafeErrorName(error),
    });
    throw upstreamUnavailableError();
  }

  if (response.status >= 300 && response.status < 400) {
    logOAuthEvent('error', 'Upstream OAuth returned unexpected redirect.', {
      endpoint: args.url.pathname,
      upstreamStatus: response.status,
      statusCode: 502,
    });
    throw upstreamServerError();
  }
  if (response.status >= 500) {
    logOAuthEvent('error', 'Upstream OAuth returned 5xx.', {
      endpoint: args.url.pathname,
      upstreamStatus: response.status,
      statusCode: 503,
    });
    throw upstreamUnavailableError();
  }
  if (!((response.status >= 200 && response.status < 300)
    || (response.status >= 400 && response.status < 500))) {
    logOAuthEvent('error', 'Upstream OAuth returned unexpected status.', {
      endpoint: args.url.pathname,
      upstreamStatus: response.status,
      statusCode: 502,
    });
    throw upstreamServerError();
  }

  let body: unknown;
  try {
    body = await readLimitedJson(response);
  } catch (error) {
    if (error instanceof FacadeOAuthError && error.status === 503) {
      logOAuthEvent('error', 'Upstream OAuth response stream timed out.', {
        endpoint: args.url.pathname,
        upstreamStatus: response.status,
        statusCode: 503,
      });
    } else if (error instanceof OAuthProtocolError && error.status >= 500) {
      logOAuthEvent('error', 'Upstream OAuth response body was invalid.', {
        endpoint: args.url.pathname,
        upstreamStatus: response.status,
        statusCode: error.status,
      });
    }
    throw error;
  }

  if (response.status >= 400) {
    if (
      args.translateSupabaseDcrValidationErrors === true
      && response.status === 400
      && supabaseDcrValidationErrorSchema.safeParse(body).success
    ) {
      throw new FacadeOAuthError(
        'invalid_client_metadata',
        'client registration metadata is invalid',
        400,
      );
    }

    const parsed = upstreamOAuthErrorSchema.safeParse(body);
    if (!parsed.success) {
      if (args.supabaseTokenGrantType !== undefined) {
        const supabaseError = supabaseAuthErrorSchema.safeParse(body);
        if (supabaseError.success) {
          throw supabaseTokenError(supabaseError.data.error_code, args.supabaseTokenGrantType);
        }
      }
      logOAuthEvent('error', 'Upstream OAuth error payload was unrecognized.', {
        endpoint: args.url.pathname,
        upstreamStatus: response.status,
        statusCode: 502,
      });
      throw upstreamServerError();
    }
    throw new UpstreamOAuthError(response.status, {
      error: parsed.data.error,
      ...(parsed.data.error_description === undefined
        ? {}
        : { error_description: parsed.data.error_description }),
      ...(parsed.data.error_uri === undefined ? {} : { error_uri: parsed.data.error_uri }),
    });
  }
  return { status: response.status, body };
}

async function readLimitedJson(response: globalThis.Response): Promise<unknown> {
  const contentType = response.headers.get('content-type');
  if (contentType === null || !/^application\/(?:[A-Za-z0-9.+-]+\+)?json(?:\s*;|\s*$)/i.test(contentType)) {
    throw upstreamServerError();
  }
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const parsedLength = Number(contentLength);
    if (!Number.isSafeInteger(parsedLength) || parsedLength < 0 || parsedLength > UPSTREAM_RESPONSE_LIMIT) {
      throw upstreamServerError();
    }
  }
  if (response.body === null) throw upstreamServerError();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > UPSTREAM_RESPONSE_LIMIT) {
        await reader.cancel();
        throw upstreamServerError();
      }
      chunks.push(chunk.value);
    }
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
    const text = decoder.decode(concatBytes(chunks, length));
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof OAuthProtocolError || error instanceof FacadeOAuthError) throw error;
    if (isAbortOrTimeoutError(error)) throw upstreamUnavailableError();
    throw upstreamServerError();
  } finally {
    reader.releaseLock();
  }
}

function buildHeaders(entries: ReadonlyArray<readonly [string, string]>): Headers {
  const headers = new Headers();
  for (const [name, value] of entries) {
    headers.set(name, value);
  }
  return headers;
}

function createOAuthSuccessResponse(
  status: number,
  body: unknown,
  extraHeaders?: ReadonlyArray<readonly [string, string]>,
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
  });
  if (extraHeaders !== undefined) {
    for (const [name, value] of extraHeaders) {
      headers.set(name, value);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function createOAuthErrorResponse(
  error: string,
  description: string | undefined,
  status: number,
  options: {
    errorUri?: string;
    basicClientAuthChallenge?: boolean;
    retryAfterSeconds?: number;
    extraHeaders?: ReadonlyArray<readonly [string, string]>;
  } = {},
): Response {
  const payload: OAuthErrorPayload = {
    error,
    ...(description === undefined ? {} : { error_description: description }),
    ...(options.errorUri === undefined ? {} : { error_uri: options.errorUri }),
  };
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
  });
  if (options.basicClientAuthChallenge) {
    headers.set('WWW-Authenticate', 'Basic realm="oauth/token"');
  }
  if (options.retryAfterSeconds !== undefined) {
    headers.set('Retry-After', String(options.retryAfterSeconds));
  }
  if (options.extraHeaders !== undefined) {
    for (const [name, value] of options.extraHeaders) {
      headers.set(name, value);
    }
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

function handleRouteError(
  error: unknown,
  basicClientAuthAttempted = false,
  extraHeaders?: ReadonlyArray<readonly [string, string]>,
): Response {
  if (error instanceof RequestBodyError) {
    return createOAuthErrorResponse('invalid_request', 'request body is invalid', error.status, {
      extraHeaders,
    });
  }
  if (error instanceof UpstreamOAuthError) {
    return createOAuthErrorResponse(
      error.payload.error,
      error.payload.error_description,
      error.status,
      {
        errorUri: error.payload.error_uri,
        basicClientAuthChallenge:
          basicClientAuthAttempted
          && error.status === 401
          && error.payload.error === 'invalid_client',
        extraHeaders,
      },
    );
  }
  if (error instanceof OAuthProtocolError) {
    return createOAuthErrorResponse(error.code, error.message, error.status, { extraHeaders });
  }
  if (error instanceof FacadeOAuthError) {
    return createOAuthErrorResponse(error.code, error.message, error.status, {
      errorUri: error.errorUri,
      basicClientAuthChallenge:
        basicClientAuthAttempted && error.status === 401 && error.code === 'invalid_client',
      extraHeaders,
    });
  }
  logOAuthEvent('error', 'OAuth route encountered an unexpected error.', {
    statusCode: 500,
    reason: readSafeErrorName(error),
  });
  return createOAuthErrorResponse(
    'server_error',
    'the authorization server could not process the request',
    500,
    { extraHeaders },
  );
}

function isAllowedHttpUri(value: string) {
  if (
    value.length === 0
    || value !== value.trim()
    || CONTROL_CHAR_PATTERN.test(value)
    || !/^https?:\/\//i.test(value)
  ) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function isAbortOrTimeoutError(error: unknown) {
  if (error instanceof Error || error instanceof DOMException) {
    return error.name === 'TimeoutError' || error.name === 'AbortError';
  }
  return false;
}

function translateWithLog<T>(endpoint: '/oauth/register' | '/oauth/token', run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof OAuthProtocolError && error.status >= 500) {
      logOAuthEvent('error', 'Upstream OAuth payload failed schema validation.', {
        endpoint,
        statusCode: error.status,
      });
    }
    throw error;
  }
}

function readSafeErrorName(error: unknown) {
  if (error instanceof Error || error instanceof DOMException) {
    return error.name;
  }
  return typeof error;
}

function logOAuthEvent(
  level: 'warn' | 'error',
  message: string,
  context: Record<string, string | number>,
) {
  const payload = JSON.stringify({ message, ...context });
  if (level === 'error') {
    console.error(payload);
    return;
  }
  console.warn(payload);
}

function invalidRequest(message: string) {
  return new OAuthProtocolError('invalid_request', message);
}

function upstreamServerError() {
  return new OAuthProtocolError(
    'server_error',
    'upstream authorization server response is invalid',
    502,
  );
}

function upstreamUnavailableError() {
  return new FacadeOAuthError(
    'temporarily_unavailable',
    'upstream authorization server is temporarily unavailable',
    503,
  );
}

// Fixed public text only: Supabase's msg, error_code, and error_id never reach the client.
function supabaseTokenError(errorCode: string, grantType: TokenRequest['grant_type']) {
  if (retryableSupabaseTokenErrorCodes.has(errorCode)) return upstreamUnavailableError();
  // Supabase's client-auth middleware reports an unknown client or bad secret this way.
  if (errorCode === 'invalid_credentials') {
    return new FacadeOAuthError('invalid_client', 'client authentication failed', 401);
  }
  // RFC 6749 §5.2: a rejected grant is invalid_grant, so the client re-authorizes
  // instead of retrying.
  return new FacadeOAuthError(
    'invalid_grant',
    grantType === 'refresh_token'
      ? 'refresh token is invalid, expired, or revoked'
      : 'authorization code is invalid, expired, or already used',
    400,
  );
}

function ensureTrailingSlash(url: URL) {
  const base = new URL(url.href);
  base.search = '';
  base.hash = '';
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return base;
}
