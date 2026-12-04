import { isIP } from 'node:net';

import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { z } from 'zod';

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

export type OAuthRouterOptions = {
  // Ordered list: the canonical /mcp resource first, then each enabled directory resource.
  resources: readonly [URL, ...URL[]];
  authorizationServer: URL;
  upstreamIssuer: URL;
  translatorEnabled: boolean;
  upstreamTimeoutMs: number;
  fetchImpl?: typeof globalThis.fetch;
  now?: () => number;
};

const REQUEST_URL_LIMIT = 8 * 1024;
const FORM_BODY_LIMIT = '16kb';
const JSON_BODY_LIMIT = '32kb';
const UPSTREAM_RESPONSE_LIMIT = 64 * 1024;
const MAX_RATE_LIMIT_ENTRIES = 10_000;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const METADATA_CACHE_CONTROL = 'public, max-age=300';
const PROTECTED_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';
const CANONICAL_METADATA_SUFFIXES = new Set(['', '/mcp']);
const RATE_LIMITS = {
  authorize: { max: 60, windowMs: 60_000 },
  register: { max: 20, windowMs: 60_000 },
  token: { max: 120, windowMs: 60_000 },
} as const;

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
const authorizationCodeTokenRequestSchema = z.object({
  grant_type: z.literal('authorization_code'),
  code: textField,
  code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  redirect_uri: textField,
  ...optionalClientFields,
}).strict();
const refreshTokenRequestSchema = z.object({
  grant_type: z.literal('refresh_token'),
  refresh_token: textField,
  ...optionalClientFields,
}).strict();
const tokenRequestSchema = z.discriminatedUnion('grant_type', [
  authorizationCodeTokenRequestSchema,
  refreshTokenRequestSchema,
]);
const upstreamErrorUriSchema = z.string().max(2_048).refine(isAllowedHttpUri);
const upstreamOAuthErrorSchema = z.object({
  error: z.string().min(1).max(128).regex(/^[A-Za-z0-9._~-]+$/),
  error_description: z.string().max(2_048).optional(),
  error_uri: upstreamErrorUriSchema.optional(),
}).passthrough();
const supabaseDcrValidationErrorSchema = z.object({
  code: z.literal(400),
  error_code: z.literal('validation_failed'),
  msg: z.string().min(1).max(2_048),
}).passthrough();
// Supabase Auth's native error body; the refresh path returns it instead of an OAuth error.
const supabaseAuthErrorSchema = z.object({
  code: z.number().int(),
  error_code: z.string().min(1),
  msg: z.string(),
}).passthrough();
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

export function createOAuthRouter(options: OAuthRouterOptions): Router {
  const router = express.Router();
  // Directory documents are exact-path: Express's default case-insensitive,
  // non-strict matching would serve undeclared variants. Canonical routes keep it.
  const directoryRouter = express.Router({ caseSensitive: true, strict: true });
  router.use(directoryRouter);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? Date.now;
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
  const sendProtectedResourceMetadataFor = (resource: URL) => {
    const metadata = createProtectedResourceMetadata({
      resource,
      authorizationServer: metadataAuthorizationServer,
      translatorEnabled: options.translatorEnabled,
    });
    return (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', METADATA_CACHE_CONTROL);
      res.json(metadata);
    };
  };

  const sendCanonicalMetadata = sendProtectedResourceMetadataFor(canonicalResource);
  for (const suffix of CANONICAL_METADATA_SUFFIXES) {
    router.get(
      `${PROTECTED_RESOURCE_METADATA_PATH}${suffix}`,
      enforceSecureTransport,
      enforceRequestUrlLimit,
      sendCanonicalMetadata,
    );
  }
  // RFC 9728 §3.3: each directory resource has its own path-inserted metadata
  // document whose `resource` exactly matches the URL the client connected to.
  directoryResources.forEach((resource, index) => {
    directoryRouter.get(
      `${PROTECTED_RESOURCE_METADATA_PATH}${directoryMetadataSuffixes[index]}`,
      enforceSecureTransport,
      enforceRequestUrlLimit,
      sendProtectedResourceMetadataFor(resource),
    );
  });

  if (!options.translatorEnabled) return router;

  const authorizationServerMetadata = createAuthorizationServerMetadata(authorizationServer);
  const sendAuthorizationServerMetadata = (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', METADATA_CACHE_CONTROL);
    res.json(authorizationServerMetadata);
  };
  // RFC 8414 path-inserted and OIDC discovery aliases: strict clients (ChatGPT)
  // resolve metadata from the resource path and do not fall back to the root.
  // All aliases deliberately serve the one canonical document: the issuer stays
  // the AS origin (a per-path issuer would fork the AS identity), and the OIDC
  // paths carry OAuth-only metadata — this facade issues no ID tokens.
  for (const metadataPath of [
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-authorization-server/mcp',
    '/.well-known/openid-configuration',
    '/.well-known/openid-configuration/mcp',
  ]) {
    router.get(metadataPath, enforceSecureTransport, enforceRequestUrlLimit, sendAuthorizationServerMetadata);
  }
  for (const suffix of directoryMetadataSuffixes) {
    for (const prefix of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
      directoryRouter.get(
        `${prefix}${suffix}`,
        enforceSecureTransport,
        enforceRequestUrlLimit,
        sendAuthorizationServerMetadata,
      );
    }
  }

  const authorizeRateLimit = createRateLimiter('authorize', RATE_LIMITS.authorize, now);
  const registerRateLimit = createRateLimiter('register', RATE_LIMITS.register, now);
  const tokenRateLimit = createRateLimiter('token', RATE_LIMITS.token, now);
  const jsonParser = express.json({
    limit: JSON_BODY_LIMIT,
    strict: true,
    type: 'application/json',
  });
  const formParser = express.urlencoded({
    extended: false,
    limit: FORM_BODY_LIMIT,
    type: 'application/x-www-form-urlencoded',
  });

  router.get('/oauth/authorize', enforceSecureTransport, enforceRequestUrlLimit, authorizeRateLimit, (req, res) => {
    try {
      const request = parseAuthorizationRequest(req, acceptedResources);
      const location = new URL(upstreamAuthorize.href);
      location.searchParams.set('response_type', request.responseType);
      location.searchParams.set('client_id', request.clientId);
      location.searchParams.set('redirect_uri', request.redirectUri);
      location.searchParams.set('code_challenge', request.codeChallenge);
      location.searchParams.set('code_challenge_method', request.codeChallengeMethod);
      location.searchParams.set('scope', request.scope);
      if (request.state !== undefined) location.searchParams.set('state', request.state);
      if (request.resource !== undefined) location.searchParams.set('resource', request.resource);
      if (request.prompt !== undefined) location.searchParams.set('prompt', request.prompt);

      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, location.href);
    } catch (error) {
      handleRouteError(res, error);
    }
  });

  router.post(
    '/oauth/register',
    enforceSecureTransport,
    enforceRequestUrlLimit,
    registerRateLimit,
    jsonParser,
    async (req, res) => {
      try {
        const registration = translateRegistrationRequest(req.body as unknown);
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
        const response = translateWithLog('/oauth/register', () => translateRegistrationResponse({
          request: registration.facade,
          upstream: upstream.body,
        }));
        sendOAuthSuccess(res, upstream.status, response);
      } catch (error) {
        handleRouteError(res, error);
      }
    },
  );

  router.post(
    '/oauth/token',
    enforceSecureTransport,
    enforceRequestUrlLimit,
    tokenRateLimit,
    formParser,
    async (req, res) => {
      const basicClientAuthAttempted = isBasicClientAuthAttempt(req);
      try {
        const authorization = parseBasicAuthorization(req);
        const tokenRequest = parseTokenRequest(req.body as unknown, authorization, acceptedResources);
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
        const response = translateWithLog('/oauth/token', () => translateTokenResponse({
          grantType: tokenRequest.grant_type,
          upstream: upstream.body,
        }));
        sendOAuthSuccess(res, upstream.status, response);
      } catch (error) {
        handleRouteError(res, error, basicClientAuthAttempted);
      }
    },
  );

  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (isBodyParserError(error)) {
      const status = error.status === 413 ? 413 : 400;
      sendOAuthError(res, 'invalid_request', 'request body is invalid', status);
      return;
    }
    handleRouteError(res, error);
  });

  return router;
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

function parseAuthorizationRequest(req: Request, resources: readonly URL[]) {
  const searchParams = new URL(req.originalUrl, 'http://oauth-router.invalid').searchParams;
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

function parseBasicAuthorization(req: Request) {
  const authorization = req.get('authorization');
  if (authorization === undefined) return undefined;
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization);
  const encoded = match?.[1];
  if (encoded === undefined || encoded.length % 4 === 1) {
    throw new FacadeOAuthError('invalid_client', 'client authentication is invalid', 401);
  }

  const decoded = Buffer.from(encoded, 'base64');
  const canonical = decoded.toString('base64').replace(/=+$/, '');
  if (canonical !== encoded.replace(/=+$/, '') || decoded.indexOf(0x3a) <= 0) {
    throw new FacadeOAuthError('invalid_client', 'client authentication is invalid', 401);
  }
  return `Basic ${encoded}`;
}

function isBasicClientAuthAttempt(req: Request) {
  return /^Basic(?:\s|$)/i.test(req.get('authorization') ?? '');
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
  let response: globalThis.Response;
  try {
    response = await args.fetchImpl(args.url, {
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
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const text = decoder.decode(Buffer.concat(chunks, length));
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof OAuthProtocolError || error instanceof FacadeOAuthError) throw error;
    if (isAbortOrTimeoutError(error)) throw upstreamUnavailableError();
    throw upstreamServerError();
  } finally {
    reader.releaseLock();
  }
}

function createRateLimiter(
  endpoint: keyof typeof RATE_LIMITS,
  limit: { max: number; windowMs: number },
  now: () => number,
) {
  const entries = new Map<string, { count: number; resetAt: number }>();
  let checks = 0;
  return (req: Request, res: Response, next: NextFunction) => {
    const currentTime = now();
    checks += 1;
    if (checks % 100 === 0) {
      for (const [key, entry] of entries) {
        if (entry.resetAt <= currentTime) entries.delete(key);
      }
    }

    const key = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const entry = entries.get(key);
    if (entry === undefined || entry.resetAt <= currentTime) {
      if (entry !== undefined) {
        entries.delete(key);
      }
      if (entries.size >= MAX_RATE_LIMIT_ENTRIES) {
        for (const [candidateKey, candidateEntry] of entries) {
          if (candidateEntry.resetAt <= currentTime) entries.delete(candidateKey);
        }
        while (entries.size >= MAX_RATE_LIMIT_ENTRIES) {
          const oldestKey = entries.keys().next().value;
          if (oldestKey === undefined) break;
          entries.delete(oldestKey);
        }
      }
      entries.set(key, { count: 1, resetAt: currentTime + limit.windowMs });
      next();
      return;
    }
    if (entry.count >= limit.max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - currentTime) / 1_000));
      logOAuthEvent('warn', 'OAuth rate limit exceeded.', {
        endpoint,
        statusCode: 429,
        retryAfterSeconds,
      });
      res.setHeader('Retry-After', String(retryAfterSeconds));
      sendOAuthError(res, 'temporarily_unavailable', 'request rate limit exceeded', 429);
      return;
    }
    entry.count += 1;
    next();
  };
}

function enforceRequestUrlLimit(req: Request, res: Response, next: NextFunction) {
  if (req.originalUrl.length > REQUEST_URL_LIMIT) {
    sendOAuthError(res, 'invalid_request', 'request URL is too long', 414);
    return;
  }
  next();
}

function enforceSecureTransport(req: Request, res: Response, next: NextFunction) {
  if (req.secure || isLoopbackAddress(req.socket.remoteAddress)) {
    next();
    return;
  }
  sendOAuthError(res, 'invalid_request', 'HTTPS is required', 400);
}

function isLoopbackAddress(address: string | undefined) {
  if (address === undefined) return false;
  const normalized = address.toLowerCase();
  if (normalized === '::1') return true;
  const ipv4 = normalized.startsWith('::ffff:') ? normalized.slice('::ffff:'.length) : normalized;
  return isIP(ipv4) === 4 && ipv4.startsWith('127.');
}

function sendOAuthSuccess(res: Response, status: number, body: unknown) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.status(status).json(body);
}

function sendOAuthError(
  res: Response,
  error: string,
  description: string | undefined,
  status: number,
  errorUri?: string,
  basicClientAuthChallenge = false,
) {
  const payload: OAuthErrorPayload = {
    error,
    ...(description === undefined ? {} : { error_description: description }),
    ...(errorUri === undefined ? {} : { error_uri: errorUri }),
  };
  if (basicClientAuthChallenge) {
    res.setHeader('WWW-Authenticate', 'Basic realm="oauth/token"');
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.status(status).json(payload);
}

function handleRouteError(
  res: Response,
  error: unknown,
  basicClientAuthAttempted = false,
) {
  if (res.headersSent) return;
  if (error instanceof UpstreamOAuthError) {
    sendOAuthError(
      res,
      error.payload.error,
      error.payload.error_description,
      error.status,
      error.payload.error_uri,
      basicClientAuthAttempted
        && error.status === 401
        && error.payload.error === 'invalid_client',
    );
    return;
  }
  if (error instanceof OAuthProtocolError) {
    sendOAuthError(res, error.code, error.message, error.status);
    return;
  }
  if (error instanceof FacadeOAuthError) {
    sendOAuthError(
      res,
      error.code,
      error.message,
      error.status,
      error.errorUri,
      basicClientAuthAttempted && error.status === 401 && error.code === 'invalid_client',
    );
    return;
  }
  logOAuthEvent('error', 'OAuth route encountered an unexpected error.', {
    statusCode: 500,
    reason: readSafeErrorName(error),
  });
  sendOAuthError(res, 'server_error', 'the authorization server could not process the request', 500);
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

function isBodyParserError(error: unknown): error is { status: number } {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { status?: unknown; type?: unknown };
  return (candidate.status === 400 || candidate.status === 413)
    && typeof candidate.type === 'string';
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
