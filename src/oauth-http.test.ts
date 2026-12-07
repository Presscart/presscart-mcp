import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import { Hono } from 'hono';

import { createHttpRouteErrorHandler } from './http-route-errors.js';
import {
  OAuthSessionAuthError,
  createOAuthHttpLayer,
  validateOAuthSessionAuth,
} from './oauth-http.js';

const canonicalResource = new URL('https://mcp.presscart.com/mcp');
const openaiResource = new URL('https://mcp.presscart.com/mcp/openai');
const sessionMismatchMessage =
  'Authorization token does not match the OAuth grant bound to the active MCP session.';

function authInfo(overrides: Partial<AuthInfo> = {}): AuthInfo {
  return {
    token: 'access-current',
    clientId: 'client-1',
    scopes: ['profile'],
    expiresAt: Math.floor(Date.now() / 1000) + 3_600,
    resource: canonicalResource,
    extra: {
      sub: 'user-1',
      oauth_grant_id: 'grant-1',
    },
    ...overrides,
  };
}

function createLayer(verifier: OAuthTokenVerifier, directoryVerifier?: OAuthTokenVerifier) {
  return createOAuthHttpLayer({
    serverUrl: canonicalResource,
    protectedResources: [
      { resource: canonicalResource, verifier },
      ...(directoryVerifier === undefined
        ? []
        : [{ resource: openaiResource, verifier: directoryVerifier }]),
    ],
    authorizationServer: new URL('https://mcp.presscart.com'),
    upstreamIssuer: new URL('https://project.supabase.co/auth/v1'),
    translatorEnabled: false,
    upstreamTimeoutMs: 1_000,
  });
}

function assertSessionMismatch(run: () => unknown) {
  assert.throws(run, error => {
    assert(error instanceof OAuthSessionAuthError);
    assert.equal(error.statusCode, 401);
    assert.equal(error.message, sessionMismatchMessage);
    return true;
  });
}

test('challenges unauthenticated MCP requests with canonical resource metadata', async () => {
  const verifier: OAuthTokenVerifier = {
    async verifyAccessToken(token) {
      return authInfo({ token });
    },
  };
  const layer = createLayer(verifier);
  const app = new Hono();
  app.all('*', async (c, next) => (await layer.router.handle(c.req.raw)) ?? next());
  app.get('/mcp', async c => {
    const auth = await layer.guards[0].authenticate(c.req.raw);
    if (auth instanceof Response) return auth;
    return c.json({ ok: true });
  });

  const response = await app.fetch(new Request('https://mcp.presscart.com/mcp'));

  assert.equal(response.status, 401);
  assert.match(
    response.headers.get('www-authenticate') ?? '',
    /resource_metadata="https:\/\/mcp\.presscart\.com\/\.well-known\/oauth-protected-resource\/mcp"/,
  );
});

test('accepts a rotated access token for the same OAuth session identity', () => {
  const previous = authInfo();
  const next = authInfo({ token: 'access-rotated' });

  assert.equal(validateOAuthSessionAuth(previous, next), next);
});

test('rejects a rotated access token from a different OAuth client', () => {
  assertSessionMismatch(() =>
    validateOAuthSessionAuth(
      authInfo(),
      authInfo({ token: 'access-rotated', clientId: 'client-2' }),
    ),
  );
});

test('rejects a rotated access token for a different subject', () => {
  assertSessionMismatch(() =>
    validateOAuthSessionAuth(
      authInfo(),
      authInfo({
        token: 'access-rotated',
        extra: { sub: 'user-2', oauth_grant_id: 'grant-1' },
      }),
    ),
  );
});

test('rejects a rotated access token from a different OAuth grant', () => {
  assertSessionMismatch(() =>
    validateOAuthSessionAuth(
      authInfo(),
      authInfo({
        token: 'access-rotated',
        extra: { sub: 'user-1', oauth_grant_id: 'grant-2' },
      }),
    ),
  );
});

test('rejects rotated access tokens when required session identity claims are equally absent', () => {
  assertSessionMismatch(() =>
    validateOAuthSessionAuth(
      authInfo({ extra: {} }),
      authInfo({ token: 'access-rotated', extra: {} }),
    ),
  );
});

test('rejects initial access tokens without a complete OAuth session identity', () => {
  assertSessionMismatch(() =>
    validateOAuthSessionAuth(undefined, authInfo({ extra: { sub: 'user-1' } })),
  );
});

test('rejects missing request authentication', () => {
  assert.throws(
    () => validateOAuthSessionAuth(authInfo(), undefined),
    error => {
      assert(error instanceof OAuthSessionAuthError);
      assert.equal(error.statusCode, 401);
      assert.equal(error.message, 'Missing Authorization header');
      return true;
    },
  );
});

test('exposes a bearer-authenticated rotated-session mismatch through the production handler', async () => {
  const previous = authInfo();
  const verifier: OAuthTokenVerifier = {
    async verifyAccessToken(token) {
      return authInfo({
        token,
        extra: { sub: 'user-1', oauth_grant_id: 'grant-2' },
      });
    },
  };
  const layer = createLayer(verifier);
  const handleError = createHttpRouteErrorHandler({
    resourceMetadataUrl: layer.guards[0].resourceMetadataUrl,
    logRouteError() {
      // Logging behavior is asserted in http-route-errors.test.ts.
    },
  });

  const request = new Request('https://mcp.presscart.com/mcp', {
    headers: { authorization: 'Bearer access-rotated' },
  });
  const auth = await layer.guards[0].authenticate(request);
  assert.equal(auth instanceof Response, false);
  let response: Response;
  try {
    validateOAuthSessionAuth(previous, auth as AuthInfo);
    response = Response.json({ ok: true });
  } catch (error) {
    response = handleError(request, error);
  }

  assert.equal(response.status, 401);
  assert.equal(
    response.headers.get('www-authenticate'),
    `Bearer error="invalid_token", error_description="${sessionMismatchMessage}", resource_metadata="https://mcp.presscart.com/.well-known/oauth-protected-resource/mcp"`,
  );
  assert.deepEqual(await response.json(), {
    jsonrpc: '2.0',
    error: { code: -32000, message: sessionMismatchMessage },
    id: null,
  });
});

function verifierAccepting(acceptedToken: string, resource: URL): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token) {
      if (token !== acceptedToken) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired token');
      }
      return authInfo({ token, resource });
    },
  };
}

test('each protected resource challenges with its own metadata and uses its own verifier', async () => {
  const layer = createLayer(
    verifierAccepting('canonical-token', canonicalResource),
    verifierAccepting('openai-token', openaiResource),
  );
  assert.equal(layer.guards.length, 2);
  const [canonicalGuard, openaiGuard] = layer.guards;
  assert(openaiGuard);
  assert.equal(canonicalGuard.resource.href, canonicalResource.href);
  assert.equal(openaiGuard.resource.href, openaiResource.href);
  assert.equal(
    openaiGuard.resourceMetadataUrl,
    'https://mcp.presscart.com/.well-known/oauth-protected-resource/mcp/openai',
  );

  const app = new Hono();
  app.all('*', async (c, next) => (await layer.router.handle(c.req.raw)) ?? next());
  app.get('/mcp', async c => {
    const auth = await canonicalGuard.authenticate(c.req.raw);
    if (auth instanceof Response) return auth;
    return c.json({ route: 'mcp' });
  });
  app.get('/mcp/openai', async c => {
    const auth = await openaiGuard.authenticate(c.req.raw);
    if (auth instanceof Response) return auth;
    return c.json({ route: 'openai' });
  });

  const challenge = await app.fetch(new Request('https://mcp.presscart.com/mcp/openai'));
  assert.equal(challenge.status, 401);
  assert.match(
    challenge.headers.get('www-authenticate') ?? '',
    /resource_metadata="https:\/\/mcp\.presscart\.com\/\.well-known\/oauth-protected-resource\/mcp\/openai"/,
  );

  const ok = await app.fetch(
    new Request('https://mcp.presscart.com/mcp/openai', {
      headers: { authorization: 'Bearer openai-token' },
    }),
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { route: 'openai' });

  const crossed = await app.fetch(
    new Request('https://mcp.presscart.com/mcp', {
      headers: { authorization: 'Bearer openai-token' },
    }),
  );
  assert.equal(crossed.status, 401);

  const crossedBack = await app.fetch(
    new Request('https://mcp.presscart.com/mcp/openai', {
      headers: { authorization: 'Bearer canonical-token' },
    }),
  );
  assert.equal(crossedBack.status, 401);

  const metadata = await app.fetch(
    new Request('https://mcp.presscart.com/.well-known/oauth-protected-resource/mcp/openai'),
  );
  assert.equal(((await metadata.json()) as { resource: string }).resource, openaiResource.href);
});

test('verifyBearerToken enforces expectedResource even if verifier returns a mismatched resource', async () => {
  const misconfiguredVerifier: OAuthTokenVerifier = {
    async verifyAccessToken(token) {
      return authInfo({ token, resource: canonicalResource });
    },
  };
  const layer = createLayer(
    verifierAccepting('canonical-token', canonicalResource),
    misconfiguredVerifier,
  );
  const openaiGuard = layer.guards[1];
  assert(openaiGuard);

  const result = await openaiGuard.authenticate(
    new Request('https://mcp.presscart.com/mcp/openai', {
      headers: { authorization: 'Bearer any-token' },
    }),
  );
  assert(result instanceof Response);
  assert.equal(result.status, 401);
  assert.match(
    result.headers.get('www-authenticate') ?? '',
    /resource_metadata="https:\/\/mcp\.presscart\.com\/\.well-known\/oauth-protected-resource\/mcp\/openai"/,
  );
});
