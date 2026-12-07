import assert from 'node:assert/strict';
import { request as nodeHttpRequest } from 'node:http';
import { afterEach, test } from 'node:test';

import {
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
} from '@modelcontextprotocol/server';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';
delete process.env.PRESSCART_APP_URL;

const { createHttpApp } = await import('./http-app.js');
const { DIRECTORY_PROFILES, STAGE_A_TOOLS } = await import('./directory/policy.js');
const { LEGACY_TOOL_COUNT } = await import('./legacy-tools.fixtures.js');
const {
  apiJson,
  initializeRequest,
  legacyProtocolHeaders,
  listToolNames,
  listenOnLoopback,
  readResult,
  sendMcp,
  sendModernMcp,
  stubPresscartApi,
  TEST_PRESSCART_API_SETTINGS,
} = await import('./http-app.fixtures.js');

type HttpAppConfig = Parameters<typeof createHttpApp>[0];
type OAuthConfig = NonNullable<HttpAppConfig['oauth']>;

const API_TOKEN = 'api-token-placeholder';
const TEAM_ID = '0b6b1a52-7c0e-4a39-9d55-1f6a3c0f0a01';
const CANONICAL = new URL('https://mcp.presscart.test/mcp');
const OPENAI = 'https://mcp.presscart.test/mcp/openai';
const ALLOWED_ORIGIN = 'https://mcp.presscart.test';
const tokenHeader = { 'x-presscart-api-token': API_TOKEN };
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(overrides: Partial<HttpAppConfig> = {}) {
  const httpApp = createHttpApp({
    host: '127.0.0.1',
    mcpServerUrl: CANONICAL,
    allowedOrigins: [ALLOWED_ORIGIN],
    ...TEST_PRESSCART_API_SETTINGS,
    directoryProfiles: [DIRECTORY_PROFILES.openai, DIRECTORY_PROFILES['claude-directory']],
    ...overrides,
  });
  const server = await listenOnLoopback(httpApp);
  cleanups.push(async () => {
    await httpApp.close();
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
    if (call.url.pathname === '/teams') {
      return apiJson({
        records: [{ id: TEAM_ID, name: 'Acme Media', slug: 'acme-media', billing_email: 'billing@example.com' }],
        total_records: 1,
        total_pages: 1,
        current_page: 1,
        next_page: null,
        previous_page: null,
      });
    }
    return apiJson({ error: 'unexpected' }, 404);
  });
  cleanups.push(api.restore);
  return api;
}

// Raw node:http request preserves dot segments (/mcp/./openai, /mcp/x/../openai) and double slashes
// without Undici/URL client-side path normalization.
function sendRawPath(
  base: string,
  rawPath: string,
  method = 'GET',
  headers: Record<string, string> = {},
) {
  const parsed = new URL(base);
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>(
    (resolve, reject) => {
      const req = nodeHttpRequest(
        {
          hostname: parsed.hostname,
          port: Number(parsed.port),
          path: rawPath,
          method,
          headers,
        },
        res => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', chunk => {
            body += chunk;
          });
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body,
            }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    },
  );
}

const STAGE_A = [...STAGE_A_TOOLS];

test('each route lists only its own tool surface across both 2025-11-25 and 2026-07-28 eras', async () => {
  stubApi();
  const { base } = await start();

  assert.equal(STAGE_A.length, 10);
  assert.equal((await listToolNames(base, '/mcp', tokenHeader)).length, LEGACY_TOOL_COUNT);
  assert.deepEqual(await listToolNames(base, '/mcp/openai', tokenHeader), STAGE_A);
  assert.deepEqual(await listToolNames(base, '/mcp/claude-directory', tokenHeader), STAGE_A);

  // 2026-07-28 modern tools/list on directory routes returns the exact 10 tools with public cacheHints
  const modernOpenAi = await sendModernMcp(base, '/mcp/openai', 'tools/list', {}, tokenHeader);
  assert.equal(modernOpenAi.status, 200);
  const modernNames = readResult(modernOpenAi.body, 'tools').map(t => (t as { name: string }).name);
  assert.deepEqual(modernNames, STAGE_A);
  const modernResult = (modernOpenAi.body as { result: { ttlMs?: number; cacheScope?: string } }).result;
  assert.equal(modernResult.ttlMs, 300_000);
  assert.equal(modernResult.cacheScope, 'public');

  // Directory profiles NEVER attach Skills over MCP.
  const directorySkills = await sendModernMcp(base, '/mcp/openai', 'skills/list', {}, tokenHeader);
  const skillsError = (directorySkills.body as { error?: { code: number } }).error;
  assert.ok(skillsError !== undefined, 'expected directory route to reject skills/list');
});

test('a disabled profile path is not mounted', async () => {
  stubApi();
  const { base } = await start({ directoryProfiles: [DIRECTORY_PROFILES.openai] });

  const initialize = await sendMcp(base, '/mcp/claude-directory', {
    body: initializeRequest(),
    headers: tokenHeader,
  });
  assert.equal(initialize.status, 404);
  assert.deepEqual(initialize.body, { error: 'Not found' });
  assert.equal((await sendMcp(base, '/mcp/claude-directory', { method: 'GET' })).status, 404);
  assert.equal((await sendMcp(base, '/mcp/claude-directory', { method: 'DELETE' })).status, 404);

  const none = await start({ directoryProfiles: [] });
  assert.equal(
    (await sendMcp(none.base, '/mcp/openai', { body: initializeRequest(), headers: tokenHeader })).status,
    404,
  );
});

test('no header, query parameter, user agent, or body field changes the route profile', async () => {
  stubApi();
  const { base } = await start();
  const spoofHeaders = {
    ...tokenHeader,
    'x-presscart-profile': 'legacy',
    'x-mcp-profile': 'legacy',
    'user-agent': 'presscart-legacy-client profile=legacy',
  };

  assert.deepEqual(
    await listToolNames(base, '/mcp/openai?profile=legacy', spoofHeaders),
    STAGE_A,
  );
  assert.equal(
    (await listToolNames(base, '/mcp?profile=openai', { ...tokenHeader, 'x-presscart-profile': 'openai' })).length,
    LEGACY_TOOL_COUNT,
  );
});

test('directory tools run through HTTP and excluded tools never reach the API', async () => {
  const api = stubApi();
  const { base } = await start();

  const listTeams = await sendMcp(base, '/mcp/openai', {
    body: { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_teams', arguments: {} } },
    headers: legacyProtocolHeaders(tokenHeader),
  });
  assert.equal(listTeams.status, 200);
  assert.deepEqual((listTeams.body as { result: { structuredContent: unknown } }).result.structuredContent, {
    records: [
      { id: TEAM_ID, name: 'Acme Media', slug: 'acme-media', type: null, is_publisher: null, role: null, profiles: null },
    ],
    total_records: 1,
    total_pages: 1,
    current_page: 1,
    next_page: null,
    previous_page: null,
  });

  const callsBefore = api.calls.length;
  const createOrder = await sendMcp(base, '/mcp/openai', {
    body: { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'create_order', arguments: {} } },
    headers: legacyProtocolHeaders(tokenHeader),
  });
  assert.equal(createOrder.status, 200);
  const body = createOrder.body as {
    result?: { isError?: boolean; content?: Array<{ text: string }> };
    error?: { code: number; message: string };
  };
  const rejectionText = body.result?.isError
    ? (body.result.content?.[0]?.text ?? '')
    : (body.error?.message ?? '');
  assert.match(rejectionText, /Tool create_order not found/);
  assert.equal(api.calls.length, callsBefore);
});

test('directory paths get CORS preflight, origin validation, and the 405 fallback', async () => {
  stubApi();
  const { base } = await start();

  const preflight = await fetch(`${base}/mcp/openai`, {
    method: 'OPTIONS',
    headers: { origin: ALLOWED_ORIGIN, 'access-control-request-method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, DELETE, OPTIONS');
  assert.equal(
    preflight.headers.get('access-control-expose-headers'),
    'mcp-protocol-version, mcp-session-id, www-authenticate',
  );

  const blocked = await sendMcp(base, '/mcp/claude-directory', {
    body: initializeRequest(),
    headers: { ...tokenHeader, origin: 'https://attacker.example' },
  });
  assert.equal(blocked.status, 403);

  const put = await sendMcp(base, '/mcp/openai', { method: 'PUT', body: {} });
  assert.equal(put.status, 405);
  assert.deepEqual(put.body, {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed' },
    id: null,
  });
});

type TokenClaims = { aud: string; grant: string };

function oauthConfig(args: {
  tokens: Record<string, TokenClaims>;
  verifierCalls?: Array<{ resource: string; audiences: string[] }>;
  audiences?: OAuthConfig['audiences'];
}): OAuthConfig {
  return {
    issuer: new URL('https://project.supabase.co/auth/v1'),
    resource: CANONICAL,
    audiences: args.audiences ?? [CANONICAL],
    translatorEnabled: true,
    upstreamTimeoutMs: 1_000,
    // Fake verifier that enforces audiences the way the JWT verifier does.
    createVerifier: ({ resource, audiences }) => {
      args.verifierCalls?.push({ resource: resource.href, audiences: audiences.map(value => value.href) });
      return {
        async verifyAccessToken(token): Promise<AuthInfo> {
          const claims = args.tokens[token];
          if (claims === undefined || !audiences.some(audience => audience.href === claims.aud)) {
            throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired token');
          }
          return {
            token,
            clientId: 'client-1',
            scopes: ['profile'],
            expiresAt: Math.floor(Date.now() / 1000) + 3_600,
            resource,
            extra: { source: 'mcp', sub: 'user-1', oauth_grant_id: claims.grant },
          };
        },
      };
    },
  };
}

const TOKENS: Record<string, TokenClaims> = {
  'canonical-aud': { aud: CANONICAL.href, grant: 'grant-1' },
  'canonical-aud-other-grant': { aud: CANONICAL.href, grant: 'grant-2' },
  'origin-aud': { aud: ALLOWED_ORIGIN + '/', grant: 'grant-1' },
  'openai-aud': { aud: OPENAI, grant: 'grant-1' },
  'openai-aud-other-grant': { aud: OPENAI, grant: 'grant-2' },
};

test('each directory route challenges unauthenticated POST/GET/DELETE with its own protected-resource metadata', async () => {
  const { base } = await start({
    directoryProfiles: [DIRECTORY_PROFILES.openai],
    oauth: oauthConfig({ tokens: TOKENS }),
  });

  for (const method of ['POST', 'GET', 'DELETE'] as const) {
    const directory = await sendMcp(base, '/mcp/openai', {
      method,
      body: method === 'POST' ? initializeRequest() : undefined,
    });
    assert.equal(directory.status, 401, `directory ${method}`);
    assert.match(
      directory.headers.get('www-authenticate') ?? '',
      /resource_metadata="https:\/\/mcp\.presscart\.test\/\.well-known\/oauth-protected-resource\/mcp\/openai"/,
      `directory ${method}`,
    );
  }

  // Authenticated GET/DELETE on a directory route returns stateless 405.
  for (const method of ['GET', 'DELETE'] as const) {
    const response = await sendMcp(base, '/mcp/openai', {
      method,
      headers: { authorization: 'Bearer openai-aud' },
    });
    assert.equal(response.status, 405, `authenticated directory ${method}`);
  }

  const legacy = await sendMcp(base, '/mcp', { body: initializeRequest() });
  assert.match(
    legacy.headers.get('www-authenticate') ?? '',
    /resource_metadata="https:\/\/mcp\.presscart\.test\/\.well-known\/oauth-protected-resource\/mcp"/,
  );

  const metadata = await fetch(`${base}/.well-known/oauth-protected-resource/mcp/openai`);
  assert.equal(metadata.status, 200);
  assert.equal(((await metadata.json()) as { resource: string }).resource, OPENAI);
  assert.equal((await fetch(`${base}/.well-known/oauth-protected-resource/mcp/claude-directory`)).status, 404);
  assert.equal((await fetch(`${base}/.well-known/oauth-authorization-server/mcp/openai`)).status, 200);
  assert.equal((await fetch(`${base}/.well-known/oauth-authorization-server/mcp/claude-directory`)).status, 404);
});

test('a directory route accepts only its own audience while /mcp keeps the canonical one', async () => {
  const verifierCalls: Array<{ resource: string; audiences: string[] }> = [];
  const { base } = await start({
    directoryProfiles: [DIRECTORY_PROFILES.openai],
    oauth: oauthConfig({ tokens: TOKENS, verifierCalls }),
  });

  assert.deepEqual(verifierCalls, [
    { resource: CANONICAL.href, audiences: [CANONICAL.href] },
    { resource: OPENAI, audiences: [OPENAI] },
  ]);

  const initializeWith = (path: string, token: string) =>
    sendMcp(base, path, { body: initializeRequest(), headers: { authorization: `Bearer ${token}` } });

  const canonicalTokenOnDirectory = await initializeWith('/mcp/openai', 'canonical-aud');
  assert.equal(canonicalTokenOnDirectory.status, 401);
  assert.match(
    canonicalTokenOnDirectory.headers.get('www-authenticate') ?? '',
    /resource_metadata="https:\/\/mcp\.presscart\.test\/\.well-known\/oauth-protected-resource\/mcp\/openai"/,
  );
  assert.equal((await initializeWith('/mcp/openai', 'openai-aud')).status, 200);

  assert.equal((await initializeWith('/mcp', 'canonical-aud')).status, 200);
  const directoryTokenOnLegacy = await initializeWith('/mcp', 'openai-aud');
  assert.equal(directoryTokenOnLegacy.status, 401);
  assert.match(
    directoryTokenOnLegacy.headers.get('www-authenticate') ?? '',
    /resource_metadata="https:\/\/mcp\.presscart\.test\/\.well-known\/oauth-protected-resource\/mcp"/,
  );
});

test('an OAuth directory route rejects API-token headers', async () => {
  const { base } = await start({
    directoryProfiles: [DIRECTORY_PROFILES.openai],
    oauth: oauthConfig({ tokens: TOKENS }),
  });

  const withApiToken = await sendMcp(base, '/mcp/openai', {
    body: initializeRequest(),
    headers: { authorization: 'Bearer openai-aud', ...tokenHeader },
  });
  assert.equal(withApiToken.status, 400);
  assert.deepEqual(withApiToken.body, {
    jsonrpc: '2.0',
    error: {
      code: -32000,
      message: 'X-Presscart-API-Token is not accepted on /mcp/openai when MCP OAuth is enabled.',
    },
    id: null,
  });

  assert.deepEqual(
    await listToolNames(base, '/mcp/openai', { authorization: 'Bearer openai-aud' }),
    STAGE_A,
  );
});

test('canonical /mcp verifies a repeated API token once within the cache TTL', async () => {
  const api = stubApi();
  const { base } = await start({ directoryProfiles: [] });
  const headers = { 'x-presscart-api-token': 'cache-token-placeholder' };

  await listToolNames(base, '/mcp', headers);
  await listToolNames(base, '/mcp', headers);
  await sendMcp(base, '/mcp', { body: initializeRequest(), headers });

  assert.equal(api.calls.filter(call => call.url.pathname === '/auth/token').length, 1);
});

test('a directory route rejects a legacy-origin audience that /mcp still accepts', async () => {
  // Production: oauth.audiences = [resource, origin] when the legacy audience is configured.
  const legacyAudiences: OAuthConfig['audiences'] = [CANONICAL, new URL(ALLOWED_ORIGIN + '/')];
  const verifierCalls: Array<{ resource: string; audiences: string[] }> = [];
  const { base } = await start({
    directoryProfiles: [DIRECTORY_PROFILES.openai],
    oauth: oauthConfig({ tokens: TOKENS, verifierCalls, audiences: legacyAudiences }),
  });

  assert.deepEqual(verifierCalls, [
    { resource: CANONICAL.href, audiences: [CANONICAL.href, ALLOWED_ORIGIN + '/'] },
    { resource: OPENAI, audiences: [OPENAI] },
  ]);

  const legacy = await sendMcp(base, '/mcp', {
    body: initializeRequest(),
    headers: { authorization: 'Bearer origin-aud' },
  });
  assert.equal(legacy.status, 200, 'positive control');

  const rejected = await sendMcp(base, '/mcp/openai', {
    body: initializeRequest(),
    headers: { authorization: 'Bearer origin-aud' },
  });
  assert.equal(rejected.status, 401);
});

test('createHttpApp fails fast when the OAuth resource origin differs from the MCP server origin', () => {
  assert.throws(
    () =>
      createHttpApp({
        host: '127.0.0.1',
        mcpServerUrl: CANONICAL,
        allowedOrigins: [ALLOWED_ORIGIN],
        ...TEST_PRESSCART_API_SETTINGS,
        directoryProfiles: [DIRECTORY_PROFILES.openai],
        oauth: {
          ...oauthConfig({ tokens: TOKENS }),
          resource: new URL('https://other.presscart.test/mcp'),
        },
      }),
    /OAuth resource origin https:\/\/other\.presscart\.test must equal the MCP server origin https:\/\/mcp\.presscart\.test/,
  );
});

test('directory MCP paths match literally: case, trailing-slash, percent-encoded, double-slash, and dot-segment aliases 404', async () => {
  stubApi();
  const { base } = await start({ directoryProfiles: [DIRECTORY_PROFILES.openai] });
  assert.equal((await sendMcp(base, '/mcp/openai', { body: initializeRequest(), headers: tokenHeader })).status, 200);

  for (const path of [
    '/mcp/OpenAI',
    '/mcp/openai/',
    '/mcp/OPENAI',
    '/mcp/open%61i',
    '/mcp%2fopenai',
    '//mcp/openai',
    '/mcp//openai',
    '/mcp/./openai',
    '/mcp/x/../openai',
  ]) {
    const get = await sendRawPath(base, path, 'GET');
    assert.equal(get.status, 404, `GET ${path}`);
    assert.deepEqual(JSON.parse(get.body), { error: 'Not found' }, `GET ${path}`);
    assert.equal(get.headers['access-control-allow-origin'], undefined, `GET ${path}`);

    const post = await sendRawPath(base, path, 'POST', {
      'content-type': 'application/json',
      origin: ALLOWED_ORIGIN,
    });
    assert.equal(post.status, 404, `POST ${path}`);
    assert.equal(post.headers['access-control-allow-origin'], undefined, `POST ${path}`);

    const options = await sendRawPath(base, path, 'OPTIONS', {
      origin: ALLOWED_ORIGIN,
      'access-control-request-method': 'POST',
    });
    assert.equal(options.status, 404, `OPTIONS ${path}`);
    assert.equal(options.headers['access-control-allow-origin'], undefined, `OPTIONS ${path}`);
  }
});

test('directory metadata and path-inserted AS/OIDC aliases match literally and emit zero CORS on invalid aliases', async () => {
  const { base } = await start({
    directoryProfiles: [DIRECTORY_PROFILES.openai],
    oauth: oauthConfig({ tokens: TOKENS }),
  });

  for (const path of [
    '/.well-known/oauth-protected-resource/mcp/openai',
    '/.well-known/oauth-authorization-server/mcp/openai',
    '/.well-known/openid-configuration/mcp/openai',
  ]) {
    assert.equal((await fetch(`${base}${path}`)).status, 200, path);
    for (const variant of [
      path.replace('openai', 'OpenAI'),
      path.replace('openai', 'OPENAI'),
      path.replace('openai', 'open%61i'),
      `${path}/`,
      path.replace('/mcp/', '/mcp/./'),
      path.replace('/mcp/', '/mcp//'),
    ]) {
      const response = await sendRawPath(base, variant, 'GET');
      assert.equal(response.status, 404, variant);
      assert.equal(response.headers['access-control-allow-origin'], undefined, variant);
      assert.deepEqual(JSON.parse(response.body), { error: 'Not found' }, variant);
    }
  }
});

test('legacy and canonical routes keep their existing case-insensitive, single-slash-tolerant matching', async () => {
  stubApi();
  const { base } = await start({
    directoryProfiles: [DIRECTORY_PROFILES.openai],
    oauth: oauthConfig({ tokens: TOKENS }),
  });

  for (const path of ['/mcp/', '/MCP']) {
    const response = await sendMcp(base, path, { body: initializeRequest() });
    assert.equal(response.status, 401, `POST ${path}`);
  }
  for (const path of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/',
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-protected-resource/mcp/',
    '/.well-known/oauth-protected-resource/MCP',
    '/.well-known/oauth-authorization-server/mcp/',
    '/.well-known/oauth-authorization-server/MCP',
  ]) {
    assert.equal((await fetch(`${base}${path}`)).status, 200, path);
  }
});

test('canonical and directory verifiers receive one shared JWKS fetcher', async () => {
  const receivedJwks: unknown[] = [];
  const baseOAuth = oauthConfig({ tokens: TOKENS });
  await start({
    directoryProfiles: [DIRECTORY_PROFILES.openai, DIRECTORY_PROFILES['claude-directory']],
    oauth: {
      ...baseOAuth,
      createVerifier: args => {
        receivedJwks.push(args.jwks);
        return baseOAuth.createVerifier(args);
      },
    },
  });

  assert.equal(receivedJwks.length, 3);
  assert.notEqual(receivedJwks[0], undefined);
  assert.equal(new Set(receivedJwks).size, 1);
});

test('malformed JSON on a directory route returns HTTP 400 JSON-RPC -32700', async () => {
  stubApi();
  const { base } = await start({ directoryProfiles: [DIRECTORY_PROFILES.openai] });

  const response = await fetch(`${base}/mcp/openai`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: '{invalid-json',
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    jsonrpc: '2.0',
    error: { code: -32700, message: 'Invalid JSON request body' },
    id: null,
  });
});
