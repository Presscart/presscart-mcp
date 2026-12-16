import assert from 'node:assert/strict';
import { request } from 'node:http';
import { afterEach, test } from 'node:test';

import {
  LATEST_PROTOCOL_VERSION,
  OAuthError,
  OAuthErrorCode,
  PROTOCOL_VERSION_META_KEY,
  type AuthInfo,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import { decodeSessionId } from '@posthog/mcp';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';

const { createPostHogMcpClient } = await import('./analytics.js');
const { createAnalyticsFlushBarrier, createHttpApp } = await import('./http-app.js');
const { LEGACY_TOOL_COUNT, LEGACY_TOOL_NAMES } = await import('./legacy-tools.fixtures.js');
const { startPostHogCaptureServer } = await import('./posthog.fixtures.js');
const { MODERN_PROTOCOL_VERSION, SERVER_CARD_WELL_KNOWN_PATH } = await import('./server-card.js');
const { pruneAndEvictCache, setBoundedTtlEntry } = await import('./utils/bounded-cache.js');
const { isRecord } = await import('./utils/is-record.js');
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

const API_TOKEN = 'api-token-placeholder';
const TEAM_ID = '0b6b1a52-7c0e-4a39-9d55-1f6a3c0f0a01';
const MCP_SERVER_URL = new URL('https://mcp.presscart.test/mcp');
const ALLOWED_ORIGIN = 'https://mcp.presscart.test';
const CLIENT_ONLY_TOOL_COUNT = LEGACY_TOOL_COUNT - 23;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function baseConfig(overrides: Partial<HttpAppConfig> = {}): HttpAppConfig {
  return {
    host: '127.0.0.1',
    mcpServerUrl: MCP_SERVER_URL,
    allowedOrigins: [ALLOWED_ORIGIN],
    ...TEST_PRESSCART_API_SETTINGS,
    ...overrides,
  };
}

async function start(config: HttpAppConfig) {
  const httpApp = createHttpApp(config);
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
    if (call.url.pathname === '/teams') return apiJson({ records: [], total_records: 0 });
    return apiJson({ error: 'unexpected' }, 404);
  });
  cleanups.push(api.restore);
  return api;
}

function oauthAuthInfo(
  token: string,
  extraOverrides: Record<string, unknown> = {},
): AuthInfo {
  return {
    token,
    clientId: 'client-1',
    scopes: ['profile'],
    expiresAt: Math.floor(Date.now() / 1000) + 3_600,
    resource: MCP_SERVER_URL,
    extra: {
      source: 'mcp',
      sub: 'user-1',
      oauth_grant_id: 'grant-1',
      ...extraOverrides,
    },
  };
}

function oauthConfig(
  tokens: Record<string, Record<string, unknown>> = { 'access-good': {} },
): NonNullable<HttpAppConfig['oauth']> {
  const verifier: OAuthTokenVerifier = {
    async verifyAccessToken(token) {
      const extra = tokens[token];
      if (extra === undefined) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired token');
      }
      return oauthAuthInfo(token, extra);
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

test(`stateless /mcp serves 2025-11-25 initialize, lists ${LEGACY_TOOL_COUNT} tools, calls a tool with per-request API token, and answers GET/DELETE with 405`, async () => {
  const api = stubApi();
  const { base } = await start(baseConfig());
  const tokenHeader = { 'x-presscart-api-token': API_TOKEN };

  const init = await sendMcp(base, '/mcp', { body: initializeRequest(), headers: tokenHeader });
  assert.equal(init.status, 200);
  // Without analytics enabled, stateless mode emits no synthetic Mcp-Session-Id.
  assert.equal(init.headers.get('mcp-session-id'), null);

  assert.equal((await listToolNames(base, '/mcp', tokenHeader)).length, LEGACY_TOOL_COUNT);

  const call = await sendMcp(base, '/mcp', {
    body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_teams', arguments: {} } },
    headers: legacyProtocolHeaders(tokenHeader),
  });
  assert.equal(call.status, 200);
  const teamsCall = api.calls.find(entry => entry.url.pathname === '/teams');
  assert.ok(teamsCall);
  assert.equal(teamsCall.headers.get('authorization'), `Bearer ${API_TOKEN}`);

  // Calling a tool without X-Presscart-API-Token returns an actionable error.
  const missingTokenCall = await sendMcp(base, '/mcp', {
    body: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_teams', arguments: {} } },
    headers: legacyProtocolHeaders(),
  });
  assert.equal(missingTokenCall.status, 200);
  const result = (missingTokenCall.body as { result: { isError: boolean; content: Array<{ text: string }> } }).result;
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? '', /X-Presscart-API-Token/);

  // Stateless transport answers standalone GET and DELETE with 405 Method Not Allowed.
  const get = await sendMcp(base, '/mcp', { method: 'GET', headers: tokenHeader });
  assert.equal(get.status, 405);
  const del = await sendMcp(base, '/mcp', { method: 'DELETE', headers: tokenHeader });
  assert.equal(del.status, 405);
});

test('MCP 2026-07-28 serves server/discover, role-filtered tools/list (63 vs 86), Skills over MCP, and cacheHints', async () => {
  const api = stubApi();
  const { base } = await start(
    baseConfig({
      oauth: oauthConfig({
        'buyer-only': { has_publisher_team: false },
        'publisher-user': { has_publisher_team: true },
        'legacy-claimless': {},
      }),
    }),
  );

  // server/discover with public cacheHints and 2026-07-28 support
  const discover = await sendModernMcp(base, '/mcp', 'server/discover', {}, {
    authorization: 'Bearer buyer-only',
  });
  assert.equal(discover.status, 200);
  assert.equal(discover.headers.get('mcp-session-id'), null);
  const discoverResult = (discover.body as { result: Record<string, unknown> }).result;
  assert.ok(Array.isArray(discoverResult.supportedVersions));
  assert.ok((discoverResult.supportedVersions as string[]).includes(MODERN_PROTOCOL_VERSION));
  assert.equal(discoverResult.ttlMs, 300_000);
  assert.equal(discoverResult.cacheScope, 'public');

  // Buyer-only user sees 63 tools with private cacheHints
  const buyerToolsResp = await sendModernMcp(base, '/mcp', 'tools/list', {}, {
    authorization: 'Bearer buyer-only',
  });
  assert.equal(buyerToolsResp.status, 200);
  const buyerTools = readResult(buyerToolsResp.body, 'tools') as Array<{ name: string }>;
  assert.equal(buyerTools.length, CLIENT_ONLY_TOOL_COUNT);
  assert.equal(buyerTools.some(t => t.name === 'list_outlets'), false);
  assert.equal(buyerTools.some(t => t.name === 'list_tags'), true);
  const buyerToolsResult = (buyerToolsResp.body as { result: { ttlMs?: number; cacheScope?: string } }).result;
  assert.equal(buyerToolsResult.ttlMs, 60_000);
  assert.equal(buyerToolsResult.cacheScope, 'private');

  // Publisher user and claimless token see all 86 tools
  for (const token of ['publisher-user', 'legacy-claimless']) {
    const allToolsResp = await sendModernMcp(base, '/mcp', 'tools/list', {}, {
      authorization: `Bearer ${token}`,
    });
    assert.equal(allToolsResp.status, 200, token);
    const allTools = readResult(allToolsResp.body, 'tools') as Array<{ name: string }>;
    assert.equal(allTools.length, LEGACY_TOOL_COUNT, token);
    assert.equal(allTools.some(t => t.name === 'list_outlets'), true, token);
  }

  // Skills over MCP: buyer-only gets 4 client skills, publisher gets all 6 skills
  const buyerSkillsResp = await sendModernMcp(base, '/mcp', 'skills/list', {}, {
    authorization: 'Bearer buyer-only',
  });
  assert.equal(buyerSkillsResp.status, 200);
  const buyerSkills = readResult(buyerSkillsResp.body, 'skills') as Array<{ uri: string }>;
  assert.equal(buyerSkills.length, 4);
  assert.equal(
    buyerSkills.some(s => s.uri === 'skill://presscart/manage-publisher-catalog/SKILL.md'),
    false,
  );

  const publisherSkillsResp = await sendModernMcp(base, '/mcp', 'skills/list', {}, {
    authorization: 'Bearer publisher-user',
  });
  assert.equal(publisherSkillsResp.status, 200);
  const publisherSkills = readResult(publisherSkillsResp.body, 'skills') as Array<{ uri: string }>;
  assert.equal(publisherSkills.length, 6);
  assert.equal(
    publisherSkills.some(s => s.uri === 'skill://presscart/manage-publisher-catalog/SKILL.md'),
    true,
  );

  // Modern 2026-07-28 tools/call reaches backend with internal OAuth grant auth
  const call = await sendModernMcp(
    base,
    '/mcp',
    'tools/call',
    { name: 'list_teams', arguments: {} },
    { authorization: 'Bearer buyer-only' },
  );
  assert.equal(call.status, 200);
  const teamsCall = api.calls.find(entry => entry.url.pathname === '/teams');
  assert.ok(teamsCall);
  assert.equal(teamsCall.headers.get('x-presscart-oauth-grant-id'), 'grant-1');
});

function readResultObject(body: unknown, expectedId: number | string): Record<string, unknown> {
  assert.ok(isRecord(body), `expected a JSON-RPC response object, got ${JSON.stringify(body)}`);
  assert.equal(body.jsonrpc, '2.0', `expected jsonrpc "2.0", got ${JSON.stringify(body)}`);
  assert.equal(
    body.id,
    expectedId,
    `expected JSON-RPC id ${JSON.stringify(expectedId)}, got ${JSON.stringify(body)}`,
  );
  assert.ok(
    'result' in body && isRecord(body.result),
    `expected result object, got ${JSON.stringify(body)}`,
  );
  return body.result;
}

test('stateless /mcp serves legacy 2025-03-26, 2025-06-18, and 2025-11-25 handshakes, notifications/initialized, tools/list, and dual-format tools/call', async () => {
  const api = stubApi();
  const { base } = await start(baseConfig());
  const tokenHeader = { 'x-presscart-api-token': API_TOKEN };

  const matrix: ReadonlyArray<{
    label: string;
    protocolVersion: string;
    headerVersion: string | null;
  }> = [
    {
      label: '2025-03-26 without mcp-protocol-version header',
      protocolVersion: '2025-03-26',
      headerVersion: null,
    },
    {
      label: '2025-03-26 with explicit mcp-protocol-version header',
      protocolVersion: '2025-03-26',
      headerVersion: '2025-03-26',
    },
    {
      label: '2025-06-18 with mcp-protocol-version header',
      protocolVersion: '2025-06-18',
      headerVersion: '2025-06-18',
    },
    {
      label: '2025-11-25 with mcp-protocol-version header',
      protocolVersion: '2025-11-25',
      headerVersion: '2025-11-25',
    },
  ];

  for (const { label, protocolVersion, headerVersion } of matrix) {
    const followUpHeaders = legacyProtocolHeaders(tokenHeader, headerVersion);

    // 1. initialize echoes back the exact requested legacy protocol revision.
    const init = await sendMcp(base, '/mcp', {
      body: initializeRequest(1, protocolVersion),
      headers: tokenHeader,
    });
    assert.equal(init.status, 200, `${label}: initialize status`);
    assert.equal(
      readResultObject(init.body, 1).protocolVersion,
      protocolVersion,
      `${label}: initialize echoed protocolVersion`,
    );

    // 2. notifications/initialized returns 202 with an empty body (without header for 2025-03-26, with header for >=2025-06-18).
    const initialized = await sendMcp(base, '/mcp', {
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
      headers: followUpHeaders,
    });
    assert.equal(initialized.status, 202, `${label}: notifications/initialized status`);
    assert.equal(initialized.body, null, `${label}: notifications/initialized empty body`);

    // 3. tools/list returns 200 with all legacy tools in registration order.
    const toolsResp = await sendMcp(base, '/mcp', {
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      headers: followUpHeaders,
    });
    assert.equal(toolsResp.status, 200, `${label}: tools/list status`);
    const toolsResult = readResultObject(toolsResp.body, 2);
    assert.ok(Array.isArray(toolsResult.tools), `${label}: expected tools array`);
    const toolNames = toolsResult.tools.map(tool => {
      assert.ok(isRecord(tool) && typeof tool.name === 'string', `${label}: expected tool with string name`);
      return tool.name;
    });
    assert.deepEqual(toolNames, [...LEGACY_TOOL_NAMES], `${label}: tools/list names`);

    // 4. tools/call forwards auth to /teams and returns both a text content block and structuredContent.
    const teamsCallsBefore = api.calls.filter(entry => entry.url.pathname === '/teams').length;
    const call = await sendMcp(base, '/mcp', {
      body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_teams', arguments: {} } },
      headers: followUpHeaders,
    });
    assert.equal(call.status, 200, `${label}: tools/call status`);

    const teamsCalls = api.calls.filter(entry => entry.url.pathname === '/teams');
    assert.equal(teamsCalls.length, teamsCallsBefore + 1, `${label}: /teams call count`);
    const latestTeamsCall = teamsCalls[teamsCalls.length - 1];
    assert.ok(latestTeamsCall, `${label}: expected /teams backend call`);
    assert.equal(
      latestTeamsCall.headers.get('authorization'),
      `Bearer ${API_TOKEN}`,
      `${label}: /teams authorization header`,
    );

    const callResult = readResultObject(call.body, 3);
    assert.notEqual(callResult.isError, true, `${label}: tools/call should not error`);
    assert.ok(Array.isArray(callResult.content), `${label}: expected content array`);
    const textBlock = callResult.content.find(
      (block): block is { type: 'text'; text: string } =>
        isRecord(block) && block.type === 'text' && typeof block.text === 'string',
    );
    assert.ok(textBlock, `${label}: expected a type="text" content block for 2025-03-26 compatibility`);
    assert.deepEqual(
      JSON.parse(textBlock.text),
      { records: [], total_records: 0 },
      `${label}: text content payload`,
    );
    assert.deepEqual(
      callResult.structuredContent,
      { records: [], total_records: 0 },
      `${label}: structuredContent payload`,
    );
  }
});

test('OAuth role-filtered tools/list works across older legacy revisions (2025-03-26 without header and 2025-06-18 with header)', async () => {
  stubApi();
  const { base } = await start(
    baseConfig({
      oauth: oauthConfig({
        'buyer-only': { has_publisher_team: false },
        'publisher-user': { has_publisher_team: true },
      }),
    }),
  );

  const revisions: ReadonlyArray<{
    label: string;
    protocolVersion: string;
    headerVersion: string | null;
  }> = [
    {
      label: '2025-03-26 without mcp-protocol-version header',
      protocolVersion: '2025-03-26',
      headerVersion: null,
    },
    {
      label: '2025-06-18 with mcp-protocol-version header',
      protocolVersion: '2025-06-18',
      headerVersion: '2025-06-18',
    },
  ];

  for (const { label, protocolVersion, headerVersion } of revisions) {
    const init = await sendMcp(base, '/mcp', {
      body: initializeRequest(1, protocolVersion),
      headers: { authorization: 'Bearer buyer-only' },
    });
    assert.equal(init.status, 200, `${label}: initialize status`);
    assert.equal(readResultObject(init.body, 1).protocolVersion, protocolVersion, `${label}: initialize version`);

    const buyerTools = await listToolNames(
      base,
      '/mcp',
      { authorization: 'Bearer buyer-only' },
      headerVersion,
    );
    assert.equal(buyerTools.length, CLIENT_ONLY_TOOL_COUNT, `${label}: buyer-only tool count`);
    assert.equal(buyerTools.includes('list_outlets'), false, `${label}: buyer-only hides list_outlets`);

    const publisherTools = await listToolNames(
      base,
      '/mcp',
      { authorization: 'Bearer publisher-user' },
      headerVersion,
    );
    assert.deepEqual(publisherTools, [...LEGACY_TOOL_NAMES], `${label}: publisher-user tool names`);
    assert.equal(
      publisherTools.includes('list_outlets'),
      true,
      `${label}: publisher-user includes list_outlets`,
    );
  }
});

test('MCP protocol version negotiation falls back on unsupported initialize version and rejects unsupported mcp-protocol-version header with 400', async () => {
  stubApi();
  const { base } = await start(baseConfig());
  const tokenHeader = { 'x-presscart-api-token': API_TOKEN };

  // Unknown/unsupported older initialize protocolVersion gracefully falls back to LATEST_PROTOCOL_VERSION.
  assert.equal(LATEST_PROTOCOL_VERSION, '2025-11-25');
  const fallbackInit = await sendMcp(base, '/mcp', {
    body: initializeRequest(1, '2024-01-01'),
    headers: tokenHeader,
  });
  assert.equal(fallbackInit.status, 200);
  assert.equal(readResultObject(fallbackInit.body, 1).protocolVersion, LATEST_PROTOCOL_VERSION);

  // Unknown legacy mcp-protocol-version header is rejected with HTTP 400 and Unsupported protocol version error.
  const unsupportedLegacy = await sendMcp(base, '/mcp', {
    body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    headers: legacyProtocolHeaders(tokenHeader, '2024-01-01'),
  });
  assert.equal(unsupportedLegacy.status, 400);
  assert.ok(
    isRecord(unsupportedLegacy.body) && isRecord(unsupportedLegacy.body.error),
    `2024-01-01: expected JSON-RPC error object, got ${JSON.stringify(unsupportedLegacy.body)}`,
  );
  assert.equal(unsupportedLegacy.body.jsonrpc, '2.0');
  assert.ok(
    typeof unsupportedLegacy.body.error.message === 'string',
    `2024-01-01: expected string error.message, got ${JSON.stringify(unsupportedLegacy.body.error)}`,
  );
  assert.match(unsupportedLegacy.body.error.message, /Unsupported protocol version/);

  // Unsupported modern protocol version with a valid modern envelope is rejected with HTTP 400 and code -32022.
  const unsupportedModern = await sendModernMcp(
    base,
    '/mcp',
    'tools/list',
    { _meta: { [PROTOCOL_VERSION_META_KEY]: '2099-01-01' } },
    { ...tokenHeader, 'mcp-protocol-version': '2099-01-01' },
    2,
  );
  assert.equal(unsupportedModern.status, 400);
  assert.ok(
    isRecord(unsupportedModern.body) && isRecord(unsupportedModern.body.error),
    `2099-01-01: expected JSON-RPC error object, got ${JSON.stringify(unsupportedModern.body)}`,
  );
  assert.equal(unsupportedModern.body.jsonrpc, '2.0');
  assert.equal(unsupportedModern.body.id, 2);
  assert.equal(unsupportedModern.body.error.code, -32022);
  assert.ok(
    typeof unsupportedModern.body.error.message === 'string',
    `2099-01-01: expected string error.message, got ${JSON.stringify(unsupportedModern.body.error)}`,
  );
  assert.match(unsupportedModern.body.error.message, /Unsupported protocol version/);
  assert.ok(
    isRecord(unsupportedModern.body.error.data),
    `2099-01-01: expected error.data object, got ${JSON.stringify(unsupportedModern.body.error.data)}`,
  );
  assert.equal(unsupportedModern.body.error.data.requested, '2099-01-01');
  assert.ok(
    Array.isArray(unsupportedModern.body.error.data.supported) &&
      unsupportedModern.body.error.data.supported.includes(MODERN_PROTOCOL_VERSION),
    `2099-01-01: expected error.data.supported to include ${MODERN_PROTOCOL_VERSION}, got ${JSON.stringify(unsupportedModern.body.error.data.supported)}`,
  );
});

test('canonical /mcp keeps its request validation errors and health/404 responses', async () => {
  stubApi();
  const { base } = await start(baseConfig());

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

  const put = await sendMcp(base, '/mcp', { method: 'PUT', body: {} });
  assert.equal(put.status, 405);
  assert.equal(put.headers.get('allow'), 'POST, OPTIONS');
  assert.deepEqual(put.body, {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed' },
    id: null,
  });

  const patch = await sendMcp(base, '/mcp', { method: 'PATCH', body: {} });
  assert.equal(patch.status, 405);
  assert.equal(patch.headers.get('allow'), 'POST, OPTIONS');

  const head = await fetch(`${base}/mcp`, { method: 'HEAD' });
  assert.equal(head.status, 405);
  assert.equal(head.headers.get('allow'), 'POST, OPTIONS');

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await fetch(`${base}/elsewhere`)).status, 404);
});

test('canonical /mcp explains a request body over the 100 KB size limit', async () => {
  stubApi();
  const { base } = await start(baseConfig());

  const req = initializeRequest();
  const response = await sendMcp(base, '/mcp', {
    body: { ...req, params: { ...req.params, padding: 'x'.repeat(150_000) } },
  });

  assert.equal(response.status, 413);
  const body = response.body as { error: { message: string } };
  assert.match(body.error.message, /100 KB/);
  assert.match(body.error.message, /dashboard/);
});

test('canonical /mcp keeps full CORS headers (Expose-Headers & Vary) and origin validation', async () => {
  stubApi();
  const { base } = await start(baseConfig({ oauth: oauthConfig() }));

  const preflight = await fetch(`${base}/mcp`, {
    method: 'OPTIONS',
    headers: {
      origin: ALLOWED_ORIGIN,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, mcp-method, mcp-name, mcp-session-id',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, DELETE, OPTIONS');
  assert.equal(
    preflight.headers.get('access-control-allow-headers'),
    'content-type, mcp-method, mcp-name, mcp-session-id',
  );
  assert.equal(
    preflight.headers.get('access-control-expose-headers'),
    'mcp-protocol-version, mcp-session-id, www-authenticate',
  );
  assert.equal(
    preflight.headers.get('vary'),
    'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
  );

  // Even 401 responses from an allowed Origin carry full MCP CORS headers so browsers can read WWW-Authenticate.
  const unauthenticated = await sendMcp(base, '/mcp', {
    body: initializeRequest(),
    headers: { origin: ALLOWED_ORIGIN },
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
  assert.equal(
    unauthenticated.headers.get('access-control-expose-headers'),
    'mcp-protocol-version, mcp-session-id, www-authenticate',
  );
  assert.equal(
    unauthenticated.headers.get('vary'),
    'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
  );

  // Disallowed Origin returns 403 without ACAO.
  const blocked = await sendMcp(base, '/mcp', {
    body: initializeRequest(),
    headers: { origin: 'https://attacker.example', authorization: 'Bearer access-good' },
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(blocked.body, {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Invalid Origin header' },
    id: null,
  });
});

test('canonical /mcp with OAuth challenges unauthenticated POST/GET/DELETE with canonical metadata and answers authenticated GET/DELETE with 405', async () => {
  stubApi();
  const { base } = await start(baseConfig({ oauth: oauthConfig() }));

  for (const method of ['POST', 'GET', 'DELETE'] as const) {
    const unauthenticated = await sendMcp(base, '/mcp', {
      method,
      body: method === 'POST' ? initializeRequest() : undefined,
    });
    assert.equal(unauthenticated.status, 401, `unauthenticated ${method}`);
    assert.match(
      unauthenticated.headers.get('www-authenticate') ?? '',
      /resource_metadata="https:\/\/mcp\.presscart\.test\/\.well-known\/oauth-protected-resource\/mcp"/,
      `unauthenticated ${method}`,
    );
  }

  for (const method of ['GET', 'DELETE'] as const) {
    const authenticated = await sendMcp(base, '/mcp', {
      method,
      headers: { authorization: 'Bearer access-good' },
    });
    assert.equal(authenticated.status, 405, `authenticated ${method}`);
  }

  const legacyHeader = await sendMcp(base, '/mcp', {
    body: initializeRequest(),
    headers: { authorization: 'Bearer access-good', 'x-presscart-api-token': API_TOKEN },
  });
  assert.equal(legacyHeader.status, 400);

  assert.equal(
    (await listToolNames(base, '/mcp', { authorization: 'Bearer access-good' })).length,
    LEGACY_TOOL_COUNT,
  );

  const metadata = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
  assert.equal(metadata.status, 200);
  assert.equal(((await metadata.json()) as { resource: string }).resource, MCP_SERVER_URL.href);
});

test('OAuth discovery regression: anonymous /mcp is challenged with the path-specific metadata URL, that URL resolves without auth, and only authenticated callers enumerate tools', async () => {
  stubApi();
  const { base } = await start(
    baseConfig({
      oauth: oauthConfig({
        'buyer-only': { has_publisher_team: false },
        'publisher-user': { has_publisher_team: true },
      }),
    }),
  );
  const toolsListBody = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };

  // 1. Anonymous and bad-token callers are challenged on both protocol eras and never see tools.
  const challenged = {
    'anonymous initialize': await sendMcp(base, '/mcp', { body: initializeRequest() }),
    'anonymous 2025-11-25 tools/list': await sendMcp(base, '/mcp', {
      body: toolsListBody,
      headers: legacyProtocolHeaders(),
    }),
    'anonymous 2026-07-28 tools/list': await sendModernMcp(base, '/mcp', 'tools/list'),
    'invalid token 2025-11-25 tools/list': await sendMcp(base, '/mcp', {
      body: toolsListBody,
      headers: legacyProtocolHeaders({ authorization: 'Bearer not-a-real-token' }),
    }),
    'invalid token 2026-07-28 tools/list': await sendModernMcp(base, '/mcp', 'tools/list', {}, {
      authorization: 'Bearer not-a-real-token',
    }),
  };
  const advertisedMetadataUrls = new Set<string>();
  for (const [label, response] of Object.entries(challenged)) {
    assert.equal(response.status, 401, label);
    const challenge = response.headers.get('www-authenticate') ?? '';
    assert.match(challenge, /^Bearer /i, label);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    assert.ok(metadataUrl, `${label} should advertise resource_metadata`);
    advertisedMetadataUrls.add(metadataUrl);
    assert.doesNotMatch(
      JSON.stringify(response.body),
      /list_publications|get_publication|get_team/,
      label
    );
  }

  // 2. Every challenge advertises the same path-specific discovery URL (RFC 9728), not the bare well-known root.
  assert.deepEqual([...advertisedMetadataUrls], [
    'https://mcp.presscart.test/.well-known/oauth-protected-resource/mcp',
  ]);

  // 3. A client that follows the advertised URL without credentials gets the metadata for this exact resource.
  const [advertised] = [...advertisedMetadataUrls];
  assert.ok(advertised);
  const metadataResponse = await fetch(`${base}${new URL(advertised).pathname}`);
  assert.equal(metadataResponse.status, 200);
  assert.match(metadataResponse.headers.get('content-type') ?? '', /application\/json/);
  assert.deepEqual(await metadataResponse.json(), {
    resource: MCP_SERVER_URL.href,
    authorization_servers: ['https://project.supabase.co/auth/v1'],
    scopes_supported: ['profile'],
    bearer_methods_supported: ['header'],
    resource_name: 'Presscart MCP',
  });

  // 4. Authenticated callers enumerate tools: 63 for a buyer-only account, all 86 for a publisher.
  const buyerTools = await listToolNames(base, '/mcp', { authorization: 'Bearer buyer-only' });
  assert.equal(buyerTools.length, CLIENT_ONLY_TOOL_COUNT);
  assert.equal(CLIENT_ONLY_TOOL_COUNT, 63);
  for (const name of ['list_teams', 'get_team', 'list_publications', 'get_publication']) {
    assert.ok(buyerTools.includes(name), `buyer tools should include ${name}`);
  }
  assert.equal(buyerTools.includes('list_outlets'), false);

  const publisherTools = await listToolNames(base, '/mcp', { authorization: 'Bearer publisher-user' });
  assert.equal(publisherTools.length, LEGACY_TOOL_COUNT);
  assert.equal(LEGACY_TOOL_COUNT, 86);
  assert.ok(publisherTools.includes('list_outlets'));

  const modernBuyerTools = await sendModernMcp(base, '/mcp', 'tools/list', {}, {
    authorization: 'Bearer buyer-only',
  });
  assert.equal(modernBuyerTools.status, 200);
  assert.equal(readResult(modernBuyerTools.body, 'tools').length, CLIENT_ONLY_TOOL_COUNT);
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
  const { base } = await start(
    baseConfig({ oauth: oauthConfig(), openaiAppsChallengeToken: CHALLENGE_TOKEN }),
  );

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
  const { base } = await start(
    baseConfig({
      allowedHosts: ['mcp.presscart.test'],
      openaiAppsChallengeToken: CHALLENGE_TOKEN,
    }),
  );

  const publicHost = await getWithHeaders(`${base}${CHALLENGE_PATH}`, {
    host: 'mcp.presscart.test',
    origin: 'https://platform.openai.com',
  });
  assert.equal(publicHost.status, 200);
  assert.equal(publicHost.body, CHALLENGE_TOKEN);

  const otherHost = await getWithHeaders(`${base}${CHALLENGE_PATH}`, {
    host: 'other.presscart.test',
  });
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

test('serves the MCP Server Card publicly at both /mcp/server-card and /.well-known/mcp/server-card.json even with OAuth on', async () => {
  const { base } = await start(baseConfig({ oauth: oauthConfig() }));

  const bodies: string[] = [];
  const etags: string[] = [];

  for (const path of ['/mcp/server-card', SERVER_CARD_WELL_KNOWN_PATH]) {
    const response = await fetch(`${base}${path}`, {
      headers: { accept: 'application/mcp-server-card+json', origin: 'https://not-allowed.example' },
    });
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type') ?? '', /^application\/mcp-server-card\+json/, path);
    assert.equal(response.headers.get('access-control-allow-origin'), '*', path);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=3600', path);
    const text = await response.text();
    bodies.push(text);
    const card = JSON.parse(text) as {
      name: string;
      remotes: Array<{ url: string; supportedProtocolVersions: string[] }>;
    };
    assert.equal(card.name, 'com.presscart/presscart', path);
    assert.deepEqual(card.remotes.map(remote => remote.url), [MCP_SERVER_URL.href], path);
    assert.ok(card.remotes[0]?.supportedProtocolVersions.includes(MODERN_PROTOCOL_VERSION), path);

    const etag = response.headers.get('etag');
    assert.ok(etag, path);
    etags.push(etag);

    const revalidated = await fetch(`${base}${path}`, { headers: { 'if-none-match': etag } });
    assert.equal(revalidated.status, 304, path);

    const preflight = await fetch(`${base}${path}`, {
      method: 'OPTIONS',
      headers: { origin: 'https://not-allowed.example' },
    });
    assert.equal(preflight.status, 204, path);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*', path);
  }

  assert.equal(bodies[0], bodies[1]);
  assert.equal(etags[0], etags[1]);
});

test('the Server Card route does not open the MCP endpoint itself', async () => {
  const { base } = await start(baseConfig({ oauth: oauthConfig() }));
  const response = await sendMcp(base, '/mcp', { method: 'POST', body: initializeRequest() });
  assert.equal(response.status, 401);
});

test('host header validation rejects userinfo, path, obfuscated IPv4, and accepts case-insensitive hosts', async () => {
  const { base } = await start(
    baseConfig({
      allowedHosts: ['MCP.Presscart.Test', '::1'],
    }),
  );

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

test('OAuth register and token parsers enforce their own caps and CORS headers without MCP body-parser shadowing', async () => {
  const { base } = await start(
    baseConfig({
      oauth: {
        ...oauthConfig(),
        translatorEnabled: true,
      },
    }),
  );

  const malformedRegister = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"redirect_uris":',
  });
  assert.equal(malformedRegister.status, 400);
  assert.equal(malformedRegister.headers.get('access-control-allow-origin'), '*');
  assert.equal(
    malformedRegister.headers.get('access-control-expose-headers'),
    'WWW-Authenticate, Retry-After',
  );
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
  assert.equal(jsonToken.headers.get('access-control-allow-origin'), '*');
  assert.equal(
    jsonToken.headers.get('access-control-expose-headers'),
    'WWW-Authenticate, Retry-After',
  );
  assert.deepEqual(await jsonToken.json(), {
    error: 'invalid_request',
    error_description: 'token request is invalid',
  });

  // Unregistered /.well-known path returns 404 with zero CORS headers.
  const unknownWellKnown = await fetch(`${base}/.well-known/not-a-route`, { method: 'OPTIONS' });
  assert.equal(unknownWellKnown.status, 404);
  assert.equal(unknownWellKnown.headers.get('access-control-allow-origin'), null);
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

test('CORS preflight intersects requested headers with an explicit allowlist including MCP 2.0 headers', async () => {
  stubApi();
  const legacyApp = await start(baseConfig());

  const filteredLegacy = await fetch(`${legacyApp.base}/mcp`, {
    method: 'OPTIONS',
    headers: {
      origin: ALLOWED_ORIGIN,
      'access-control-request-method': 'POST',
      'access-control-request-headers':
        'X-Evil-Header, Content-Type, X-Presscart-API-Token, Mcp-Session-Id, Mcp-Method, Mcp-Name',
    },
  });
  assert.equal(filteredLegacy.status, 204);
  assert.equal(
    filteredLegacy.headers.get('access-control-allow-headers'),
    'content-type, x-presscart-api-token, mcp-session-id, mcp-method, mcp-name',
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
    'accept, authorization, content-type, mcp-method, mcp-name, mcp-protocol-version, mcp-session-id',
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
    assert.deepEqual(
      put.body,
      {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed' },
        id: null,
      },
      path,
    );
  }
});

test('httpApp.close rejects subsequent MCP requests with 503 Server is shutting down', async () => {
  stubApi();
  const { base, httpApp } = await start(baseConfig());

  const ok = await sendMcp(base, '/mcp', {
    body: initializeRequest(),
    headers: { 'x-presscart-api-token': API_TOKEN },
  });
  assert.equal(ok.status, 200);

  await httpApp.close();

  const afterClose = await sendMcp(base, '/mcp', {
    body: initializeRequest(),
    headers: { 'x-presscart-api-token': API_TOKEN },
  });
  assert.equal(afterClose.status, 503);
  assert.deepEqual(afterClose.body, {
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Server is shutting down' },
    id: null,
  });
});

test('bounded TTL cache helper sweeps exact-boundary expired entries before FIFO eviction', () => {
  const cache = new Map<string, { expiresAt: number }>();
  let nowMs = 1_000;
  const isExpired = (entry: { expiresAt: number }) => nowMs >= entry.expiresAt;

  setBoundedTtlEntry(cache, 'long', { expiresAt: 10_000 }, 2, isExpired);
  setBoundedTtlEntry(cache, 'short', { expiresAt: 5_000 }, 2, isExpired);
  assert.deepEqual([...cache.keys()], ['long', 'short']);

  nowMs = 5_000;
  setBoundedTtlEntry(cache, 'next', { expiresAt: 15_000 }, 2, isExpired);
  assert.deepEqual([...cache.keys()], ['long', 'next']);

  setBoundedTtlEntry(cache, 'newest', { expiresAt: 20_000 }, 2, isExpired);
  assert.deepEqual([...cache.keys()], ['next', 'newest']);

  setBoundedTtlEntry(cache, 'next', { expiresAt: 25_000 }, 2, isExpired);
  assert.deepEqual([...cache.keys()], ['newest', 'next']);

  nowMs = 20_000;
  pruneAndEvictCache(cache, 2, isExpired);
  assert.deepEqual([...cache.keys()], ['next']);
});

test('tokenCache enforces max entries, exact 60s TTL boundary, and eager deletion on expiry', async () => {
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

  const { base, httpApp } = await start(
    baseConfig({
      maxTokenCacheEntries: 2,
      now: () => nowMs,
    }),
  );
  const countAuthCalls = (token: string) =>
    api.calls.filter(
      call => call.url.pathname === '/auth/token' && call.headers.get('authorization') === `Bearer ${token}`,
    ).length;

  await sendMcp(base, '/mcp', { body: initializeRequest(), headers: { 'x-presscart-api-token': 'token-a' } });
  await sendMcp(base, '/mcp', { body: initializeRequest(), headers: { 'x-presscart-api-token': 'token-b' } });
  assert.equal(countAuthCalls('token-a'), 1);
  assert.equal(countAuthCalls('token-b'), 1);

  // 1ms before the 60_000ms TTL boundary is still a cache hit.
  nowMs = 60_999;
  await sendMcp(base, '/mcp', { body: initializeRequest(), headers: { 'x-presscart-api-token': 'token-a' } });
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
  await sendMcp(base, '/mcp', { body: initializeRequest(), headers: { 'x-presscart-api-token': 'token-a' } });
  assert.equal(countAuthCalls('token-a'), 3);

  // FIFO eviction when inserting a 3rd token while 2 are live.
  await sendMcp(base, '/mcp', { body: initializeRequest(), headers: { 'x-presscart-api-token': 'token-c' } });
  assert.equal(countAuthCalls('token-c'), 1);

  // cleanupExpiredState also evicts at the exact 60_000ms boundary.
  httpApp.cleanupExpiredState(121_000);
  await sendMcp(base, '/mcp', { body: initializeRequest(), headers: { 'x-presscart-api-token': 'token-c' } });
  assert.equal(countAuthCalls('token-c'), 2);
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
  const { base } = await start(
    baseConfig({
      allowedHosts: ['2001:DB8::1', 'mcp.presscart.test:8080'],
    }),
  );

  const ipv6 = await getWithHeaders(`${base}/health`, { host: '[2001:db8::1]:443' });
  assert.equal(ipv6.status, 200);

  const miswrappedHostPort = await getWithHeaders(`${base}/health`, {
    host: '[mcp.presscart.test:8080]',
  });
  assert.equal(miswrappedHostPort.status, 403);
});

test('PostHog analytics stamps stateless Mcp-Session-Id ONLY on canonical 2025 initialize, never on 2026-07-28 or directory routes, and flushes via onBackgroundWork', async () => {
  const { DIRECTORY_PROFILES } = await import('./directory/policy.js');

  const posthogServer = await startPostHogCaptureServer();
  cleanups.push(() => posthogServer.close());

  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_placeholder',
    host: posthogServer.url,
    edgeMode: true,
  });
  cleanups.push(() => analytics.shutdown(1_000));

  const backgroundPromises: Promise<void>[] = [];
  const { base } = await start(
    baseConfig({
      directoryProfiles: [DIRECTORY_PROFILES.openai],
      analytics,
      onBackgroundWork: promise => {
        backgroundPromises.push(promise);
      },
    }),
  );

  // 1. Canonical 2025-11-25 initialize gets a decodable stateless Mcp-Session-Id header.
  const legacyInit = await sendMcp(base, '/mcp', { body: initializeRequest() });
  assert.equal(legacyInit.status, 200);
  const stampedSession = legacyInit.headers.get('mcp-session-id');
  assert.ok(stampedSession, 'expected Mcp-Session-Id on canonical 2025 initialize');
  const decoded = decodeSessionId(stampedSession);
  assert.ok(decoded, 'expected valid @posthog/mcp session token');
  assert.equal(decoded.clientName, 'presscart-http-test');
  assert.equal(decoded.clientVersion, '1.0.0');

  // 2. Modern 2026-07-28 server/discover NEVER gets Mcp-Session-Id.
  const modernDiscover = await sendModernMcp(base, '/mcp', 'server/discover');
  assert.equal(modernDiscover.status, 200);
  assert.equal(modernDiscover.headers.get('mcp-session-id'), null);

  // 3. Directory 2025-11-25 initialize NEVER gets Mcp-Session-Id.
  const directoryInit = await sendMcp(base, '/mcp/openai', { body: initializeRequest() });
  assert.equal(directoryInit.status, 200);
  assert.equal(directoryInit.headers.get('mcp-session-id'), null);

  // 4. All scheduled background flush promises settle cleanly and deliver PostHog events.
  assert.ok(backgroundPromises.length >= 3);
  await Promise.all(backgroundPromises);
  assert.ok(
    posthogServer.events.length >= 1,
    'expected at least one PostHog event flushed via onBackgroundWork',
  );
});

test('createHttpApp derives fallback RuntimeApiConfig from presscartApiUrl/presscartApiTimeoutMs when runtimeEnv is omitted', async () => {
  const customOrigin = 'https://custom-fallback-api.presscart.test';
  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === customOrigin) {
      seenUrls.push(url.href);
      if (url.pathname === '/auth/token') {
        return apiJson({
          source: 'api_token',
          team_id: TEAM_ID,
          token_type: 'api_token',
          scopes: ['teams.lists'],
          pro_pricing_enabled: false,
        });
      }
      if (url.pathname === '/teams') {
        return apiJson({ records: [], total_records: 0 });
      }
    }
    return originalFetch(input, init);
  };
  cleanups.push(() => {
    globalThis.fetch = originalFetch;
  });

  const { base } = await start(
    baseConfig({
      presscartApiUrl: customOrigin,
      presscartApiTimeoutMs: 4_000,
      runtimeEnv: undefined,
    }),
  );

  const call = await sendMcp(base, '/mcp', {
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_teams', arguments: {} } },
    headers: legacyProtocolHeaders({ 'x-presscart-api-token': API_TOKEN }),
  });
  assert.equal(call.status, 200);
  assert.deepEqual(seenUrls, [`${customOrigin}/auth/token`, `${customOrigin}/teams`]);
});

test('Node mode without onBackgroundWork preserves PostHog batching instead of flushing eagerly per request', async () => {
  stubApi();
  const posthogServer = await startPostHogCaptureServer();
  cleanups.push(() => posthogServer.close());

  // Default edgeMode=false mirrors Node.js batching (flushAt=20, flushInterval=10_000ms).
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_node_batch_test',
    host: posthogServer.url,
    edgeMode: false,
  });
  cleanups.push(() => analytics.shutdown(1_000));

  const { base } = await start(
    baseConfig({
      analytics,
      // Explicitly omit onBackgroundWork (Node mode).
    }),
  );

  const response = await sendMcp(base, '/mcp', {
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_teams', arguments: {} } },
    headers: legacyProtocolHeaders({ 'x-presscart-api-token': API_TOKEN }),
  });
  assert.equal(response.status, 200);

  // Give microtasks/timers a brief tick — Node mode must NOT flush eagerly after 1 request.
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(posthogServer.requests.length, 0, 'Node mode must not eagerly flush PostHog per request');

  // Explicit flush still delivers the queued event cleanly.
  await analytics.flush();
  assert.ok(posthogServer.requests.length >= 1);
  assert.ok(posthogServer.events.some(event => event.event === '$mcp_tool_call'));
});

test('Worker mode with onBackgroundWork drains late-tracked handler promises after SSE cancellation before flushing PostHog', async () => {
  let resolveTeamsEntered!: () => void;
  const teamsEntered = new Promise<void>(resolve => {
    resolveTeamsEntered = resolve;
  });
  let releaseTeamsApi!: () => void;
  const teamsGate = new Promise<void>(resolve => {
    releaseTeamsApi = resolve;
  });

  const api = stubPresscartApi(async call => {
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
      resolveTeamsEntered();
      await teamsGate;
      return apiJson({ records: [{ id: TEAM_ID, slug: 'acme', name: 'Acme' }], total_records: 1 });
    }
    return apiJson({ error: 'unexpected' }, 404);
  });
  cleanups.push(api.restore);

  const posthogServer = await startPostHogCaptureServer();
  cleanups.push(() => posthogServer.close());

  const analytics = createPostHogMcpClient({
    apiKey: 'phc_worker_race_test',
    host: posthogServer.url,
    edgeMode: true,
  });
  cleanups.push(() => analytics.shutdown(1_000));

  const backgroundPromises: Promise<void>[] = [];
  let flushSettled = false;
  const httpApp = createHttpApp(
    baseConfig({
      analytics,
      onBackgroundWork: promise => {
        backgroundPromises.push(
          promise.finally(() => {
            flushSettled = true;
          }),
        );
      },
    }),
  );
  cleanups.push(() => httpApp.close());

  // Invoke httpApp.fetch directly (just like Workers) with a 2025-11-25 SSE request so the
  // Response resolves BEFORE the async tool handler finishes.
  const response = await httpApp.fetch(
    new Request('https://mcp.presscart.test/mcp', {
      method: 'POST',
      headers: {
        host: '127.0.0.1',
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-11-25',
        'x-presscart-api-token': API_TOKEN,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_teams', arguments: {} },
      }),
    }),
  );

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/i);
  assert.equal(backgroundPromises.length, 1);

  // Wait until the handler has actually entered the backend fetch, then cancel the SSE stream early.
  await teamsEntered;
  await response.body?.cancel();
  await new Promise(resolve => setTimeout(resolve, 20));

  // Flush MUST still be pending while the tool handler awaits the backend API!
  assert.equal(flushSettled, false, 'PostHog flush must wait for tracked handler completion');

  // Release the backend response and verify flush drains handlers then delivers $mcp_tool_call.
  releaseTeamsApi();
  await Promise.all(backgroundPromises);
  assert.equal(flushSettled, true);
  assert.ok(
    posthogServer.events.some(
      event => event.event === '$mcp_tool_call' && event.properties.$mcp_tool_name === 'list_teams',
    ),
    'expected $mcp_tool_call event to be delivered after handler drained',
  );
});

test('createAnalyticsFlushBarrier dynamically drains handler promises tracked after scheduleFlush is called', async () => {
  const scheduled: Promise<void>[] = [];
  const barrier = createAnalyticsFlushBarrier(promise => {
    scheduled.push(promise);
  });

  const events: string[] = [];
  barrier.tracker.setAnalyticsHandle({
    async flush() {
      events.push('flush');
    },
  } as Parameters<typeof barrier.tracker.setAnalyticsHandle>[0]);

  let resolveStream!: () => void;
  const streamDone = new Promise<void>(resolve => {
    resolveStream = resolve;
  });

  // Schedule flush BEFORE handler promises are pushed (simulating handler starting async after fetch resolves).
  barrier.scheduleFlush(streamDone);
  assert.equal(scheduled.length, 1);

  let resolveLateHandler!: () => void;
  const lateHandler = new Promise<void>(resolve => {
    resolveLateHandler = () => {
      events.push('late-handler-done');
      resolve();
    };
  });
  barrier.tracker.trackHandler(lateHandler);

  // Stream finishes first; flush must wait for lateHandler!
  resolveStream();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.deepEqual([...events], []);

  // A second handler registered while lateHandler is running must also be drained before flush.
  let resolveChainedHandler!: () => void;
  const chainedHandler = new Promise<void>(resolve => {
    resolveChainedHandler = () => {
      events.push('chained-handler-done');
      resolve();
    };
  });
  barrier.tracker.trackHandler(chainedHandler);

  resolveLateHandler();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.deepEqual([...events], ['late-handler-done']);

  resolveChainedHandler();
  await Promise.all(scheduled);
  assert.deepEqual([...events], ['late-handler-done', 'chained-handler-done', 'flush']);
});

test('resolvePresscartApiFetch routes direct-token verification and MCP tools/call per request without calling globalThis.fetch', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === 'https://api.presscart.test') {
      throw new Error(`globalThis.fetch must not be called for ${url.href}`);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  cleanups.push(() => {
    globalThis.fetch = originalFetch;
  });

  // 1. Direct API-token mode: both /auth/token verification and /teams tool call use resolvePresscartApiFetch
  const directCalls: Array<{ path: string; auth: string | null }> = [];
  const directCustomFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    directCalls.push({ path: url.pathname, auth: headers.get('authorization') });
    if (url.pathname === '/auth/token') {
      return apiJson({
        source: 'api_token',
        team_id: TEAM_ID,
        token_type: 'api_token',
        scopes: ['teams.lists'],
        pro_pricing_enabled: false,
      });
    }
    if (url.pathname === '/teams') {
      return apiJson({
        records: [{ id: TEAM_ID, slug: 'direct-binding', name: 'Direct Binding' }],
        total_records: 1,
      });
    }
    return apiJson({ error: 'unexpected' }, 404);
  };

  const directApp = createHttpApp(
    baseConfig({
      resolvePresscartApiFetch: () => directCustomFetch,
    }),
  );
  cleanups.push(() => directApp.close());

  const directResponse = await directApp.fetch(
    new Request('https://mcp.presscart.test/mcp', {
      method: 'POST',
      headers: {
        host: '127.0.0.1',
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-11-25',
        'x-presscart-api-token': API_TOKEN,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_teams', arguments: {} },
      }),
    }),
  );
  assert.equal(directResponse.status, 200);
  const directBody = await directResponse.text();
  assert.match(directBody, /direct-binding/);
  assert.deepEqual(directCalls, [
    { path: '/auth/token', auth: `Bearer ${API_TOKEN}` },
    { path: '/teams', auth: `Bearer ${API_TOKEN}` },
  ]);

  // 2. OAuth mode: modern 2026-07-28 tools/call uses per-request resolvePresscartApiFetch
  const oauthCalls: Array<{ path: string; auth: string | null; grantId: string | null }> = [];
  const oauthCustomFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    oauthCalls.push({
      path: url.pathname,
      auth: headers.get('authorization'),
      grantId: headers.get('x-presscart-oauth-grant-id'),
    });
    if (url.pathname === '/teams') {
      return apiJson({
        records: [{ id: TEAM_ID, slug: 'oauth-binding', name: 'OAuth Binding' }],
        total_records: 1,
      });
    }
    return apiJson({ error: 'unexpected' }, 404);
  };

  const oauthApp = createHttpApp(
    baseConfig({
      oauth: oauthConfig({ 'access-good': { oauth_grant_id: 'grant-binding-oauth' } }),
      resolvePresscartApiFetch: () => oauthCustomFetch,
    }),
  );
  cleanups.push(() => oauthApp.close());

  const oauthResponse = await oauthApp.fetch(
    new Request('https://mcp.presscart.test/mcp', {
      method: 'POST',
      headers: {
        host: '127.0.0.1',
        authorization: 'Bearer access-good',
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'list_teams',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'list_teams',
          arguments: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
            'io.modelcontextprotocol/clientCapabilities': {},
            'io.modelcontextprotocol/clientInfo': { name: 'http-app-test', version: '1.0.0' },
          },
        },
      }),
    }),
  );
  assert.equal(oauthResponse.status, 200);
  const oauthJson = (await oauthResponse.json()) as {
    result?: { isError?: boolean; structuredContent?: { records?: Array<{ slug: string }> } };
  };
  assert.equal(oauthJson.result?.isError, undefined);
  assert.equal(oauthJson.result?.structuredContent?.records?.[0]?.slug, 'oauth-binding');
  assert.deepEqual(oauthCalls, [
    {
      path: '/teams',
      auth: 'Bearer internal-token-placeholder',
      grantId: 'grant-binding-oauth',
    },
  ]);
});

test('direct-token verification bypasses tokenCache when resolvePresscartApiFetch provides a dynamic fetcher, while keeping standard global fetch caching intact', async () => {
  const globalCalls: string[] = [];
  const fetcherACalls: string[] = [];
  const fetcherBCalls: string[] = [];
  const sharedToken = 'pc_same_token_different_fetchers';

  const api = stubPresscartApi(call => {
    globalCalls.push(call.url.pathname);
    if (call.url.pathname === '/auth/token') {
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

  const fetcherA: typeof fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    fetcherACalls.push(url.pathname);
    if (url.pathname === '/auth/token') {
      return apiJson({
        source: 'api_token',
        team_id: TEAM_ID,
        token_type: 'api_token',
        scopes: ['teams.lists'],
        pro_pricing_enabled: false,
      });
    }
    return apiJson({ error: 'unexpected' }, 404);
  };

  const fetcherB: typeof fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    fetcherBCalls.push(url.pathname);
    return apiJson({ error: 'invalid token' }, 401);
  };

  let activeFetcher: typeof fetch | undefined;
  const httpApp = createHttpApp(
    baseConfig({
      resolvePresscartApiFetch: () => activeFetcher,
    }),
  );
  cleanups.push(() => httpApp.close());

  const makeDirectGet = () =>
    new Request('https://mcp.presscart.test/mcp', {
      method: 'GET',
      headers: {
        host: '127.0.0.1',
        'x-presscart-api-token': sharedToken,
      },
    });

  // 1. Fetcher A succeeds (GET /mcp -> 405).
  activeFetcher = fetcherA;
  const resA = await httpApp.fetch(makeDirectGet());
  assert.equal(resA.status, 405);
  assert.deepEqual(fetcherACalls, ['/auth/token']);

  // 2. Switching to fetcher B with the same token MUST NOT reuse fetcher A's auth result.
  activeFetcher = fetcherB;
  const resB = await httpApp.fetch(makeDirectGet());
  assert.equal(resB.status, 401);
  assert.deepEqual(fetcherBCalls, ['/auth/token']);

  // 3. Standard fixed-URL mode (resolvePresscartApiFetch returns undefined) still populates and hits tokenCache.
  activeFetcher = undefined;
  const resGlobal1 = await httpApp.fetch(makeDirectGet());
  assert.equal(resGlobal1.status, 405);
  const resGlobal2 = await httpApp.fetch(makeDirectGet());
  assert.equal(resGlobal2.status, 405);
  assert.deepEqual(globalCalls, ['/auth/token']);

  // 4. Even after standard mode cached the token, a dynamic per-request fetcher STILL verifies against itself.
  activeFetcher = fetcherB;
  const resBAfterGlobalCache = await httpApp.fetch(makeDirectGet());
  assert.equal(resBAfterGlobalCache.status, 401);
  assert.deepEqual(fetcherBCalls, ['/auth/token', '/auth/token']);
});
