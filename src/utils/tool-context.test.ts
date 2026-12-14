import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createPresscartApiClient,
  getSessionAuthInfo,
  MissingSessionCredentialError,
  requirePermission,
  requireTeamId,
  resolveProfileId,
  resolveRuntimeApiConfig,
} from './tool-context.js';

test('leaves MCP sessions to upstream API authorization checks', () => {
  assert.doesNotThrow(() =>
    requirePermission(
      {
        authInfo: {
          token: 'mcp-access-token',
          extra: {
            source: 'mcp',
            oauth_grant_id: 'grant-1',
          },
        },
      },
      {},
      'orders.read',
    ),
  );
});

test('leaves legacy API-token sessions to the upstream API authorization checks', () => {
  assert.doesNotThrow(() =>
    requirePermission(
      {
        authInfo: {
          token: 'legacy-api-token',
          extra: {
            source: 'api_token',
          },
        },
      },
      {},
      'orders.create',
    ),
  );
});

test('resolves authInfo from MCP v2 extra.http.authInfo, legacy extra.authInfo, and session callback in order', () => {
  const httpAuth = { token: 'v2-http-token', extra: { team_id: 'team-http' } };
  const legacyAuth = { token: 'v1-direct-token', extra: { team_id: 'team-legacy' } };
  const sessionAuth = { token: 'session-token', extra: { team_id: 'team-session' } };

  assert.equal(
    getSessionAuthInfo(
      { http: { authInfo: httpAuth }, authInfo: legacyAuth, sessionId: 's1' },
      { getSessionAuthInfo: () => sessionAuth },
    ),
    httpAuth,
  );
  assert.equal(
    getSessionAuthInfo(
      { authInfo: legacyAuth, sessionId: 's1' },
      { getSessionAuthInfo: () => sessionAuth },
    ),
    legacyAuth,
  );
  assert.equal(
    getSessionAuthInfo({ sessionId: 's1' }, { getSessionAuthInfo: () => sessionAuth }),
    sessionAuth,
  );
});

test('resolves team_id from both MCP v2 extra.http.authInfo and legacy extra.authInfo', () => {
  assert.equal(
    requireTeamId(
      {
        http: {
          authInfo: {
            token: 'token',
            extra: {
              team_id: 'team-v2',
            },
          },
        },
      },
      {},
    ),
    'team-v2',
  );

  assert.equal(
    requireTeamId(
      {
        authInfo: {
          token: 'token',
          extra: {
            team_id: 'team-1',
          },
        },
      },
      {},
    ),
    'team-1',
  );
});

test('createPresscartApiClient uses injected options.runtimeEnv without reading process.env', async () => {
  const savedApiUrl = process.env.PRESSCART_API_URL;
  const savedInternalToken = process.env.MCP_INTERNAL_AUTH_TOKEN;
  delete process.env.PRESSCART_API_URL;
  delete process.env.MCP_INTERNAL_AUTH_TOKEN;

  const originalFetch = globalThis.fetch;
  const seenRequests: Array<{ url: string; headers: Headers }> = [];
  globalThis.fetch = (async (input, init) => {
    seenRequests.push({
      url: input instanceof Request ? input.url : String(input),
      headers: new Headers(init?.headers),
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const runtimeEnv = {
      presscartApiUrl: 'https://injected-api.presscart.test',
      presscartAppUrl: 'https://injected-app.presscart.test',
      presscartApiTimeoutMs: 7_500,
      mcpInternalAuthToken: 'injected-internal-secret',
    };
    assert.deepEqual(resolveRuntimeApiConfig({ runtimeEnv }), runtimeEnv);

    const client = createPresscartApiClient(
      {
        http: {
          authInfo: {
            token: 'oauth-jwt',
            clientId: 'client-1',
            extra: {
              source: 'mcp',
              oauth_grant_id: 'grant-injected-1',
            },
          },
        },
      },
      { runtimeEnv },
    );

    await client.get('/teams');
    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0]?.url, 'https://injected-api.presscart.test/teams');
    assert.equal(
      seenRequests[0]?.headers.get('authorization'),
      'Bearer injected-internal-secret',
    );
    assert.equal(
      seenRequests[0]?.headers.get('x-presscart-oauth-grant-id'),
      'grant-injected-1',
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (savedApiUrl === undefined) delete process.env.PRESSCART_API_URL;
    else process.env.PRESSCART_API_URL = savedApiUrl;
    if (savedInternalToken === undefined) delete process.env.MCP_INTERNAL_AUTH_TOKEN;
    else process.env.MCP_INTERNAL_AUTH_TOKEN = savedInternalToken;
  }
});

test('createPresscartApiClient returns actionable stateless error when credential is missing', () => {
  assert.throws(
    () => createPresscartApiClient(undefined, {}),
    (error: unknown) => {
      assert.ok(error instanceof MissingSessionCredentialError);
      assert.match(
        error.message,
        /No Presscart API credential is bound to the request\. Authenticate with MCP OAuth or send X-Presscart-API-Token on every request when OAuth is disabled\./,
      );
      return true;
    },
  );
  assert.throws(
    () =>
      createPresscartApiClient(
        {
          http: {
            authInfo: {
              token: '',
              extra: { source: 'mcp' },
            },
          },
        },
        {
          runtimeEnv: {
            presscartApiUrl: 'https://api.presscart.test',
            presscartApiTimeoutMs: 5_000,
          },
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof MissingSessionCredentialError);
      assert.match(
        error.message,
        /No Presscart API credential is bound to the request\. Authenticate with MCP OAuth or send X-Presscart-API-Token on every request when OAuth is disabled\./,
      );
      return true;
    },
  );
});

test('requires explicit profile_id for profile-scoped workflows', () => {
  assert.equal(
    resolveProfileId('8a42709c-dcdf-4a07-9d92-f3da9f82a902'),
    '8a42709c-dcdf-4a07-9d92-f3da9f82a902',
  );

  assert.throws(
    () => resolveProfileId(undefined),
    /profile_id is required\. Call list_teams, then list_profiles/,
  );
});

test('createPresscartApiClient threads runtimeEnv.presscartApiFetch to PresscartApiClient without invoking globalThis.fetch', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('globalThis.fetch must not be called when runtimeEnv.presscartApiFetch is provided');
  }) as typeof fetch;

  const captured: Array<{ url: string; headers: Headers }> = [];
  const customFetch: typeof fetch = async (input, init) => {
    captured.push({
      url: input instanceof Request ? input.url : String(input),
      headers: new Headers(init?.headers),
    });
    return new Response(JSON.stringify({ records: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const client = createPresscartApiClient(
      {
        http: {
          authInfo: {
            token: 'oauth-jwt',
            extra: {
              source: 'mcp',
              oauth_grant_id: 'grant-binding-1',
            },
          },
        },
      },
      {
        runtimeEnv: {
          presscartApiUrl: 'https://api.presscart.test',
          presscartApiTimeoutMs: 5_000,
          mcpInternalAuthToken: 'internal-secret',
          presscartApiFetch: customFetch,
        },
      },
    );

    await client.get('/teams');
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.url, 'https://api.presscart.test/teams');
    assert.equal(captured[0]?.headers.get('authorization'), 'Bearer internal-secret');
    assert.equal(captured[0]?.headers.get('x-presscart-oauth-grant-id'), 'grant-binding-1');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
