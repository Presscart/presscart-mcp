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
  resolveTeamId,
  resolveTeamSlug,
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

test('resolveTeamId and resolveTeamSlug auto-resolve single-team OAuth accounts and reject multi-team ambiguity without leaking PII', async () => {
  const teamA = '0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f';
  const teamB = '1a2b3c4d-5e6f-4789-9abc-def012345678';
  const oauthExtra = {
    http: {
      authInfo: {
        token: 'oauth-jwt',
        extra: { source: 'mcp', oauth_grant_id: 'grant-1' },
      },
    },
  };

  const makeClient = (payload: unknown, seen: string[]) =>
    createPresscartApiClient(oauthExtra, {
      runtimeEnv: {
        presscartApiUrl: 'https://api.presscart.test',
        presscartApiTimeoutMs: 5_000,
        mcpInternalAuthToken: 'internal-secret',
        presscartApiFetch: async input => {
          seen.push(input instanceof Request ? input.url : String(input));
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    });

  // Explicit arguments make zero extra /teams requests
  {
    const seen: string[] = [];
    const api = makeClient({ records: [] }, seen);
    assert.equal(await resolveTeamId(api, teamA, oauthExtra, {}), teamA);
    assert.equal(await resolveTeamSlug(api, 'raintech', oauthExtra, {}), 'raintech');
    assert.equal(seen.length, 0);
  }

  // Single-team OAuth account auto-resolves both team_id and team_slug
  {
    const seen: string[] = [];
    const api = makeClient(
      { records: [{ id: teamA, slug: 'viewengine', name: 'ViewEngine' }], total_records: 1 },
      seen,
    );
    assert.equal(await resolveTeamId(api, undefined, oauthExtra, {}), teamA);
    assert.equal(await resolveTeamSlug(api, undefined, oauthExtra, {}), 'viewengine');
    assert.equal(seen.length, 2);
    assert.equal(seen[0], 'https://api.presscart.test/teams?limit=10');
  }

  // Single record on page with total_records > 1 refuses to guess
  {
    const seen: string[] = [];
    const api = makeClient(
      { records: [{ id: teamA, slug: 'viewengine', name: 'ViewEngine' }], total_records: 2 },
      seen,
    );
    await assert.rejects(
      () => resolveTeamId(api, undefined, oauthExtra, {}),
      /Multiple Presscart teams are available.*viewengine.*and 1 more/,
    );
    await assert.rejects(
      () => resolveTeamSlug(api, undefined, oauthExtra, {}),
      /Multiple Presscart teams are available.*Pass team_slug explicitly/,
    );
  }

  // Multi-team account lists safe team identifiers and strips emails/PII
  {
    const seen: string[] = [];
    const api = makeClient(
      {
        records: [
          { id: teamA, slug: 'alpha', name: 'Alpha\nAgency', billing_email: 'secret@alpha.test' },
          { id: teamB, slug: 'beta', name: 'Beta Co', billing_email: 'secret@beta.test' },
        ],
        total_records: 2,
      },
      seen,
    );
    await assert.rejects(
      () => resolveTeamId(api, undefined, oauthExtra, {}),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Alpha Agency \(slug: alpha, id: 0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f\)/);
        assert.match(error.message, /Beta Co \(slug: beta, id: 1a2b3c4d-5e6f-4789-9abc-def012345678\)/);
        assert.doesNotMatch(error.message, /secret@alpha\.test|secret@beta\.test/);
        return true;
      },
    );
  }

  // Zero-team account directs user to onboarding
  {
    const seen: string[] = [];
    const api = makeClient({ records: [], total_records: 0 }, seen);
    await assert.rejects(
      () => resolveTeamId(api, undefined, oauthExtra, {}),
      /No Presscart team workspace was found.*complete_onboarding/,
    );
    await assert.rejects(
      () => resolveTeamSlug(api, undefined, oauthExtra, {}),
      /No Presscart team workspace was found.*complete_onboarding/,
    );
  }

  // Hostile/malformed slug or non-UUID id from upstream is rejected
  {
    const seen: string[] = [];
    const api = makeClient(
      { records: [{ id: 'not-a-uuid', slug: '../admin', name: 'Bad' }], total_records: 1 },
      seen,
    );
    await assert.rejects(
      () => resolveTeamId(api, undefined, oauthExtra, {}),
      /team_id is required\. Call list_teams/,
    );
    await assert.rejects(
      () => resolveTeamSlug(api, undefined, oauthExtra, {}),
      /team_slug is required\. Call list_teams/,
    );
  }

  // Malformed pagination metadata refuses to guess
  for (const badTotal of ['2', -1, 1.5, null, Number.NaN]) {
    const seen: string[] = [];
    const api = makeClient(
      { records: [{ id: teamA, slug: 'viewengine', name: 'ViewEngine' }], total_records: badTotal },
      seen,
    );
    await assert.rejects(
      () => resolveTeamId(api, undefined, oauthExtra, {}),
      /team_id is required\. Call list_teams/,
    );
    await assert.rejects(
      () => resolveTeamSlug(api, undefined, oauthExtra, {}),
      /team_slug is required\. Call list_teams/,
    );
  }

  // Inconsistent pagination (empty records with positive total_records) does not claim zero teams
  {
    const seen: string[] = [];
    const api = makeClient({ records: [], total_records: 2 }, seen);
    await assert.rejects(
      () => resolveTeamId(api, undefined, oauthExtra, {}),
      /team_id is required\. Call list_teams/,
    );
    await assert.rejects(
      () => resolveTeamSlug(api, undefined, oauthExtra, {}),
      /team_slug is required\. Call list_teams/,
    );
  }

  // Bound session team_id looks up GET /teams/{boundTeamId} directly and never falls through to another team
  {
    const boundExtra = {
      http: {
        authInfo: {
          token: 'api-token',
          extra: { source: 'api_token', presscart_api_token: 'tok', team_id: teamB },
        },
      },
    };
    const seen: string[] = [];
    const api = createPresscartApiClient(boundExtra, {
      runtimeEnv: {
        presscartApiUrl: 'https://api.presscart.test',
        presscartApiTimeoutMs: 5_000,
        presscartApiFetch: async input => {
          const url = input instanceof Request ? input.url : String(input);
          seen.push(url);
          if (url === `https://api.presscart.test/teams/${teamB}`) {
            return new Response(JSON.stringify({ id: teamB, slug: 'team-b' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ records: [{ id: teamA, slug: 'team-a' }], total_records: 1 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    });
    assert.equal(await resolveTeamSlug(api, undefined, boundExtra, {}), 'team-b');
    assert.deepEqual(seen, [`https://api.presscart.test/teams/${teamB}`]);

    // When bound team lookup fails or returns invalid slug, fail closed instead of picking another team
    const failingApi = createPresscartApiClient(boundExtra, {
      runtimeEnv: {
        presscartApiUrl: 'https://api.presscart.test',
        presscartApiTimeoutMs: 5_000,
        presscartApiFetch: async () => new Response('Not found', { status: 404 }),
      },
    });
    await assert.rejects(
      () => resolveTeamSlug(failingApi, undefined, boundExtra, {}),
      /team_slug is required\. Call list_teams/,
    );
  }
});
