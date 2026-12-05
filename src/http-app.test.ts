import assert from 'node:assert/strict';
import { request } from 'node:http';
import { afterEach, test } from 'node:test';

import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';

const { createHttpApp } = await import('./http-app.js');
const { LEGACY_TOOL_COUNT } = await import('./legacy-tools.fixtures.js');
const { pruneAndEvictCache, setBoundedTtlEntry } = await import('./utils/bounded-cache.js');
const {
  apiJson,
  initializeRequest,
  initializeSession,
  listToolNames,
  listenOnLoopback,
  sendMcp,
  sessionHeaders,
  stubPresscartApi,
  TEST_PRESSCART_API_SETTINGS,
} = await import('./http-app.fixtures.js');

type HttpAppConfig = Parameters<typeof createHttpApp>[0];

const API_TOKEN = 'api-token-placeholder';
const TEAM_ID = '0b6b1a52-7c0e-4a39-9d55-1f6a3c0f0a01';
const MCP_SERVER_URL = new URL('https://mcp.presscart.test/mcp');
const ALLOWED_ORIGIN = 'https://mcp.presscart.test';
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function baseConfig(overrides: Partial<HttpAppConfig> = {}): HttpAppConfig {
  return {
    host: '127.0.0.1',
    mcpServerUrl: MCP_SERVER_URL,
    allowedOrigins: [ALLOWED_ORIGIN],
    sessionIdleTtlMs: 60_000,
    ...TEST_PRESSCART_API_SETTINGS,
    ...overrides,
  };
}

async function start(config: HttpAppConfig) {
  const httpApp = createHttpApp(config);
  const server = await listenOnLoopback(httpApp.app);
  cleanups.push(async () => {
    await httpApp.closeAllSessions();
    await server.close();
  });
  return { httpApp, base: server.base };
}

function stubApi() {
  const api = stubPresscartApi(call => {
    if (call.url.pathname === '/auth/token') {
      return apiJson({
        source: 'api_token',
        team_id: TEAM_ID,
        token_type: 'api_token',
        scopes: ['teams.lists'],
        pro_pricing_enabled: false,
      });
    }
    if (call.url.pathname === '/teams') return apiJson({ records: [], total_records: 0 });
    return apiJson({ error: 'unexpected' }, 404);
  });
  cleanups.push(api.restore);
  return api;
}

function oauthAuthInfo(token: string): AuthInfo {
  return {
    token,
    clientId: 'client-1',
    scopes: ['profile'],
    expiresAt: Math.floor(Date.now() / 1000) + 3_600,
    extra: { source: 'mcp', sub: 'user-1', oauth_grant_id: 'grant-1' },
  };
}

function oauthConfig(verifiedTokens: string[] = ['access-good']): NonNullable<HttpAppConfig['oauth']> {
  const verifier: OAuthTokenVerifier = {
    async verifyAccessToken(token) {
      if (!verifiedTokens.includes(token)) throw new InvalidTokenError('Invalid or expired token');
      return oauthAuthInfo(token);
    },
  };
  return {
    issuer: new URL('https://project.supabase.co/auth/v1'),
    resource: MCP_SERVER_URL,
    audiences: [MCP_SERVER_URL],
    translatorEnabled: false,
    upstreamTimeoutMs: 1_000,
    createVerifier: () => verifier,
  };
}

test(`legacy /mcp initializes, lists ${LEGACY_TOOL_COUNT} tools, calls a tool, streams, and deletes with an API token`, async () => {
  const api = stubApi();
  const { base, httpApp } = await start(baseConfig());
  const tokenHeader = { 'x-presscart-api-token': API_TOKEN };

  const sessionId = await initializeSession(base, '/mcp', tokenHeader);
  assert.equal(httpApp.sessions.size, 1);
  assert.equal((await listToolNames(base, '/mcp', sessionId)).length, LEGACY_TOOL_COUNT);

  const call = await sendMcp(base, '/mcp', {
    body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_teams', arguments: {} } },
    headers: sessionHeaders(sessionId),
  });
  assert.equal(call.status, 200);
  const teamsCall = api.calls.find(entry => entry.url.pathname === '/teams');
  assert.ok(teamsCall);
  assert.equal(teamsCall.headers.get('authorization'), `Bearer ${API_TOKEN}`);

  const controller = new AbortController();
  const stream = await fetch(`${base}/mcp`, {
    headers: { accept: 'text/event-stream', ...sessionHeaders(sessionId) },
    signal: controller.signal,
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/);
  controller.abort();

  const deleted = await sendMcp(base, '/mcp', { method: 'DELETE', headers: sessionHeaders(sessionId) });
  assert.equal(deleted.status, 200);
  assert.equal(httpApp.sessions.size, 0);

  const afterDelete = await sendMcp(base, '/mcp', {
    body: { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
    headers: sessionHeaders(sessionId),
  });
  assert.equal(afterDelete.status, 404);
  assert.deepEqual(afterDelete.body, {
    jsonrpc: '2.0',
    error: { code: -32001, message: 'Session not found' },
    id: null,
  });
});

test('legacy /mcp keeps its request validation errors', async () => {
  stubApi();
  const { base } = await start(baseConfig());

  const noSession = await sendMcp(base, '/mcp', {
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  });
  assert.equal(noSession.status, 400);
  assert.deepEqual(noSession.body, {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Bad Request: Mcp-Session-Id header is required' },
    id: null,
  });

  const unknownSession = await sendMcp(base, '/mcp', {
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    headers: sessionHeaders('00000000-0000-4000-8000-000000000000'),
  });
  assert.equal(unknownSession.status, 404);

  const bearerWithoutOAuth = await sendMcp(base, '/mcp', {
    body: initializeRequest(),
    headers: { authorization: 'Bearer something' },
  });
  assert.equal(bearerWithoutOAuth.status, 400);
  assert.deepEqual(bearerWithoutOAuth.body, {
    jsonrpc: '2.0',
    error: {
      code: -32000,
      message:
        'Authorization is reserved for MCP OAuth. Use X-Presscart-API-Token to provide the upstream Presscart credential.',
    },
    id: null,
  });

  const getWithoutSession = await sendMcp(base, '/mcp', { method: 'GET' });
  assert.equal(getWithoutSession.status, 400);

  const put = await sendMcp(base, '/mcp', { method: 'PUT', body: {} });
  assert.equal(put.status, 405);
  assert.deepEqual(put.body, {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed' },
    id: null,
  });

  const health = await fetch(`${base}/health`);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await fetch(`${base}/elsewhere`)).status, 404);
});

test('legacy /mcp explains a request body over the size limit', async () => {
  stubApi();
  const { base } = await start(baseConfig());

  const request = initializeRequest();
  const response = await sendMcp(base, '/mcp', {
    body: { ...request, params: { ...request.params, padding: 'x'.repeat(150_000) } },
  });

  assert.equal(response.status, 413);
  const body = response.body as { error: { message: string } };
  assert.match(body.error.message, /100 KB/);
});

test('legacy /mcp keeps CORS preflight and origin validation', async () => {
  stubApi();
  const { base } = await start(baseConfig());

  const preflight = await fetch(`${base}/mcp`, {
    method: 'OPTIONS',
    headers: {
      origin: ALLOWED_ORIGIN,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, mcp-session-id',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, DELETE, OPTIONS');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'content-type, mcp-session-id');

  const blocked = await sendMcp(base, '/mcp', {
    body: initializeRequest(),
    headers: { origin: 'https://attacker.example', 'x-presscart-api-token': API_TOKEN },
  });
  assert.equal(blocked.status, 403);
  assert.deepEqual(blocked.body, {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Invalid Origin header' },
    id: null,
  });
});

test('cleanupExpiredState closes sessions idle past the TTL', async () => {
  stubApi();
  const { base, httpApp } = await start(baseConfig({ sessionIdleTtlMs: 1_000 }));
  await initializeSession(base, '/mcp', { 'x-presscart-api-token': API_TOKEN });
  assert.equal(httpApp.sessions.size, 1);

  httpApp.cleanupExpiredState(Date.now() + 500);
  assert.equal(httpApp.sessions.size, 1);
  httpApp.cleanupExpiredState(Date.now() + 5_000);
  assert.equal(httpApp.sessions.size, 0);
});

test('legacy /mcp with OAuth challenges with the canonical metadata URL and accepts verified tokens', async () => {
  stubApi();
  const { base } = await start(baseConfig({ oauth: oauthConfig() }));

  const unauthenticated = await sendMcp(base, '/mcp', { body: initializeRequest() });
  assert.equal(unauthenticated.status, 401);
  assert.match(
    unauthenticated.headers.get('www-authenticate') ?? '',
    /resource_metadata="https:\/\/mcp\.presscart\.test\/\.well-known\/oauth-protected-resource\/mcp"/,
  );

  const legacyHeader = await sendMcp(base, '/mcp', {
    body: initializeRequest(),
    headers: { authorization: 'Bearer access-good', 'x-presscart-api-token': API_TOKEN },
  });
  assert.equal(legacyHeader.status, 400);

  const sessionId = await initializeSession(base, '/mcp', { authorization: 'Bearer access-good' });
  assert.equal(
    (await listToolNames(base, '/mcp', sessionId, { authorization: 'Bearer access-good' })).length,
    LEGACY_TOOL_COUNT,
  );

  const metadata = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
  assert.equal(metadata.status, 200);
  assert.equal(((await metadata.json()) as { resource: string }).resource, MCP_SERVER_URL.href);
});

const CHALLENGE_PATH = '/.well-known/openai-apps-challenge';
const CHALLENGE_TOKEN = 'openai-challenge-placeholder';

// fetch ignores a caller-supplied Host header, so host-allowlist checks go through node:http.
function getWithHeaders(url: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(url, { headers }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('serves the OpenAI apps challenge token as exact plain text without OAuth', async () => {
  const { base } = await start(baseConfig({ oauth: oauthConfig(), openaiAppsChallengeToken: CHALLENGE_TOKEN }));

  const challenge = await fetch(`${base}${CHALLENGE_PATH}`);
  assert.equal(challenge.status, 200);
  assert.equal(challenge.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(challenge.headers.get('cache-control'), 'no-store');
  assert.equal(challenge.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await challenge.text(), CHALLENGE_TOKEN);

  const head = await fetch(`${base}${CHALLENGE_PATH}`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(head.headers.get('content-length'), String(CHALLENGE_TOKEN.length));
  assert.equal(await head.text(), '');
});

test('serves the OpenAI apps challenge on allowlisted hosts regardless of Origin', async () => {
  const { base } = await start(baseConfig({
    allowedHosts: ['mcp.presscart.test'],
    openaiAppsChallengeToken: CHALLENGE_TOKEN,
  }));

  const publicHost = await getWithHeaders(`${base}${CHALLENGE_PATH}`, {
    host: 'mcp.presscart.test',
    origin: 'https://platform.openai.com',
  });
  assert.equal(publicHost.status, 200);
  assert.equal(publicHost.body, CHALLENGE_TOKEN);

  const otherHost = await getWithHeaders(`${base}${CHALLENGE_PATH}`, { host: 'other.presscart.test' });
  assert.equal(otherHost.status, 403);
});

test('returns 404 for the OpenAI apps challenge when no token is configured', async () => {
  for (const openaiAppsChallengeToken of [undefined, '']) {
    const { base } = await start(baseConfig({ openaiAppsChallengeToken }));
    const challenge = await fetch(`${base}${CHALLENGE_PATH}`);
    assert.equal(challenge.status, 404, `token=${JSON.stringify(openaiAppsChallengeToken)}`);
    assert.deepEqual(await challenge.json(), { error: 'Not found' });
  }
});

test('serves the OpenAI apps challenge only on GET and HEAD at the exact path', async () => {
  const { base } = await start(baseConfig({ openaiAppsChallengeToken: CHALLENGE_TOKEN }));

  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
    const response = await fetch(`${base}${CHALLENGE_PATH}`, { method });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'GET, HEAD', method);
    assert.deepEqual(await response.json(), { error: 'Method not allowed' }, method);
  }

  for (const variant of [`${CHALLENGE_PATH}/`, CHALLENGE_PATH.toUpperCase()]) {
    assert.equal((await fetch(`${base}${variant}`)).status, 404, variant);
  }
});

test('serves the MCP Server Card publicly at /mcp/server-card, with caching and open CORS, even with OAuth on', async () => {
  const { base } = await start(baseConfig({ oauth: oauthConfig() }));

  const response = await fetch(`${base}/mcp/server-card`, {
    headers: { accept: 'application/mcp-server-card+json', origin: 'https://not-allowed.example' },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^application\/mcp-server-card\+json/);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(response.headers.get('cache-control'), 'public, max-age=3600');
  const card = (await response.json()) as { name: string; remotes: Array<{ url: string }> };
  assert.equal(card.name, 'com.presscart/presscart');
  assert.deepEqual(card.remotes.map(remote => remote.url), [MCP_SERVER_URL.href]);

  const etag = response.headers.get('etag');
  assert.ok(etag);
  const revalidated = await fetch(`${base}/mcp/server-card`, { headers: { 'if-none-match': etag } });
  assert.equal(revalidated.status, 304);

  const preflight = await fetch(`${base}/mcp/server-card`, { method: 'OPTIONS', headers: { origin: 'https://not-allowed.example' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
});

test('the Server Card route does not open the MCP endpoint itself', async () => {
  const { base } = await start(baseConfig({ oauth: oauthConfig() }));
  const response = await sendMcp(base, '/mcp', { method: 'POST', body: initializeRequest() });
  assert.equal(response.status, 401);
});

test('host header validation rejects userinfo, path, obfuscated IPv4, and accepts case-insensitive hosts', async () => {
  const { base } = await start(baseConfig({
    allowedHosts: ['MCP.Presscart.Test', '::1'],
  }));

  for (const host of ['mcp.presscart.test', 'MCP.PRESSCART.TEST:443', '[::1]:8080']) {
    const ok = await getWithHeaders(`${base}/health`, { host });
    assert.equal(ok.status, 200, host);
  }

  for (const host of [
    'evil@mcp.presscart.test',
    'mcp.presscart.test/evil',
    'mcp.presscart.test?evil',
    'mcp.presscart.test#evil',
    'mcp.presscart.test\\evil',
    'mcp.presscart.test:99999',
    'mcp.presscart.test:',
    '2130706433',
    'other.presscart.test',
  ]) {
    const blocked = await getWithHeaders(`${base}/health`, { host });
    assert.equal(blocked.status, 403, host);
  }
});

test('OAuth register and token parsers are not shadowed by the MCP JSON body parser', async () => {
  const { base } = await start(baseConfig({
    oauth: {
      ...oauthConfig(),
      translatorEnabled: true,
    },
  }));

  const malformedRegister = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"redirect_uris":',
  });
  assert.equal(malformedRegister.status, 400);
  assert.deepEqual(await malformedRegister.json(), {
    error: 'invalid_request',
    error_description: 'request body is invalid',
  });

  // 40 KB exceeds OAuth register's 32 KB limit even though it is under MCP's 100 KB limit.
  const oversizedRegister = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: ['https://client.example/callback'],
      token_endpoint_auth_method: 'none',
      client_name: 'x'.repeat(40 * 1024),
    }),
  });
  assert.equal(oversizedRegister.status, 413);
  assert.equal(((await oversizedRegister.json()) as { error: string }).error, 'invalid_request');

  // RFC 6749 §4.1.3 requires application/x-www-form-urlencoded on /oauth/token; JSON must be rejected.
  const jsonToken = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-current',
      client_id: 'client-1',
    }),
  });
  assert.equal(jsonToken.status, 400);
  assert.deepEqual(await jsonToken.json(), {
    error: 'invalid_request',
    error_description: 'token request is invalid',
  });
});

test('malformed JSON on /mcp returns HTTP 400 JSON-RPC -32700 instead of 500', async () => {
  stubApi();
  const { base } = await start(baseConfig());

  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: '{"jsonrpc":',
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    jsonrpc: '2.0',
    error: { code: -32700, message: 'Invalid JSON request body' },
    id: null,
  });
});

test('CORS preflight intersects requested headers with an explicit allowlist', async () => {
  stubApi();
  const legacyApp = await start(baseConfig());

  const filteredLegacy = await fetch(`${legacyApp.base}/mcp`, {
    method: 'OPTIONS',
    headers: {
      origin: ALLOWED_ORIGIN,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'X-Evil-Header, Content-Type, X-Presscart-API-Token, Mcp-Session-Id',
    },
  });
  assert.equal(filteredLegacy.status, 204);
  assert.equal(
    filteredLegacy.headers.get('access-control-allow-headers'),
    'content-type, x-presscart-api-token, mcp-session-id',
  );

  const onlyDisallowed = await fetch(`${legacyApp.base}/mcp`, {
    method: 'OPTIONS',
    headers: {
      origin: ALLOWED_ORIGIN,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'x-evil-header, x-other-injected',
    },
  });
  assert.equal(onlyDisallowed.status, 204);
  assert.equal(
    onlyDisallowed.headers.get('access-control-allow-headers'),
    'accept, authorization, content-type, mcp-protocol-version, mcp-session-id',
  );

  const oauthApp = await start(baseConfig({ oauth: oauthConfig() }));
  const filteredOAuth = await fetch(`${oauthApp.base}/mcp`, {
    method: 'OPTIONS',
    headers: {
      origin: ALLOWED_ORIGIN,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization, x-presscart-api-token, x-evil-header',
    },
  });
  assert.equal(filteredOAuth.status, 204);
  assert.equal(filteredOAuth.headers.get('access-control-allow-headers'), 'authorization');
});

test('PUT /mcp/ and PUT /MCP return 405 Method not allowed consistently', async () => {
  stubApi();
  const { base } = await start(baseConfig());

  for (const path of ['/mcp/', '/MCP', '/MCP/']) {
    const put = await sendMcp(base, path, { method: 'PUT', body: {} });
    assert.equal(put.status, 405, path);
    assert.deepEqual(put.body, {
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed' },
      id: null,
    }, path);
  }
});

test('bounded sessions and tokenCache evict least-recently-used and oldest entries', async () => {
  const api = stubApi();
  const { base, httpApp } = await start(baseConfig({
    maxSessions: 2,
    maxTokenCacheEntries: 2,
  }));

  const s1 = await initializeSession(base, '/mcp', { 'x-presscart-api-token': 'token-1' });
  const s2 = await initializeSession(base, '/mcp', { 'x-presscart-api-token': 'token-2' });
  assert.equal(httpApp.sessions.size, 2);

  // Touch s1 so s2 becomes the least-recently-used session.
  await listToolNames(base, '/mcp', s1);

  const s3 = await initializeSession(base, '/mcp', { 'x-presscart-api-token': 'token-3' });
  assert.equal(httpApp.sessions.size, 2);
  assert.equal(httpApp.sessions.has(s1), true);
  assert.equal(httpApp.sessions.has(s2), false);
  assert.equal(httpApp.sessions.has(s3), true);

  // token-1 was evicted when token-3 was cached, so verifying token-1 again calls /auth/token.
  const authCallsBefore = api.calls.filter(call => call.url.pathname === '/auth/token').length;
  assert.equal(authCallsBefore, 3);
  await initializeSession(base, '/mcp', { 'x-presscart-api-token': 'token-1' });
  const authCallsAfter = api.calls.filter(call => call.url.pathname === '/auth/token').length;
  assert.equal(authCallsAfter, 4);
});

function createDeferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

test('legacy request awaiting token verification does not reinsert an evicted session', async () => {
  const slowPostStarted = createDeferred();
  const releaseSlowPost = createDeferred();
  const slowDeleteStarted = createDeferred();
  const releaseSlowDelete = createDeferred();

  const api = stubPresscartApi(async call => {
    if (call.url.pathname === '/auth/token') {
      const auth = call.headers.get('authorization');
      if (auth === 'Bearer slow-post-token') {
        slowPostStarted.resolve();
        await releaseSlowPost.promise;
      } else if (auth === 'Bearer slow-delete-token') {
        slowDeleteStarted.resolve();
        await releaseSlowDelete.promise;
      }
      return apiJson({
        source: 'api_token',
        team_id: TEAM_ID,
        token_type: 'api_token',
        scopes: ['teams.lists'],
        pro_pricing_enabled: false,
      });
    }
    return apiJson({ error: 'unexpected' }, 404);
  });
  cleanups.push(api.restore);

  const { base, httpApp } = await start(baseConfig({ maxSessions: 1 }));

  // Initialize session 1 without an API token so the follow-up request verifies against /auth/token.
  const s1 = await initializeSession(base, '/mcp');
  assert.equal(httpApp.sessions.size, 1);

  const stalePostPromise = sendMcp(base, '/mcp', {
    body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    headers: sessionHeaders(s1, { 'x-presscart-api-token': 'slow-post-token' }),
  });

  await slowPostStarted.promise;

  // Evict s1 by creating s2 while s1's /auth/token verification is still in flight.
  const s2 = await initializeSession(base, '/mcp');
  assert.equal(httpApp.sessions.size, 1);
  assert.equal(httpApp.sessions.has(s1), false);
  assert.equal(httpApp.sessions.has(s2), true);

  releaseSlowPost.resolve();
  const stalePost = await stalePostPromise;
  assert.equal(stalePost.status, 404);
  assert.deepEqual(stalePost.body, {
    jsonrpc: '2.0',
    error: { code: -32001, message: 'Session not found' },
    id: null,
  });
  assert.equal(httpApp.sessions.size, 1);
  assert.equal(httpApp.sessions.has(s1), false);
  assert.equal(httpApp.sessions.has(s2), true);

  // Also verify handleSessionRequest (DELETE) rejects an evicted session after slow verification.
  const staleDeletePromise = sendMcp(base, '/mcp', {
    method: 'DELETE',
    headers: sessionHeaders(s2, { 'x-presscart-api-token': 'slow-delete-token' }),
  });

  await slowDeleteStarted.promise;

  const s3 = await initializeSession(base, '/mcp');
  assert.equal(httpApp.sessions.size, 1);
  assert.equal(httpApp.sessions.has(s2), false);
  assert.equal(httpApp.sessions.has(s3), true);

  releaseSlowDelete.resolve();
  const staleDelete = await staleDeletePromise;
  assert.equal(staleDelete.status, 404);
  assert.deepEqual(staleDelete.body, {
    jsonrpc: '2.0',
    error: { code: -32001, message: 'Session not found' },
    id: null,
  });
  assert.equal(httpApp.sessions.size, 1);
  assert.equal(httpApp.sessions.has(s2), false);
  assert.equal(httpApp.sessions.has(s3), true);
});

test('stopAcceptingNewSessions and closeAllSessions reject new initialize requests with 503', async () => {
  const api = stubApi();
  const { base, httpApp } = await start(baseConfig());

  await initializeSession(base, '/mcp', { 'x-presscart-api-token': API_TOKEN });
  assert.equal(httpApp.sessions.size, 1);
  const authCallsBeforeStop = api.calls.filter(call => call.url.pathname === '/auth/token').length;

  httpApp.stopAcceptingNewSessions();

  const rejectedAfterStop = await sendMcp(base, '/mcp', {
    body: initializeRequest(),
    headers: { 'x-presscart-api-token': 'another-token' },
  });
  assert.equal(rejectedAfterStop.status, 503);
  assert.deepEqual(rejectedAfterStop.body, {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Server is shutting down' },
    id: null,
  });
  assert.equal(httpApp.sessions.size, 1);
  assert.equal(
    api.calls.filter(call => call.url.pathname === '/auth/token').length,
    authCallsBeforeStop,
  );

  await httpApp.closeAllSessions();
  assert.equal(httpApp.sessions.size, 0);

  const rejectedAfterClose = await sendMcp(base, '/mcp', {
    body: initializeRequest(),
  });
  assert.equal(rejectedAfterClose.status, 503);
  assert.deepEqual(rejectedAfterClose.body, {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Server is shutting down' },
    id: null,
  });
  assert.equal(httpApp.sessions.size, 0);
});

test('in-flight initialize request is rejected with 503 if closeAllSessions runs before completion', async () => {
  const authStarted = createDeferred();
  const releaseAuth = createDeferred();

  const api = stubPresscartApi(async call => {
    if (call.url.pathname === '/auth/token') {
      authStarted.resolve();
      await releaseAuth.promise;
      return apiJson({
        source: 'api_token',
        team_id: TEAM_ID,
        token_type: 'api_token',
        scopes: ['teams.lists'],
        pro_pricing_enabled: false,
      });
    }
    return apiJson({ error: 'unexpected' }, 404);
  });
  cleanups.push(api.restore);

  const { base, httpApp } = await start(baseConfig());

  const initPromise = sendMcp(base, '/mcp', {
    body: initializeRequest(),
    headers: { 'x-presscart-api-token': 'slow-init-token' },
  });

  await authStarted.promise;
  await httpApp.closeAllSessions();
  releaseAuth.resolve();

  const response = await initPromise;
  assert.equal(response.status, 503);
  assert.deepEqual(response.body, {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Server is shutting down' },
    id: null,
  });
  assert.equal(httpApp.sessions.size, 0);
});

test('bounded TTL cache helper sweeps exact-boundary expired entries before FIFO eviction', () => {
  const cache = new Map<string, { expiresAt: number }>();
  let nowMs = 1_000;
  const isExpired = (entry: { expiresAt: number }) => nowMs >= entry.expiresAt;

  // Insert an older long-lived entry and a newer short-lived entry.
  setBoundedTtlEntry(cache, 'long', { expiresAt: 10_000 }, 2, isExpired);
  setBoundedTtlEntry(cache, 'short', { expiresAt: 5_000 }, 2, isExpired);
  assert.deepEqual([...cache.keys()], ['long', 'short']);

  // At the exact expiry boundary of 'short', sweeping removes 'short' and preserves 'long'.
  nowMs = 5_000;
  setBoundedTtlEntry(cache, 'next', { expiresAt: 15_000 }, 2, isExpired);
  assert.deepEqual([...cache.keys()], ['long', 'next']);

  // When all entries are valid and full, oldest key ('long') is FIFO-evicted.
  setBoundedTtlEntry(cache, 'newest', { expiresAt: 20_000 }, 2, isExpired);
  assert.deepEqual([...cache.keys()], ['next', 'newest']);

  // Updating an existing key refreshes its position without evicting the sibling.
  setBoundedTtlEntry(cache, 'next', { expiresAt: 25_000 }, 2, isExpired);
  assert.deepEqual([...cache.keys()], ['newest', 'next']);

  // Direct pruneAndEvictCache respects exact boundary too.
  nowMs = 20_000;
  pruneAndEvictCache(cache, 2, isExpired);
  assert.deepEqual([...cache.keys()], ['next']);
});

test('tokenCache enforces exact TTL boundary in lookup/cleanup and eagerly deletes expired entries on lookup', async () => {
  let nowMs = 1_000;
  let rejectTokenA = false;
  const api = stubPresscartApi(call => {
    if (call.url.pathname === '/auth/token') {
      const auth = call.headers.get('authorization');
      if (rejectTokenA && auth === 'Bearer token-a') {
        return apiJson({ error: 'revoked' }, 401);
      }
      return apiJson({
        source: 'api_token',
        team_id: TEAM_ID,
        token_type: 'api_token',
        scopes: ['teams.lists'],
        pro_pricing_enabled: false,
      });
    }
    return apiJson({ error: 'unexpected' }, 404);
  });
  cleanups.push(api.restore);

  const { base, httpApp } = await start(baseConfig({
    maxTokenCacheEntries: 2,
    now: () => nowMs,
  }));
  const countAuthCalls = (token: string) =>
    api.calls.filter(
      call => call.url.pathname === '/auth/token' && call.headers.get('authorization') === `Bearer ${token}`,
    ).length;

  await initializeSession(base, '/mcp', { 'x-presscart-api-token': 'token-a' });
  await initializeSession(base, '/mcp', { 'x-presscart-api-token': 'token-b' });
  assert.equal(countAuthCalls('token-a'), 1);
  assert.equal(countAuthCalls('token-b'), 1);

  // 1ms before the 60_000ms TTL boundary is still a cache hit.
  nowMs = 60_999;
  await initializeSession(base, '/mcp', { 'x-presscart-api-token': 'token-a' });
  assert.equal(countAuthCalls('token-a'), 1);

  // At the exact 60_000ms boundary, lookup misses, rejects revoked token, and eagerly deletes it.
  nowMs = 61_000;
  rejectTokenA = true;
  const expiredResp = await sendMcp(base, '/mcp', {
    body: initializeRequest(),
    headers: { 'x-presscart-api-token': 'token-a' },
  });
  assert.equal(expiredResp.status, 401);
  assert.equal(countAuthCalls('token-a'), 2);

  // Confirm eager deletion: even if clock is 1ms before TTL, token-a is no longer cached.
  nowMs = 60_999;
  rejectTokenA = false;
  await initializeSession(base, '/mcp', { 'x-presscart-api-token': 'token-a' });
  assert.equal(countAuthCalls('token-a'), 3);

  // cleanupExpiredState also evicts at the exact 60_000ms boundary (not 60_001ms).
  httpApp.cleanupExpiredState(61_000);
  await initializeSession(base, '/mcp', { 'x-presscart-api-token': 'token-b' });
  assert.equal(countAuthCalls('token-b'), 2);
});

test('empty or whitespace-only allowedOrigins fails closed instead of allowing all origins', async () => {
  stubApi();
  for (const allowedOrigins of [[], ['   ', '']]) {
    const { base } = await start(baseConfig({ allowedOrigins }));

    const blockedPost = await sendMcp(base, '/mcp', {
      body: initializeRequest(),
      headers: { origin: 'https://attacker.example', 'x-presscart-api-token': API_TOKEN },
    });
    assert.equal(blockedPost.status, 403);
    assert.equal(blockedPost.headers.get('access-control-allow-origin'), null);

    const blockedPreflight = await fetch(`${base}/mcp`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://attacker.example',
        'access-control-request-method': 'POST',
      },
    });
    assert.equal(blockedPreflight.status, 403);
    assert.equal(blockedPreflight.headers.get('access-control-allow-origin'), null);

    // Non-browser clients without an Origin header are still permitted.
    const noOrigin = await sendMcp(base, '/mcp', {
      body: initializeRequest(),
      headers: { 'x-presscart-api-token': API_TOKEN },
    });
    assert.equal(noOrigin.status, 200);
  }
});

test('host header validation brackets bare IPv6 addresses without miswrapping host:port entries', async () => {
  const { base } = await start(baseConfig({
    allowedHosts: ['2001:DB8::1', 'mcp.presscart.test:8080'],
  }));

  const ipv6 = await getWithHeaders(`${base}/health`, { host: '[2001:db8::1]:443' });
  assert.equal(ipv6.status, 200);

  const miswrappedHostPort = await getWithHeaders(`${base}/health`, { host: '[mcp.presscart.test:8080]' });
  assert.equal(miswrappedHostPort.status, 403);
});
