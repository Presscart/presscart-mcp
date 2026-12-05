import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterEach, test } from 'node:test';

import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';

import {
  createOAuthRouter,
  isHttpsOrLoopbackUrl,
  isLoopbackIpAddress,
  type OAuthRateLimiter,
} from './oauth-router.js';

const servers: Server[] = [];
const canonicalResource = 'https://mcp.presscart.com/mcp';
const publicDcrClientId = 'a7f2616f-caf6-47d6-8f46-fabf13f11397';
const confidentialDcrClientId = '849f3adf-54e5-4fff-936c-5939fe05a666';

const openaiResource = 'https://mcp.presscart.com/mcp/openai';
const claudeDirectoryResource = 'https://mcp.presscart.com/mcp/claude-directory';

type StartRouterOptions = {
  directoryResources?: string[];
  fetchImpl?: typeof fetch;
  remoteAddress?: string;
  translatorEnabled?: boolean;
  now?: () => number;
  rateLimiter?: OAuthRateLimiter;
  resolveClientIp?: (request: Request) => string | undefined;
};

async function startRouter({
  directoryResources = [],
  fetchImpl = globalThis.fetch,
  remoteAddress,
  translatorEnabled = true,
  now,
  rateLimiter,
  resolveClientIp,
}: StartRouterOptions = {}) {
  const incomingByRequest = new WeakMap<Request, IncomingMessage>();
  const oauthRouter = createOAuthRouter({
    resources: [new URL(canonicalResource), ...directoryResources.map(value => new URL(value))],
    authorizationServer: new URL('https://mcp.presscart.com'),
    upstreamIssuer: new URL('https://project.supabase.co/auth/v1'),
    translatorEnabled,
    upstreamTimeoutMs: 1_000,
    fetchImpl,
    now,
    rateLimiter,
    resolveClientIp:
      resolveClientIp ??
      (request => {
        const xff = request.headers.get('x-forwarded-for');
        if (xff) {
          const hop = xff.split(',').at(-1)?.trim();
          if (hop) return hop;
        }
        return remoteAddress ?? incomingByRequest.get(request)?.socket.remoteAddress;
      }),
    isSecureRequest: request => {
      const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
      if (forwardedProto === 'https') return true;
      const peerAddress = remoteAddress ?? incomingByRequest.get(request)?.socket.remoteAddress;
      return isLoopbackIpAddress(peerAddress);
    },
  });

  const app = new Hono();
  app.all('*', async (c, next) => {
    const incoming = incomingByRequest.get(c.req.raw);
    const response = await oauthRouter.handle(c.req.raw, incoming?.url);
    if (response !== undefined) return response;
    return next();
  });
  app.get('/unrelated', c => c.json({ ok: true }));

  const listener = getRequestListener(
    (request, bindings) => {
      if ('incoming' in bindings && 'socket' in bindings.incoming) {
        incomingByRequest.set(request, bindings.incoming as IncomingMessage);
      }
      return app.fetch(request);
    },
    { overrideGlobalObjects: false },
  );

  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server =>
    new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))));
});

function authorizationQuery(overrides: Record<string, string> = {}) {
  return new URLSearchParams({
    response_type: 'code',
    client_id: 'client-1',
    redirect_uri: 'https://client.example/callback?return=%2Fhome',
    code_challenge: 'A'.repeat(43),
    code_challenge_method: 'S256',
    state: 'state-1',
    resource: canonicalResource,
    scope: 'offline_access profile',
    ...overrides,
  });
}

function registrationRequest(tokenEndpointAuthMethod = 'none') {
  return {
    redirect_uris: ['https://client.example/callback'],
    token_endpoint_auth_method: tokenEndpointAuthMethod,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    scope: 'offline_access profile',
    client_name: 'Example client',
  };
}

function registrationResponse(tokenEndpointAuthMethod = 'none') {
  return {
    client_id: tokenEndpointAuthMethod === 'none' ? publicDcrClientId : confidentialDcrClientId,
    client_type: tokenEndpointAuthMethod === 'none' ? 'public' : 'confidential',
    redirect_uris: ['https://client.example/callback'],
    token_endpoint_auth_method: tokenEndpointAuthMethod,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    client_name: 'Example client',
    ...(tokenEndpointAuthMethod === 'none' ? {} : { client_secret: 'registered-secret' }),
    registration_type: 'dynamic',
    created_at: '2026-07-17T09:00:00Z',
    updated_at: '2026-07-17T09:00:00Z',
  };
}

function tokenResponse() {
  return {
    access_token: 'access-next',
    token_type: 'bearer',
    expires_in: 3600,
    refresh_token: 'refresh-next',
    scope: 'profile',
  };
}

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function assertOAuthJson(response: Response) {
  assert.match(response.headers.get('content-type') ?? '', /^application\/json(?:;|$)/i);
}

function supabaseAuthErrorResponse(status: number, errorCode: string, sentinel: string) {
  const response = jsonResponse({ code: status, error_code: errorCode, msg: sentinel, error_id: sentinel }, status);
  response.headers.set('x-sb-error-code', errorCode);
  return response;
}

function refreshTokenForm() {
  return new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: 'refresh-current',
    client_id: 'client-1',
  });
}

test('publishes facade metadata only when enabled and caches both resource routes', async () => {
  const enabled = await startRouter();
  const authorizationMetadata = await fetch(`${enabled}/.well-known/oauth-authorization-server`);
  assert.equal(authorizationMetadata.status, 200);
  assertOAuthJson(authorizationMetadata);
  assert.equal(authorizationMetadata.headers.get('cache-control'), 'public, max-age=300');
  assert.deepEqual(await authorizationMetadata.json(), {
    issuer: 'https://mcp.presscart.com',
    authorization_endpoint: 'https://mcp.presscart.com/oauth/authorize',
    token_endpoint: 'https://mcp.presscart.com/oauth/token',
    registration_endpoint: 'https://mcp.presscart.com/oauth/register',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
    scopes_supported: ['profile', 'offline_access'],
  });

  const resourceResponses = await Promise.all([
    fetch(`${enabled}/.well-known/oauth-protected-resource`),
    fetch(`${enabled}/.well-known/oauth-protected-resource/mcp`),
  ]);
  for (const response of resourceResponses) {
    assertOAuthJson(response);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=300');
    assert.deepEqual(await response.json(), {
      resource: canonicalResource,
      authorization_servers: ['https://mcp.presscart.com'],
      scopes_supported: ['profile', 'offline_access'],
      bearer_methods_supported: ['header'],
      resource_name: 'Presscart MCP',
    });
  }

  const disabled = await startRouter({ translatorEnabled: false });
  assert.equal((await fetch(`${disabled}/.well-known/oauth-authorization-server`)).status, 404);
  assert.equal((await fetch(`${disabled}/oauth/authorize`)).status, 404);
  assert.equal((await fetch(`${disabled}/oauth/register`, { method: 'POST' })).status, 404);
  assert.equal((await fetch(`${disabled}/oauth/token`, { method: 'POST' })).status, 404);
  const direct = await (await fetch(`${disabled}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.deepEqual(direct, {
    resource: canonicalResource,
    authorization_servers: ['https://project.supabase.co/auth/v1'],
    scopes_supported: ['profile'],
    bearer_methods_supported: ['header'],
    resource_name: 'Presscart MCP',
  });
});

test('serves authorization server metadata on path-inserted and OIDC discovery aliases', async () => {
  const enabled = await startRouter();
  const canonical = await (await fetch(`${enabled}/.well-known/oauth-authorization-server`)).json();
  const aliases = [
    '/.well-known/oauth-authorization-server/mcp',
    '/.well-known/openid-configuration',
    '/.well-known/openid-configuration/mcp',
  ];
  for (const alias of aliases) {
    const response = await fetch(`${enabled}${alias}`);
    assert.equal(response.status, 200, alias);
    assertOAuthJson(response);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=300');
    assert.deepEqual(await response.json(), canonical, alias);
  }

  const disabled = await startRouter({ translatorEnabled: false });
  for (const alias of aliases) {
    assert.equal((await fetch(`${disabled}${alias}`)).status, 404, alias);
  }
});

test('requires HTTPS on every owned route unless the client connection is loopback', async () => {
  let upstreamCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    upstreamCalls += 1;
    return jsonResponse(tokenResponse());
  };
  const insecureBase = await startRouter({ fetchImpl, remoteAddress: '198.51.100.10' });
  const callerHeaders = { host: 'localhost' };
  const requests = [
    fetch(`${insecureBase}/.well-known/oauth-protected-resource`, { headers: callerHeaders }),
    fetch(`${insecureBase}/.well-known/oauth-protected-resource/mcp`, { headers: callerHeaders }),
    fetch(`${insecureBase}/.well-known/oauth-authorization-server`, { headers: callerHeaders }),
    fetch(`${insecureBase}/.well-known/oauth-authorization-server/mcp`, { headers: callerHeaders }),
    fetch(`${insecureBase}/.well-known/openid-configuration`, { headers: callerHeaders }),
    fetch(`${insecureBase}/.well-known/openid-configuration/mcp`, { headers: callerHeaders }),
    fetch(`${insecureBase}/oauth/authorize?${authorizationQuery()}`, {
      headers: callerHeaders,
      redirect: 'manual',
    }),
    fetch(`${insecureBase}/oauth/register`, {
      method: 'POST',
      headers: { ...callerHeaders, 'content-type': 'application/json' },
      body: JSON.stringify(registrationRequest()),
    }),
    fetch(`${insecureBase}/oauth/token`, {
      method: 'POST',
      headers: { ...callerHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'refresh-current',
        client_id: 'client-1',
      }),
    }),
  ];

  for (const response of await Promise.all(requests)) {
    assert.equal(response.status, 400);
    assertOAuthJson(response);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      error: 'invalid_request',
      error_description: 'HTTPS is required',
    });
  }
  assert.equal(upstreamCalls, 0);

  const secureBase = await startRouter({ remoteAddress: '198.51.100.11' });
  const secure = await fetch(`${secureBase}/.well-known/oauth-protected-resource`, {
    headers: { 'x-forwarded-proto': 'https' },
  });
  assert.equal(secure.status, 200);
  assertOAuthJson(secure);

  const loopbackBase = await startRouter();
  assert.equal((await fetch(`${loopbackBase}/.well-known/oauth-protected-resource`)).status, 200);

  const unrelated = await fetch(`${insecureBase}/unrelated?padding=${'x'.repeat(8 * 1024)}`, {
    headers: callerHeaders,
  });
  assert.equal(unrelated.status, 200);
  assert.deepEqual(await unrelated.json(), { ok: true });
});

test('redirects a valid S256 request to the fixed Supabase authorize endpoint', async () => {
  const base = await startRouter();
  const response = await fetch(`${base}/oauth/authorize?${authorizationQuery()}`, { redirect: 'manual' });
  const locationHeader = response.headers.get('location');
  assert(locationHeader);
  const location = new URL(locationHeader);

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(location.origin + location.pathname, 'https://project.supabase.co/auth/v1/oauth/authorize');
  assert.equal(location.searchParams.get('response_type'), 'code');
  assert.equal(location.searchParams.get('client_id'), 'client-1');
  assert.equal(location.searchParams.get('redirect_uri'), 'https://client.example/callback?return=%2Fhome');
  assert.equal(location.searchParams.get('code_challenge'), 'A'.repeat(43));
  assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(location.searchParams.get('scope'), 'profile');
  assert.equal(location.searchParams.get('state'), 'state-1');
  assert.equal(location.searchParams.get('resource'), canonicalResource);
  for (const name of location.searchParams.keys()) {
    assert.equal(location.searchParams.getAll(name).length, 1);
  }
});

test('forwards a valid prompt parameter to the upstream authorize endpoint', async () => {
  const base = await startRouter();
  for (const prompt of ['consent', 'login', 'none', 'select_account', 'login consent']) {
    const response = await fetch(
      `${base}/oauth/authorize?${authorizationQuery({ prompt })}`,
      { redirect: 'manual' },
    );
    assert.equal(response.status, 302);
    const location = response.headers.get('location');
    assert(location);
    assert.equal(new URL(location).searchParams.get('prompt'), prompt);
  }
});

test('accepts loopback HTTP authorization redirect URIs', async () => {
  const base = await startRouter();
  for (const redirectUri of [
    'http://localhost/callback',
    'http://127.0.0.42/callback',
    'http://[::1]/callback',
  ]) {
    const response = await fetch(
      `${base}/oauth/authorize?${authorizationQuery({ redirect_uri: redirectUri })}`,
      { redirect: 'manual' },
    );
    assert.equal(response.status, 302);
    const location = response.headers.get('location');
    assert(location);
    assert.equal(new URL(location).searchParams.get('redirect_uri'), redirectUri);
  }
});

test('returns local JSON errors without redirecting invalid authorization requests', async () => {
  const base = await startRouter();
  const cases: Array<{ query: URLSearchParams; error: string; description?: string }> = [];

  const missing = authorizationQuery();
  missing.delete('client_id');
  cases.push({ query: missing, error: 'invalid_request' });

  const duplicate = authorizationQuery();
  duplicate.append('state', 'state-2');
  cases.push({ query: duplicate, error: 'invalid_request' });

  const unknown = authorizationQuery();
  unknown.set('audience', 'https://attacker.example');
  cases.push({ query: unknown, error: 'invalid_request' });

  cases.push({ query: authorizationQuery({ response_type: 'token' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ redirect_uri: 'not-a-uri' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ redirect_uri: 'http://client.example/callback' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ redirect_uri: 'ftp://client.example/callback' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ redirect_uri: 'javascript:alert(1)' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ redirect_uri: 'https://user:password@client.example/callback' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ redirect_uri: 'https://client.example/callback#fragment' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ code_challenge_method: 'plain' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ code_challenge: 'short' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ prompt: 'evil' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ prompt: '' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ prompt: 'consent  login' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ prompt: 'login login' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ prompt: 'none consent' }), error: 'invalid_request' });
  cases.push({ query: authorizationQuery({ prompt: 'login none' }), error: 'invalid_request' });
  cases.push({
    query: authorizationQuery({ resource: 'https://attacker.example/mcp' }),
    error: 'invalid_target',
    description: 'resource is not supported',
  });
  cases.push({
    query: authorizationQuery({ scope: 'profile' }),
    error: 'invalid_scope',
    description: 'scope must contain profile and offline_access',
  });

  for (const item of cases) {
    const response = await fetch(`${base}/oauth/authorize?${item.query}`, { redirect: 'manual' });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('location'), null);
    assertOAuthJson(response);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('pragma'), 'no-cache');
    const body = await response.json() as { error: string; error_description: string };
    assert.equal(body.error, item.error);
    if (item.description !== undefined) assert.equal(body.error_description, item.description);
  }
});

test('rejects every overlong OAuth route URL before parsing, rate limiting, or upstream fetches', async () => {
  let upstreamCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    upstreamCalls += 1;
    return jsonResponse(tokenResponse());
  };
  const base = await startRouter({ fetchImpl });
  const oversized = `padding=${'x'.repeat(8 * 1024)}`;
  const requests = [
    fetch(`${base}/.well-known/oauth-protected-resource?${oversized}`),
    fetch(`${base}/.well-known/oauth-protected-resource/mcp?${oversized}`),
    fetch(`${base}/.well-known/oauth-authorization-server?${oversized}`),
    fetch(`${base}/.well-known/oauth-authorization-server/mcp?${oversized}`),
    fetch(`${base}/.well-known/openid-configuration?${oversized}`),
    fetch(`${base}/.well-known/openid-configuration/mcp?${oversized}`),
    fetch(`${base}/oauth/authorize?${oversized}`, { redirect: 'manual' }),
    fetch(`${base}/oauth/register?${oversized}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(registrationRequest()),
    }),
    fetch(`${base}/oauth/token?${oversized}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'refresh-current',
        client_id: 'client-1',
      }),
    }),
  ];

  for (const response of await Promise.all(requests)) {
    assert.equal(response.status, 414);
    assertOAuthJson(response);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.json() as { error: string }).error, 'invalid_request');
  }
  assert.equal(upstreamCalls, 0);
});

test('enforces independent fixed-window limits for authorize, registration, and token', async () => {
  const base = await startRouter({ now: () => 0 });
  const endpointCases = [
    { path: '/oauth/authorize', method: 'GET', max: 60 },
    { path: '/oauth/register', method: 'POST', max: 20 },
    { path: '/oauth/token', method: 'POST', max: 120 },
  ] as const;

  for (const endpoint of endpointCases) {
    for (let index = 0; index < endpoint.max; index += 1) {
      const response = await fetch(`${base}${endpoint.path}`, { method: endpoint.method, redirect: 'manual' });
      assert.notEqual(response.status, 429);
      await response.body?.cancel();
    }
    const limited = await fetch(`${base}${endpoint.path}`, { method: endpoint.method, redirect: 'manual' });
    assert.equal(limited.status, 429);
    assertOAuthJson(limited);
    assert.equal(limited.headers.get('retry-after'), '60');
    assert.deepEqual(await limited.json(), {
      error: 'temporarily_unavailable',
      error_description: 'request rate limit exceeded',
    });
  }
});

test('rate limits partition callers by IP and reset after the fixed window', async () => {
  let currentTime = 0;
  const base = await startRouter({ now: () => currentTime });
  const requestFrom = (address: string) => fetch(`${base}/oauth/authorize`, {
    headers: { 'x-forwarded-for': address },
    redirect: 'manual',
  });

  for (let index = 0; index < 60; index += 1) {
    const response = await requestFrom('198.51.100.20');
    assert.equal(response.status, 400);
    await response.body?.cancel();
  }
  assert.equal((await requestFrom('198.51.100.20')).status, 429);
  assert.equal((await requestFrom('198.51.100.21')).status, 400);

  currentTime = 60_000;
  assert.equal((await requestFrom('198.51.100.20')).status, 400);
});

test('forwards a translated registration to the fixed endpoint and sanitizes the response', async () => {
  const upstreamCalls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    upstreamCalls.push({ url: String(input), init });
    return jsonResponse(registrationResponse(), 201);
  };
  const base = await startRouter({ fetchImpl });
  const response = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer caller-credential-must-not-forward',
      'x-caller-secret': 'must-not-forward',
    },
    body: JSON.stringify({
      ...registrationRequest(),
      contacts: ['ignored@example.com'],
    }),
  });

  assert.equal(response.status, 201);
  assertOAuthJson(response);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('pragma'), 'no-cache');
  assert.equal(upstreamCalls.length, 1);
  const call = upstreamCalls[0];
  assert(call);
  assert.equal(call.url, 'https://project.supabase.co/auth/v1/oauth/clients/register');
  assert.equal(call.init?.method, 'POST');
  assert.equal(call.init?.redirect, 'manual');
  assert(call.init?.signal instanceof AbortSignal);
  const headers = new Headers(call.init?.headers);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.has('authorization'), false);
  assert.equal(headers.has('x-caller-secret'), false);
  assert.deepEqual(JSON.parse(String(call.init?.body)), {
    ...registrationRequest(),
    contacts: ['ignored@example.com'],
    scope: 'profile',
  });

  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.scope, 'profile offline_access');
  assert.equal(body.client_id, publicDcrClientId);
  assert.equal('contacts' in body, false);
  for (const field of ['client_type', 'registration_type', 'created_at', 'updated_at']) {
    assert.equal(field in body, false);
  }
});

test('returns the exact official confidential registration as a portable secret response', async () => {
  const fetchImpl: typeof fetch = async () => jsonResponse(
    registrationResponse('client_secret_post'),
    201,
  );
  const base = await startRouter({ fetchImpl });
  const response = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(registrationRequest('client_secret_post')),
  });

  assert.equal(response.status, 201);
  assertOAuthJson(response);
  assert.deepEqual(await response.json(), {
    client_id: confidentialDcrClientId,
    client_secret: 'registered-secret',
    redirect_uris: ['https://client.example/callback'],
    token_endpoint_auth_method: 'client_secret_post',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    client_name: 'Example client',
    scope: 'profile offline_access',
  });
});

test('registers omitted grant_types as the exact authorization-code and refresh-token pair', async () => {
  let forwardedBody: Record<string, unknown> | undefined;
  const fetchImpl: typeof fetch = async (_input, init) => {
    forwardedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return jsonResponse({
      ...forwardedBody,
      client_id: publicDcrClientId,
      client_type: 'public',
      registration_type: 'dynamic',
      created_at: '2026-07-17T09:00:00Z',
      updated_at: '2026-07-17T09:00:00Z',
    }, 201);
  };
  const base = await startRouter({ fetchImpl });
  const response = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: ['https://client.example/callback'],
      token_endpoint_auth_method: 'none',
    }),
  });

  assert.equal(response.status, 201);
  assert.deepEqual(forwardedBody?.grant_types, ['authorization_code', 'refresh_token']);
  assert.deepEqual(
    (await response.json() as { grant_types: string[] }).grant_types,
    ['authorization_code', 'refresh_token'],
  );
});

test('rejects invalid registration requests and parser/body limits without contacting upstream', async () => {
  let upstreamCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    upstreamCalls += 1;
    return jsonResponse(registrationResponse());
  };
  const base = await startRouter({ fetchImpl });

  const invalidMethod = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(registrationRequest('private_key_jwt')),
  });
  assert.equal(invalidMethod.status, 400);

  const insecureRedirect = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...registrationRequest(),
      redirect_uris: ['http://client.example/callback'],
    }),
  });
  assert.equal(insecureRedirect.status, 400);

  const partialGrants = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...registrationRequest(),
      grant_types: ['authorization_code'],
    }),
  });
  assert.equal(partialGrants.status, 400);

  const malformed = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"redirect_uris":',
  });
  assert.equal(malformed.status, 400);
  assertOAuthJson(malformed);
  assert.deepEqual(await malformed.json(), {
    error: 'invalid_request',
    error_description: 'request body is invalid',
  });

  const oversized = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...registrationRequest(), client_name: 'x'.repeat(33 * 1024) }),
  });
  assert.equal(oversized.status, 413);
  assertOAuthJson(oversized);
  assert.equal((await oversized.json() as { error: string }).error, 'invalid_request');
  assert.equal(upstreamCalls, 0);
});

test('rejects malformed and oversized registration responses without exposing upstream text', async () => {
  const rawSentinel = 'raw-upstream-registration-secret';
  const responses = [
    new Response(rawSentinel, { status: 201, headers: { 'content-type': 'text/plain' } }),
    new Response('{not-json', { status: 201, headers: { 'content-type': 'application/json' } }),
    jsonResponse({ ...registrationResponse(), unexpected: rawSentinel }, 201),
    jsonResponse({ ...registrationResponse(), client_id: 'not-a-uuid' }, 201),
    jsonResponse({ ...registrationResponse(), client_type: undefined }, 201),
    jsonResponse({ ...registrationResponse(), registration_type: 'manual' }, 201),
    jsonResponse({ ...registrationResponse(), client_name: 'Different client' }, 201),
    jsonResponse({ ...registrationResponse(), client_uri: 'https://unexpected.example' }, 201),
    jsonResponse({ ...registrationResponse(), padding: 'x'.repeat(65 * 1024) }, 201),
  ];
  const fetchImpl: typeof fetch = async () => {
    const response = responses.shift();
    assert(response);
    return response;
  };
  const base = await startRouter({ fetchImpl });

  for (let index = 0; index < 9; index += 1) {
    const response = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(registrationRequest()),
    });
    assert.equal(response.status, 502);
    const text = await response.text();
    assert.match(text, /"error":"server_error"/);
    assert.equal(text.includes(rawSentinel), false);
  }
});

test('translates only exact Supabase DCR validation failures without leaking upstream text', async () => {
  const rawSentinel = 'raw-supabase-validation-detail-must-not-escape';
  const responses = [
    jsonResponse({
      code: 400,
      error_code: 'validation_failed',
      msg: rawSentinel,
    }, 400),
    jsonResponse({
      error_code: 'validation_failed',
      msg: rawSentinel,
    }, 400),
    jsonResponse({
      code: 400,
      error_code: 'unexpected_error',
      msg: rawSentinel,
    }, 400),
  ];
  const fetchImpl: typeof fetch = async () => {
    const response = responses.shift();
    assert(response);
    return response;
  };
  const base = await startRouter({ fetchImpl });

  const translated = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(registrationRequest()),
  });
  assert.equal(translated.status, 400);
  assertOAuthJson(translated);
  assert.deepEqual(await translated.json(), {
    error: 'invalid_client_metadata',
    error_description: 'client registration metadata is invalid',
  });

  for (let index = 0; index < 2; index += 1) {
    const malformed = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(registrationRequest()),
    });
    assert.equal(malformed.status, 502);
    const text = await malformed.text();
    assert.match(text, /"error":"server_error"/);
    assert.equal(text.includes(rawSentinel), false);
  }
});

test('forwards authorization-code fields once and no caller headers', async () => {
  const upstreamCalls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    upstreamCalls.push({ url: String(input), init });
    return jsonResponse(tokenResponse());
  };
  const base = await startRouter({ fetchImpl });
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: 'authorization-code-sentinel',
    code_verifier: 'v'.repeat(43),
    redirect_uri: 'https://client.example/callback?return=%2Fexact path',
    client_id: 'public-client-1',
    resource: canonicalResource,
    scope: 'profile offline_access',
  });
  const response = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-caller-secret': 'must-not-forward',
    },
    body: form,
  });

  assert.equal(response.status, 200);
  assertOAuthJson(response);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('pragma'), 'no-cache');
  assert.equal(upstreamCalls.length, 1);
  const call = upstreamCalls[0];
  assert(call);
  assert.equal(call.url, 'https://project.supabase.co/auth/v1/oauth/token');
  assert.equal(call.init?.redirect, 'manual');
  assert(call.init?.signal instanceof AbortSignal);
  const headers = new Headers(call.init?.headers);
  assert.equal(headers.get('content-type'), 'application/x-www-form-urlencoded');
  assert.equal(headers.has('x-caller-secret'), false);
  assert.equal(headers.has('authorization'), false);
  const forwarded = new URLSearchParams(String(call.init?.body));
  assert.equal(forwarded.get('grant_type'), 'authorization_code');
  assert.equal(forwarded.get('code'), 'authorization-code-sentinel');
  assert.equal(forwarded.get('code_verifier'), 'v'.repeat(43));
  assert.equal(forwarded.get('redirect_uri'), 'https://client.example/callback?return=%2Fexact path');
  assert.equal(forwarded.get('client_id'), 'public-client-1');
  assert.equal(forwarded.has('client_secret'), false);
  assert.equal(forwarded.get('resource'), canonicalResource);
  assert.equal(forwarded.get('scope'), 'profile');
  for (const name of forwarded.keys()) assert.equal(forwarded.getAll(name).length, 1);
});

test('preserves refresh rotation and client_secret_post credentials', async () => {
  const upstreamCalls: RequestInit[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    assert(init);
    upstreamCalls.push(init);
    return jsonResponse(tokenResponse());
  };
  const base = await startRouter({ fetchImpl });
  const response = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-current-sentinel',
      client_id: 'confidential-client-1',
      client_secret: 'client-secret-post-sentinel',
      resource: canonicalResource,
    }),
  });

  assert.equal(response.status, 200);
  assertOAuthJson(response);
  assert.deepEqual(await response.json(), {
    access_token: 'access-next',
    token_type: 'bearer',
    expires_in: 3600,
    refresh_token: 'refresh-next',
    scope: 'profile offline_access',
  });
  const forwarded = new URLSearchParams(String(upstreamCalls[0]?.body));
  assert.equal(forwarded.get('refresh_token'), 'refresh-current-sentinel');
  assert.equal(forwarded.getAll('refresh_token').length, 1);
  assert.equal(forwarded.get('client_id'), 'confidential-client-1');
  assert.equal(forwarded.get('client_secret'), 'client-secret-post-sentinel');
});

test('forwards only syntactically valid Basic authorization to the token endpoint', async () => {
  const forwardedAuthorization: Array<string | null> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    forwardedAuthorization.push(new Headers(init?.headers).get('authorization'));
    return jsonResponse(tokenResponse());
  };
  const base = await startRouter({ fetchImpl });
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: 'refresh-current',
  });
  const validBasic = `Basic ${Buffer.from('client-1:client-secret').toString('base64')}`;
  const accepted = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: validBasic },
    body,
  });
  assert.equal(accepted.status, 200);
  assert.deepEqual(forwardedAuthorization, [validBasic]);

  const caseVariantBasic = `bAsIc ${Buffer.from('client-2:case-sensitive-upstream').toString('base64')}`;
  const caseVariantAccepted = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: caseVariantBasic,
    },
    body,
  });
  assert.equal(caseVariantAccepted.status, 200);
  assert.deepEqual(forwardedAuthorization, [
    validBasic,
    `Basic ${Buffer.from('client-2:case-sensitive-upstream').toString('base64')}`,
  ]);

  for (const { authorization, expectsChallenge } of [
    { authorization: 'Bearer caller-token', expectsChallenge: false },
    { authorization: 'Digest opaque', expectsChallenge: false },
    { authorization: 'Basic !!!', expectsChallenge: true },
  ]) {
    const rejected = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization },
      body,
    });
    assert.equal(rejected.status, 401);
    assert.equal(
      rejected.headers.get('www-authenticate'),
      expectsChallenge ? 'Basic realm="oauth/token"' : null,
    );
    assert.equal((await rejected.json() as { error: string }).error, 'invalid_client');
  }
  assert.deepEqual(forwardedAuthorization, [
    validBasic,
    `Basic ${Buffer.from('client-2:case-sensitive-upstream').toString('base64')}`,
  ]);
});

test('challenges a Basic-authenticated client when upstream rejects its credentials', async () => {
  const fetchImpl: typeof fetch = async () => jsonResponse({
    error: 'invalid_client',
    error_description: 'client authentication failed',
  }, 401);
  const base = await startRouter({ fetchImpl });
  const authorization = `Basic ${Buffer.from('client-1:wrong-secret').toString('base64')}`;
  const response = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', authorization },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-current',
    }),
  });

  assert.equal(response.status, 401);
  assert.equal(response.headers.get('www-authenticate'), 'Basic realm="oauth/token"');
  assert.equal((await response.json() as { error: string }).error, 'invalid_client');
});

test('rejects duplicate, unsupported, and oversized token form fields locally', async () => {
  let upstreamCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    upstreamCalls += 1;
    return jsonResponse(tokenResponse());
  };
  const base = await startRouter({ fetchImpl });
  const cases = [
    'grant_type=refresh_token&refresh_token=one&refresh_token=two&client_id=client-1',
    'grant_type=client_credentials&client_id=client-1',
    'grant_type=refresh_token&refresh_token=one&client_id=client-1&audience=https%3A%2F%2Fattacker.example',
    `grant_type=refresh_token&refresh_token=one&client_id=client-1&resource=${encodeURIComponent('https://attacker.example/mcp')}`,
    new URLSearchParams({
      grant_type: 'authorization_code',
      code: 'authorization-code',
      code_verifier: 'v'.repeat(43),
      redirect_uri: 'http://client.example/callback',
      client_id: 'client-1',
    }).toString(),
  ];
  for (const body of cases) {
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    assert.equal(response.status, 400);
  }

  const oversized = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: 'x'.repeat(17 * 1024),
      client_id: 'client-1',
    }),
  });
  assert.equal(oversized.status, 413);
  assert.equal(upstreamCalls, 0);
});

test('preserves validated upstream OAuth errors and strips nonstandard fields', async () => {
  const upstreamErrors = [
    { status: 400, error: 'invalid_grant' },
    { status: 401, error: 'invalid_client' },
    { status: 403, error: 'invalid_scope' },
  ];
  const fetchImpl: typeof fetch = async () => {
    const next = upstreamErrors.shift();
    assert(next);
    return jsonResponse({
      error: next.error,
      error_description: `${next.error} description`,
      error_uri: 'https://project.supabase.co/docs/oauth-errors',
      internal_detail: 'must-not-escape',
    }, next.status);
  };
  const base = await startRouter({ fetchImpl });
  for (const expected of [
    { status: 400, error: 'invalid_grant' },
    { status: 401, error: 'invalid_client' },
    { status: 403, error: 'invalid_scope' },
  ]) {
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'rejected-refresh-token',
        client_id: 'client-1',
      }),
    });
    assert.equal(response.status, expected.status);
    assert.equal(response.headers.get('www-authenticate'), null);
    assertOAuthJson(response);
    assert.deepEqual(await response.json(), {
      error: expected.error,
      error_description: `${expected.error} description`,
      error_uri: 'https://project.supabase.co/docs/oauth-errors',
    });
  }
});

test('maps timeout/network, redirects, and malformed successes to safe facade errors', async () => {
  const rawSentinel = 'raw-upstream-token-secret';
  const outcomes: Array<Response | Error> = [
    new DOMException('timed out', 'TimeoutError'),
    new Error('network includes raw secret'),
    new Response(null, { status: 302, headers: { location: `https://attacker.example/${rawSentinel}` } }),
    new Response(rawSentinel, { status: 200, headers: { 'content-type': 'text/plain' } }),
    jsonResponse({ ...tokenResponse(), id_token: rawSentinel }),
  ];
  const fetchImpl: typeof fetch = async () => {
    const outcome = outcomes.shift();
    assert(outcome);
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  const base = await startRouter({ fetchImpl });
  for (const expectedError of [
    'temporarily_unavailable',
    'temporarily_unavailable',
    'server_error',
    'server_error',
    'server_error',
  ]) {
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'refresh-current',
        client_id: 'client-1',
      }),
    });
    assert.equal(response.status, expectedError === 'temporarily_unavailable' ? 503 : 502);
    const text = await response.text();
    assert.match(text, new RegExp(`"error":"${expectedError}"`));
    assert.equal(text.includes(rawSentinel), false);
    assert.equal(text.includes('network includes raw secret'), false);
  }
});

test('maps Supabase-native token rejections to invalid_grant without leaking upstream text', async () => {
  const rawSentinel = 'raw-supabase-token-detail-must-not-escape';
  const refreshRejections = [
    [400, 'refresh_token_not_found'],
    [400, 'refresh_token_already_used'],
    [400, 'session_expired'],
    [400, 'session_not_found'],
    [403, 'bad_jwt'],
    [403, 'unknown'],
    [422, 'unknown'],
    [401, 'no_authorization'],
  ] as const;
  const responses = [
    ...refreshRejections.map(([status, errorCode]) =>
      supabaseAuthErrorResponse(status, errorCode, rawSentinel)),
    supabaseAuthErrorResponse(400, 'validation_failed', rawSentinel),
  ];
  const fetchImpl: typeof fetch = async () => {
    const response = responses.shift();
    assert(response);
    return response;
  };
  const base = await startRouter({ fetchImpl });
  const authorizationCodeForm = new URLSearchParams({
    grant_type: 'authorization_code',
    code: 'authorization-code-sentinel',
    code_verifier: 'v'.repeat(43),
    redirect_uri: 'https://client.example/callback?return=%2Fexact path',
    client_id: 'public-client-1',
    resource: canonicalResource,
    scope: 'profile offline_access',
  });
  for (const { body, description } of [
    ...refreshRejections.map(() => ({
      body: refreshTokenForm(),
      description: 'refresh token is invalid, expired, or revoked',
    })),
    { body: authorizationCodeForm, description: 'authorization code is invalid, expired, or already used' },
  ]) {
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    assert.equal(response.status, 400);
    assertOAuthJson(response);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-sb-error-code'), null);
    const text = await response.text();
    assert.equal(text.includes(rawSentinel), false);
    assert.deepEqual(JSON.parse(text), { error: 'invalid_grant', error_description: description });
  }
  assert.equal(responses.length, 0);
});

test('maps Supabase hook timeouts, refresh conflicts, rate limits, and 5xx to temporarily_unavailable', async () => {
  const rawSentinel = 'raw-supabase-transient-detail-must-not-escape';
  const responses = [
    supabaseAuthErrorResponse(422, 'hook_timeout', rawSentinel),
    supabaseAuthErrorResponse(422, 'hook_timeout_after_retry', rawSentinel),
    supabaseAuthErrorResponse(409, 'conflict', rawSentinel),
    supabaseAuthErrorResponse(429, 'over_request_rate_limit', rawSentinel),
    supabaseAuthErrorResponse(500, 'unexpected_failure', rawSentinel),
  ];
  const fetchImpl: typeof fetch = async () => {
    const response = responses.shift();
    assert(response);
    return response;
  };
  const base = await startRouter({ fetchImpl });
  for (let index = 0; index < 5; index += 1) {
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: refreshTokenForm(),
    });
    assert.equal(response.status, 503);
    assertOAuthJson(response);
    const text = await response.text();
    assert.equal(text.includes(rawSentinel), false);
    assert.deepEqual(JSON.parse(text), {
      error: 'temporarily_unavailable',
      error_description: 'upstream authorization server is temporarily unavailable',
    });
  }
});

test('maps Supabase invalid_credentials to invalid_client and challenges only Basic callers', async () => {
  const rawSentinel = 'raw-supabase-client-auth-detail-must-not-escape';
  const fetchImpl: typeof fetch = async () =>
    supabaseAuthErrorResponse(400, 'invalid_credentials', rawSentinel);
  const base = await startRouter({ fetchImpl });
  const basic = `Basic ${Buffer.from('client-1:wrong-secret').toString('base64')}`;
  for (const { headers, body, challenge } of [
    { headers: {}, body: refreshTokenForm(), challenge: null },
    {
      headers: { authorization: basic },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'refresh-current' }),
      challenge: 'Basic realm="oauth/token"',
    },
  ]) {
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body,
    });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('www-authenticate'), challenge);
    const text = await response.text();
    assert.equal(text.includes(rawSentinel), false);
    assert.deepEqual(JSON.parse(text), {
      error: 'invalid_client',
      error_description: 'client authentication failed',
    });
  }
});

test('keeps unrecognised upstream token error bodies as server_error without leaking upstream text', async () => {
  const rawSentinel = 'raw-upstream-token-error-must-not-escape';
  const responses = [
    new Response(rawSentinel, { status: 400, headers: { 'content-type': 'text/plain' } }),
    new Response(`{${rawSentinel}`, { status: 400, headers: { 'content-type': 'application/json' } }),
    jsonResponse({ message: rawSentinel }, 400),
    jsonResponse({ code: 400, msg: rawSentinel }, 400),
  ];
  const fetchImpl: typeof fetch = async () => {
    const response = responses.shift();
    assert(response);
    return response;
  };
  const base = await startRouter({ fetchImpl });
  for (let index = 0; index < 4; index += 1) {
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: refreshTokenForm(),
    });
    assert.equal(response.status, 502);
    const text = await response.text();
    assert.match(text, /"error":"server_error"/);
    assert.equal(text.includes(rawSentinel), false);
  }
});

test('never writes codes, tokens, secrets, or registration credentials to console', async () => {
  const sentinels = [
    'authorization-code-console-sentinel',
    'refresh-token-console-sentinel',
    'client-secret-console-sentinel',
    'registration-token-console-sentinel',
  ];
  const output: string[] = [];
  const original = {
    error: console.error,
    info: console.info,
    log: console.log,
    warn: console.warn,
  };
  console.error = (...values: unknown[]) => { output.push(values.map(String).join(' ')); };
  console.info = (...values: unknown[]) => { output.push(values.map(String).join(' ')); };
  console.log = (...values: unknown[]) => { output.push(values.map(String).join(' ')); };
  console.warn = (...values: unknown[]) => { output.push(values.map(String).join(' ')); };

  try {
    const fetchImpl: typeof fetch = async (input) => String(input).endsWith('/oauth/token')
      ? jsonResponse(tokenResponse())
      : jsonResponse({
        ...registrationResponse('client_secret_post'),
        client_secret: sentinels[2],
        registration_access_token: sentinels[3],
      }, 201);
    const base = await startRouter({ fetchImpl });
    await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: sentinels[0],
        code_verifier: 'v'.repeat(43),
        redirect_uri: 'https://client.example/callback',
        client_id: 'client-1',
      }),
    });
    await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: sentinels[1],
        client_id: 'client-1',
        client_secret: sentinels[2],
      }),
    });
    await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(registrationRequest('client_secret_post')),
    });
  } finally {
    console.error = original.error;
    console.info = original.info;
    console.log = original.log;
    console.warn = original.warn;
  }

  const combined = output.join('\n');
  for (const sentinel of sentinels) assert.equal(combined.includes(sentinel), false);
});

test('publishes protected-resource metadata for each enabled directory resource only', async () => {
  for (const translatorEnabled of [true, false]) {
    const base = await startRouter({ directoryResources: [openaiResource], translatorEnabled });
    const canonical = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json() as Record<string, unknown>;
    const root = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json() as Record<string, unknown>;
    assert.equal(canonical.resource, canonicalResource);
    assert.equal(root.resource, canonicalResource);

    const directory = await fetch(`${base}/.well-known/oauth-protected-resource/mcp/openai`);
    assert.equal(directory.status, 200);
    assertOAuthJson(directory);
    assert.equal(directory.headers.get('cache-control'), 'public, max-age=300');
    assert.deepEqual(await directory.json(), { ...canonical, resource: openaiResource });

    const disabled = await fetch(`${base}/.well-known/oauth-protected-resource/mcp/claude-directory`);
    assert.equal(disabled.status, 404);
  }
});

test('serves the canonical authorization server document on enabled directory aliases only', async () => {
  const base = await startRouter({ directoryResources: [openaiResource] });
  const canonical = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  for (const alias of [
    '/.well-known/oauth-authorization-server/mcp/openai',
    '/.well-known/openid-configuration/mcp/openai',
  ]) {
    const response = await fetch(`${base}${alias}`);
    assert.equal(response.status, 200, alias);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=300');
    assert.deepEqual(await response.json(), canonical, alias);
  }
  for (const alias of [
    '/.well-known/oauth-authorization-server/mcp/claude-directory',
    '/.well-known/openid-configuration/mcp/claude-directory',
  ]) {
    assert.equal((await fetch(`${base}${alias}`)).status, 404, alias);
  }

  const translatorOff = await startRouter({ directoryResources: [openaiResource], translatorEnabled: false });
  assert.equal(
    (await fetch(`${translatorOff}/.well-known/oauth-authorization-server/mcp/openai`)).status,
    404,
  );
});

test('authorize forwards an enabled directory resource unchanged and rejects a disabled one', async () => {
  const base = await startRouter({ directoryResources: [openaiResource] });
  const accepted = await fetch(
    `${base}/oauth/authorize?${authorizationQuery({ resource: openaiResource })}`,
    { redirect: 'manual' },
  );
  assert.equal(accepted.status, 302);
  const location = accepted.headers.get('location');
  assert(location);
  assert.equal(new URL(location).searchParams.get('resource'), openaiResource);

  const rejected = await fetch(
    `${base}/oauth/authorize?${authorizationQuery({ resource: claudeDirectoryResource })}`,
    { redirect: 'manual' },
  );
  assert.equal(rejected.status, 400);
  assert.equal(rejected.headers.get('location'), null);
  assert.deepEqual(await rejected.json(), {
    error: 'invalid_target',
    error_description: 'resource is not supported',
  });
});

test('token forwards an enabled directory resource unchanged and rejects a disabled one', async () => {
  const forwarded: URLSearchParams[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    forwarded.push(new URLSearchParams(String(init?.body)));
    return jsonResponse(tokenResponse());
  };
  const base = await startRouter({ directoryResources: [openaiResource], fetchImpl });
  const refresh = (resource: string) => fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-current',
      client_id: 'client-1',
      resource,
    }),
  });

  const accepted = await refresh(openaiResource);
  assert.equal(accepted.status, 200);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0]?.get('resource'), openaiResource);

  const rejected = await refresh(claudeDirectoryResource);
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), {
    error: 'invalid_target',
    error_description: 'resource is not supported',
  });
  assert.equal(forwarded.length, 1);
});

test('rejects resources whose metadata paths would collide', () => {
  const options = {
    authorizationServer: new URL('https://mcp.presscart.com'),
    upstreamIssuer: new URL('https://project.supabase.co/auth/v1'),
    translatorEnabled: true,
    upstreamTimeoutMs: 1_000,
  };
  for (const resources of [
    [new URL(canonicalResource), new URL(openaiResource), new URL(openaiResource)],
    [new URL(canonicalResource), new URL('https://mcp.presscart.com/mcp/')],
    [new URL(canonicalResource), new URL('https://mcp.presscart.com/')],
  ] as const) {
    assert.throws(
      () => createOAuthRouter({ ...options, resources }),
      /OAuth resources must have distinct, non-root paths\./,
    );
  }
});

test('rejects unsafe upstream error_uri schemes like javascript: and data:', async () => {
  const unsafeErrorUris = [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'https://docs.example/err\r\n',
  ];
  const fetchImpl: typeof fetch = async () => {
    const errorUri = unsafeErrorUris.shift();
    assert(errorUri);
    return jsonResponse({
      error: 'invalid_grant',
      error_description: 'rejected',
      error_uri: errorUri,
    }, 400);
  };
  const base = await startRouter({ fetchImpl });

  for (let index = 0; index < 3; index += 1) {
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: refreshTokenForm(),
    });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), {
      error: 'server_error',
      error_description: 'upstream authorization server response is invalid',
    });
  }
});

test('maps TimeoutError and AbortError during upstream body streaming to 503 temporarily_unavailable', async () => {
  const errors = [
    new DOMException('body timed out', 'TimeoutError'),
    new DOMException('body aborted', 'AbortError'),
  ];
  const fetchImpl: typeof fetch = async () => {
    const streamError = errors.shift();
    assert(streamError);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"access_token":'));
      },
      pull(controller) {
        controller.error(streamError);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const base = await startRouter({ fetchImpl });

  for (let index = 0; index < 2; index += 1) {
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: refreshTokenForm(),
    });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: 'temporarily_unavailable',
      error_description: 'upstream authorization server is temporarily unavailable',
    });
  }
});

test('emits redacted structured JSON logs on rate limits and upstream 5xx without leaking credentials', async () => {
  const warnLogs: string[] = [];
  const errorLogs: string[] = [];
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...values: unknown[]) => { warnLogs.push(values.map(String).join(' ')); };
  console.error = (...values: unknown[]) => { errorLogs.push(values.map(String).join(' ')); };

  try {
    const fetchImpl: typeof fetch = async () => new Response('upstream-secret-body', { status: 503 });
    const base = await startRouter({ fetchImpl, now: () => 0 });

    const upstreamFail = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'super-secret-refresh-token',
        client_id: 'client-1',
        client_secret: 'super-secret-client-credential',
      }),
    });
    assert.equal(upstreamFail.status, 503);

    for (let index = 0; index < 21; index += 1) {
      const response = await fetch(`${base}/oauth/register`, { method: 'POST' });
      await response.body?.cancel();
    }
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }

  assert.ok(errorLogs.length >= 1);
  const parsedError = JSON.parse(errorLogs[0] ?? '{}') as Record<string, unknown>;
  assert.equal(parsedError.statusCode, 503);
  assert.equal(parsedError.upstreamStatus, 503);
  assert.ok(warnLogs.length >= 1);
  const parsedWarn = JSON.parse(warnLogs[0] ?? '{}') as Record<string, unknown>;
  assert.equal(parsedWarn.statusCode, 429);
  assert.equal(parsedWarn.endpoint, 'register');

  const combined = [...warnLogs, ...errorLogs].join('\n');
  for (const secret of ['super-secret-refresh-token', 'super-secret-client-credential', 'upstream-secret-body']) {
    assert.equal(combined.includes(secret), false, secret);
  }
});

test('attaches route-scoped CORS to registered discovery, register, and token routes only', async () => {
  const base = await startRouter({
    directoryResources: [openaiResource],
    fetchImpl: async () => jsonResponse(tokenResponse()),
  });

  // Discovery routes get GET/HEAD/OPTIONS CORS + public cache-control.
  for (const path of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-protected-resource/mcp/openai',
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-authorization-server/mcp/openai',
    '/.well-known/openid-configuration/mcp/openai',
  ]) {
    const get = await fetch(`${base}${path}`);
    assert.equal(get.status, 200, `GET ${path}`);
    assert.equal(get.headers.get('access-control-allow-origin'), '*', `GET ${path}`);
    assert.equal(get.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS', `GET ${path}`);
    assert.equal(get.headers.get('access-control-allow-headers'), 'content-type, accept', `GET ${path}`);
    assert.equal(get.headers.get('cache-control'), 'public, max-age=300', `GET ${path}`);

    const head = await fetch(`${base}${path}`, { method: 'HEAD' });
    assert.equal(head.status, 200, `HEAD ${path}`);
    assert.equal(head.headers.get('access-control-allow-origin'), '*', `HEAD ${path}`);
    assert.equal(await head.text(), '', `HEAD ${path}`);

    const options = await fetch(`${base}${path}`, { method: 'OPTIONS' });
    assert.equal(options.status, 204, `OPTIONS ${path}`);
    assert.equal(options.headers.get('access-control-allow-origin'), '*', `OPTIONS ${path}`);
    assert.equal(options.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS', `OPTIONS ${path}`);
    assert.equal(options.headers.get('access-control-allow-headers'), 'content-type, accept', `OPTIONS ${path}`);
  }

  // Invalid / disabled / encoded discovery aliases return 404 with ZERO CORS headers.
  for (const invalidPath of [
    '/.well-known/oauth-protected-resource/mcp/claude-directory',
    '/.well-known/oauth-protected-resource/mcp/OpenAI',
    '/.well-known/oauth-protected-resource/mcp/open%61i',
    '/.well-known/oauth-protected-resource/mcp/openai/',
    '/.well-known/oauth-authorization-server/mcp/claude-directory',
    '/.well-known/something-else',
  ]) {
    const get = await fetch(`${base}${invalidPath}`);
    assert.equal(get.status, 404, `GET ${invalidPath}`);
    assert.equal(get.headers.get('access-control-allow-origin'), null, `GET ${invalidPath}`);

    const options = await fetch(`${base}${invalidPath}`, { method: 'OPTIONS' });
    assert.equal(options.status, 404, `OPTIONS ${invalidPath}`);
    assert.equal(options.headers.get('access-control-allow-origin'), null, `OPTIONS ${invalidPath}`);
  }

  // /oauth/register and /oauth/token get POST/OPTIONS CORS exposing WWW-Authenticate and Retry-After.
  for (const path of ['/oauth/register', '/oauth/token']) {
    const preflight = await fetch(`${base}${path}`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204, `OPTIONS ${path}`);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*', `OPTIONS ${path}`);
    assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST, OPTIONS', `OPTIONS ${path}`);
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'authorization, content-type', `OPTIONS ${path}`);
    assert.equal(preflight.headers.get('access-control-expose-headers'), 'WWW-Authenticate, Retry-After', `OPTIONS ${path}`);
    assert.equal(preflight.headers.get('access-control-max-age'), '86400', `OPTIONS ${path}`);
  }

  const tokenOk = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: refreshTokenForm(),
  });
  assert.equal(tokenOk.status, 200);
  assert.equal(tokenOk.headers.get('access-control-allow-origin'), '*');
  assert.equal(tokenOk.headers.get('access-control-expose-headers'), 'WWW-Authenticate, Retry-After');

  // /oauth/authorize stays a top-level GET redirect with NO XHR CORS headers.
  const authorize = await fetch(`${base}/oauth/authorize?${authorizationQuery()}`, { redirect: 'manual' });
  assert.equal(authorize.status, 302);
  assert.equal(authorize.headers.get('access-control-allow-origin'), null);
  const authorizeOptions = await fetch(`${base}/oauth/authorize`, { method: 'OPTIONS' });
  assert.equal(authorizeOptions.status, 404);
  assert.equal(authorizeOptions.headers.get('access-control-allow-origin'), null);

  // When translator is disabled, /oauth/* OPTIONS also 404 with zero CORS.
  const disabledBase = await startRouter({ translatorEnabled: false });
  for (const path of ['/oauth/register', '/oauth/token']) {
    const preflight = await fetch(`${disabledBase}${path}`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 404, `disabled OPTIONS ${path}`);
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  }
});

test('custom OAuthRateLimiter enforces unknown-IP bucketing, 429 CORS headers, and fail-closed 503 on throw', async () => {
  const seenKeys: Array<{ endpoint: string; key: string }> = [];
  let mode: 'allow' | 'limit' | 'throw' = 'limit';

  const rateLimiter: OAuthRateLimiter = {
    async limit(endpoint, key) {
      seenKeys.push({ endpoint, key });
      if (mode === 'throw') {
        throw new Error('rate-limiter-backend-down-secret-ip-203.0.113.9');
      }
      if (mode === 'limit') {
        return { success: false, retryAfterSeconds: 60 };
      }
      return { success: true, retryAfterSeconds: 0 };
    },
  };

  const errorLogs: string[] = [];
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = (...values: unknown[]) => { errorLogs.push(values.map(String).join(' ')); };
  console.warn = () => {};

  try {
    const base = await startRouter({
      rateLimiter,
      resolveClientIp: () => undefined,
    });

    const limited = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: refreshTokenForm(),
    });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');
    assert.equal(limited.headers.get('cache-control'), 'no-store');
    assert.equal(limited.headers.get('pragma'), 'no-cache');
    assert.equal(limited.headers.get('access-control-allow-origin'), '*');
    assert.equal(limited.headers.get('access-control-expose-headers'), 'WWW-Authenticate, Retry-After');
    assert.deepEqual(await limited.json(), {
      error: 'temporarily_unavailable',
      error_description: 'request rate limit exceeded',
    });

    mode = 'throw';
    const unavailable = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(registrationRequest()),
    });
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers.get('cache-control'), 'no-store');
    assert.equal(unavailable.headers.get('pragma'), 'no-cache');
    assert.equal(unavailable.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await unavailable.json(), {
      error: 'temporarily_unavailable',
      error_description: 'rate limiter unavailable',
    });
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }

  assert.deepEqual(seenKeys, [
    { endpoint: 'token', key: 'unknown' },
    { endpoint: 'register', key: 'unknown' },
  ]);
  assert.equal(errorLogs.length, 1);
  assert.equal(errorLogs[0]?.includes('203.0.113.9'), false);
});

test('rejects strict non-object JSON primitives on /oauth/register', async () => {
  const base = await startRouter();
  for (const body of ['"hello"', '123', 'true', 'null']) {
    const response = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(response.status, 400, body);
    assert.deepEqual(await response.json(), {
      error: 'invalid_request',
      error_description: 'request body is invalid',
    });
  }
});

test('rejects mismatched Basic Authorization and form-body client_id on /oauth/token with 400 invalid_request', async () => {
  let upstreamCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    upstreamCalls += 1;
    return jsonResponse(tokenResponse());
  };
  const base = await startRouter({ fetchImpl });

  const mismatch = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: `Basic ${Buffer.from('client-1:client-secret').toString('base64')}`,
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-current',
      client_id: 'client-2',
    }),
  });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.headers.get('cache-control'), 'no-store');
  assert.equal(mismatch.headers.get('pragma'), 'no-cache');
  assert.deepEqual(await mismatch.json(), {
    error: 'invalid_request',
    error_description: 'client_id does not match Authorization header',
  });
  assert.equal(upstreamCalls, 0);

  // Matching client_id (exact and RFC 6749 form-urlencoded) is allowed through to upstream.
  for (const [basicUser, bodyClientId] of [
    ['client-1', 'client-1'],
    ['client+one%2F1', 'client one/1'],
  ] as const) {
    const matched = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${basicUser}:client-secret`).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'refresh-current',
        client_id: bodyClientId,
      }),
    });
    assert.equal(matched.status, 200, basicUser);
  }
  assert.equal(upstreamCalls, 2);
});

test('passes the incoming Request as the 3rd argument to OAuthRateLimiter.limit and classifies HTTPS/loopback URLs', async () => {
  const seenRequests: Array<Request | undefined> = [];
  const rateLimiter: OAuthRateLimiter = {
    async limit(_endpoint, _key, request) {
      seenRequests.push(request);
      return { success: true, retryAfterSeconds: 0 };
    },
  };
  const base = await startRouter({
    rateLimiter,
    fetchImpl: async () => jsonResponse(tokenResponse()),
  });

  const response = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: refreshTokenForm(),
  });
  assert.equal(response.status, 200);
  assert.equal(seenRequests.length, 1);
  assert.ok(seenRequests[0] instanceof Request);
  assert.equal(new URL(seenRequests[0].url).pathname, '/oauth/token');

  assert.equal(isHttpsOrLoopbackUrl('https://mcp.presscart.com/oauth/token'), true);
  assert.equal(isHttpsOrLoopbackUrl('http://127.0.0.1:8787/oauth/token'), true);
  assert.equal(isHttpsOrLoopbackUrl('http://localhost:8787/oauth/token'), true);
  assert.equal(isHttpsOrLoopbackUrl('http://[::1]:8787/oauth/token'), true);
  assert.equal(isHttpsOrLoopbackUrl('http://mcp.presscart.com/oauth/token'), false);
  assert.equal(isHttpsOrLoopbackUrl('not-a-url'), false);
});
