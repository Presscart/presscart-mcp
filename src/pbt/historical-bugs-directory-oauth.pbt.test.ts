import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';

import type { AuthInfo } from '@modelcontextprotocol/server';
import fc from 'fast-check';
import { Hono } from 'hono';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

// Configure required env vars before dynamically importing app modules that parse src/env.ts.
process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.PRESSCART_APP_URL = 'https://app.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';

const { PresscartApiError } = await import('../api.js');
const { MissingSessionCredentialError } = await import('../utils/tool-context.js');
const { DIRECTORY_RESULT_SCHEMAS } = await import('../directory/output-schemas.js');
const {
  DIRECTORY_PROFILES,
  DIRECTORY_PROFILE_IDS,
  parseEnabledDirectoryProfiles,
} = await import('../directory/policy.js');
const {
  buildApiTokenUserResult,
  buildGetCampaignArticleStatusResult,
  buildGetCampaignResult,
  buildGetOrderResult,
  buildGetTeamResult,
  buildListCampaignArticlesResult,
  buildListCampaignsResult,
  buildListProfileOrdersResult,
  buildListProfilesResult,
  buildListTeamsResult,
  buildOAuthUserResult,
} = await import('../directory/results.js');
const { directoryTeamSlugSchema } = await import('../directory/tools/definition.js');
const {
  assertDirectoryToolCoverage,
  DIRECTORY_TOOL_DEFINITIONS,
  formatDirectoryToolError,
} = await import('../directory/tools/index.js');
const { getOrderTool } = await import('../directory/tools/orders.js');
const { closeServer, listenOnLoopback, listenOnLoopbackPort } = await import(
  '../http-app.fixtures.js'
);
const { createHttpApp } = await import('../http-app.js');
const { createHttpRouteErrorHandler, HttpError } = await import('../http-route-errors.js');
const { OAuthSessionAuthError, validateOAuthSessionAuth } = await import('../oauth-http.js');
const {
  createAuthorizationServerMetadata,
  createProtectedResourceMetadata,
  OAuthProtocolError,
  parseFacadeScope,
  parseRedirectUri,
  resolveOAuthAudiences,
  translateRegistrationRequest,
  translateRegistrationResponse,
  translateTokenResponse,
  validatePublicOAuthUrl,
  validateUpstreamIssuer,
} = await import('../oauth-protocol.js');
const { createOAuthRouter } = await import('../oauth-router.js');
const { createServerCardHandler, SERVER_CARD_PATH_SUFFIX } = await import('../server-card.js');
const { createSupabaseJwkSet, SupabaseOAuthVerifier } = await import('../supabase-oauth.js');
const { getPresscartAppUrl } = await import('../utils/article-urls.js');
const { teamRoute } = await import('../utils/team-routes.js');

import type { DirectoryProfile, DirectoryToolName } from '../directory/policy.js';

type CloudflareForwardingModule = {
  CONTAINER_PORT: number;
  getContainerUrl: (publicUrl: string) => string;
  getForwardedHeaders: (publicUrl: string, incoming: Headers) => Headers;
  getContainerEnvironment: (settings: object) => Record<string, string>;
  getEnvironmentFingerprint: (environment: Record<string, string>) => Promise<string>;
};

const forwardingModuleUrl = new URL('../../cloudflare/forwarding.ts', import.meta.url).href;
const {
  CONTAINER_PORT,
  getContainerEnvironment,
  getContainerUrl,
  getEnvironmentFingerprint,
  getForwardedHeaders,
} = (await import(forwardingModuleUrl)) as CloudflareForwardingModule;

const ALPHA_NUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.split('');
const LOWER_ALPHA_NUM = 'abcdefghijklmnopqrstuvwxyz0123456789'.split('');
const SAFE_SEG_ARB = fc.string({
  unit: fc.constantFrom(...LOWER_ALPHA_NUM, '-', '_'),
  minLength: 1,
  maxLength: 18,
});
const HOST_LABEL_ARB = fc.string({
  unit: fc.constantFrom(...LOWER_ALPHA_NUM),
  minLength: 1,
  maxLength: 10,
});
const VALID_HTTPS_URL_ARB = fc
  .tuple(HOST_LABEL_ARB, SAFE_SEG_ARB)
  .map(([sub, path]) => `https://${sub}.presscart.example/${path}`);

const HOSTILE_URL_ARB = fc.constantFrom(
  'javascript:alert(1)',
  'JAVASCRIPT:void(0)',
  'data:text/html,<script>alert(1)</script>',
  'file:///etc/passwd',
  'ftp://files.example.com/a',
  'https://user:pass@evil.example/path',
  'https://user@evil.example/path',
  'https://ok.example/path\r\ninjected',
  'https://ok.example/path\u0000null',
  '/relative/path',
  '//evil.example/path',
  '   ',
  '',
);

const HOSTILE_SCALAR_ARB = fc.oneof(
  fc.jsonValue(),
  HOSTILE_URL_ARB,
  fc.constantFrom(
    '\uD800',
    '\uDC00',
    'bad\uD800surrogate',
    '9007199254740993',
    '-1',
    '0',
    '1.5',
    '1e5',
    NaN,
    Infinity,
    -Infinity,
    undefined,
  ),
);

function assertCleanHttpUrlOrNull(value: string | null) {
  if (value === null) return;
  assert.equal(/[\u0000-\u001f\u007f]/.test(value), false, `control char in URL: ${value}`);
  const parsed = new URL(value);
  assert.ok(parsed.protocol === 'http:' || parsed.protocol === 'https:');
  assert.equal(parsed.username, '');
  assert.equal(parsed.password, '');
}

function randomizeCase(input: string, mask: number): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    out += (mask >> (i % 24)) & 1 ? ch.toUpperCase() : ch.toLowerCase();
  }
  return out;
}

// ============================================================================
// 1. Directory Builders & Strict Output Schemas
// ============================================================================

test('PBT [ac85d68, 85b8167, 6af212e, 99368f3] directory/results.ts: all 10 builders never throw on hostile JSON/surrogates, always satisfy .strict() schemas, sanitize URLs, and cap lists at 25', () => {
  const hostileRecordArb = fc.dictionary(
    fc.oneof(
      fc.constantFrom(
        'id',
        'name',
        'slug',
        'type',
        'is_publisher',
        'role',
        'profiles',
        'team_id',
        'website_url',
        'reference_number',
        'status',
        'created_at',
        'date_paid',
        'line_items',
        'order_items',
        'outlet',
        'includes',
        'articles',
        'live_url',
        'order_item',
        'records',
        'total_records',
        'total_pages',
        'current_page',
        'next_page',
        'previous_page',
        'count',
        'prefix',
        'email',
        'client_secret',
        'stripe_customer_id',
        'requirements',
        'logo_url',
      ),
      SAFE_SEG_ARB,
    ),
    HOSTILE_SCALAR_ARB,
    { maxKeys: 12 },
  );

  const hostileEnvelopeArb = fc.oneof(
    HOSTILE_SCALAR_ARB,
    fc.record({
      records: fc.array(fc.oneof(hostileRecordArb, HOSTILE_SCALAR_ARB), { minLength: 0, maxLength: 35 }),
      total_records: HOSTILE_SCALAR_ARB,
      total_pages: HOSTILE_SCALAR_ARB,
      current_page: HOSTILE_SCALAR_ARB,
      next_page: HOSTILE_SCALAR_ARB,
      previous_page: HOSTILE_SCALAR_ARB,
      secret_leak: fc.constant('MUST_NOT_LEAK'),
    }),
  );

  fc.assert(
    fc.property(
      hostileEnvelopeArb,
      hostileRecordArb,
      fc.option(fc.string({ maxLength: 24 }), { nil: null }),
      fc.oneof(SAFE_SEG_ARB, fc.constantFrom('', '.', '..', '...', 'a\uD800b', 'a/b?c#d')),
      fc.option(fc.oneof(SAFE_SEG_ARB, fc.constantFrom('', '.', '..', '\uD800')), { nil: undefined }),
      (envelope, singleRecord, accountName, teamSlug, profileId) => {
        // 1. get_user (OAuth & API token)
        const oauthUser = buildOAuthUserResult(
          {
            token: 'tok',
            extra: {
              sub: typeof singleRecord.id === 'string' ? singleRecord.id : 'user-1',
              email: 'private@example.com',
              first_name: singleRecord.name,
              last_name: singleRecord.role,
              client_secret: 'hidden',
            },
          },
          accountName,
        );
        assert.equal(DIRECTORY_RESULT_SCHEMAS.get_user.safeParse(oauthUser).success, true);
        assert.equal(Object.hasOwn(oauthUser, 'email'), false);
        if (accountName && accountName.trim().length > 0) {
          assert.equal(oauthUser.name, accountName.trim());
        }

        const apiUser = buildApiTokenUserResult(singleRecord);
        assert.equal(DIRECTORY_RESULT_SCHEMAS.get_user.safeParse(apiUser).success, true);

        // 2. list_teams
        const teams = buildListTeamsResult(envelope);
        assert.equal(DIRECTORY_RESULT_SCHEMAS.list_teams.safeParse(teams).success, true);
        assert.ok(teams.records.length <= 25);

        // 3. get_team
        const team = buildGetTeamResult(singleRecord);
        assert.equal(DIRECTORY_RESULT_SCHEMAS.get_team.safeParse(team).success, true);

        // 4. list_profiles
        const profiles = buildListProfilesResult(envelope);
        assert.equal(DIRECTORY_RESULT_SCHEMAS.list_profiles.safeParse(profiles).success, true);
        assert.ok(profiles.records.length <= 25);
        for (const p of profiles.records) assertCleanHttpUrlOrNull(p.website_url);

        // 5. list_profile_orders
        const orders = buildListProfileOrdersResult(envelope);
        assert.equal(DIRECTORY_RESULT_SCHEMAS.list_profile_orders.safeParse(orders).success, true);
        assert.ok(orders.records.length <= 25);
        for (const o of orders.records) {
          for (const li of o.line_items ?? []) {
            if (li.outlet) assertCleanHttpUrlOrNull(li.outlet.website_url);
          }
        }

        // 6. get_order
        const order = buildGetOrderResult(singleRecord);
        assert.equal(DIRECTORY_RESULT_SCHEMAS.get_order.safeParse(order).success, true);
        for (const li of order.line_items ?? []) {
          if (li.outlet) assertCleanHttpUrlOrNull(li.outlet.website_url);
        }

        // 7. list_campaigns
        const campaigns = buildListCampaignsResult(envelope);
        assert.equal(DIRECTORY_RESULT_SCHEMAS.list_campaigns.safeParse(campaigns).success, true);
        assert.ok(campaigns.records.length <= 25);
        for (const c of campaigns.records) {
          if (c.article_count === null) {
            assert.equal(c.published_count, null);
          } else {
            assert.ok(c.published_count !== null);
            assert.ok(c.published_count >= 0 && c.published_count <= c.article_count);
          }
        }

        // 8. get_campaign
        const campaign = buildGetCampaignResult(singleRecord);
        assert.equal(DIRECTORY_RESULT_SCHEMAS.get_campaign.safeParse(campaign).success, true);

        // 9. list_campaign_articles
        const articles = buildListCampaignArticlesResult(envelope, {
          teamSlug,
          campaignId: 'camp-1',
          profileId,
        });
        assert.equal(DIRECTORY_RESULT_SCHEMAS.list_campaign_articles.safeParse(articles).success, true);
        assert.ok(articles.records.length <= 25);
        for (const a of articles.records) {
          assertCleanHttpUrlOrNull(a.live_url);
          if (a.outlet) assertCleanHttpUrlOrNull(a.outlet.website_url);
        }

        // 10. get_campaign_article_status
        const statusSummary = buildGetCampaignArticleStatusResult(envelope);
        assert.equal(
          DIRECTORY_RESULT_SCHEMAS.get_campaign_article_status.safeParse(statusSummary).success,
          true,
        );
        for (const s of statusSummary.statuses) {
          assert.ok(Number.isSafeInteger(s.count) && s.count >= 1);
        }
      },
    ),
    { numRuns: 100 },
  );

  // Exact 8-segment article_page_url & decodeURIComponent round-trip invariant (85b8167, 6af212e)
  const appOrigin = new URL(getPresscartAppUrl()).origin;
  const segmentCandidateArb = fc.oneof(
    fc.string({ minLength: 0, maxLength: 20 }),
    fc.constantFrom('', '.', '..', '...', '../settings', 'a/b?x=1#y', '%2e%2e', 'a\uD800b', 'cafe@1:2'),
  );
  fc.assert(
    fc.property(
      segmentCandidateArb,
      fc.option(segmentCandidateArb, { nil: undefined }),
      segmentCandidateArb,
      fc.option(segmentCandidateArb, { nil: null }),
      (teamSlug, profileId, campaignId, articleId) => {
        const res = buildListCampaignArticlesResult(
          { records: [{ id: articleId, name: 'Test' }] },
          { teamSlug, profileId, campaignId },
        );
        const pageUrl = res.records[0]?.article_page_url ?? null;
        const hasLoneSurrogate = (s: string) =>
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
        const allSegments =
          profileId !== undefined && articleId !== null
            ? [teamSlug, profileId, campaignId, articleId]
            : null;
        const shouldBeNull =
          allSegments === null ||
          allSegments.some(seg => /^\.*$/.test(seg) || hasLoneSurrogate(seg));

        if (shouldBeNull) {
          assert.equal(pageUrl, null);
        } else {
          assert.ok(pageUrl !== null, `expected non-null URL for ${JSON.stringify(allSegments)}`);
          const parsed = new URL(pageUrl);
          assert.equal(parsed.origin, appOrigin);
          assert.equal(parsed.search, '');
          assert.equal(parsed.hash, '');
          const parts = parsed.pathname.split('/');
          assert.equal(parts.length, 8);
          assert.equal(parts[2], 'profiles');
          assert.equal(parts[4], 'campaigns');
          assert.equal(parts[6], 'articles');
          assert.equal(decodeURIComponent(parts[1]), teamSlug);
          assert.equal(decodeURIComponent(parts[3]), profileId);
          assert.equal(decodeURIComponent(parts[5]), campaignId);
          assert.equal(decodeURIComponent(parts[7]), articleId);
        }
      },
    ),
    { numRuns: 100 },
  );

  // Explicit 25-record cap verification across all 5 list builders
  fc.assert(
    fc.property(fc.integer({ min: 26, max: 45 }), count => {
      const records = Array.from({ length: count }, (_, idx) => ({
        id: `id-${idx}`,
        name: `Item ${idx}`,
        articles: [{ live_url: 'https://news.example.com/ok' }, { live_url: 'javascript:alert(1)' }],
      }));
      const envelope = { records, total_records: count };
      assert.equal(buildListTeamsResult(envelope).records.length, 25);
      assert.equal(buildListProfilesResult(envelope).records.length, 25);
      assert.equal(buildListProfileOrdersResult(envelope).records.length, 25);
      const camps = buildListCampaignsResult(envelope);
      assert.equal(camps.records.length, 25);
      assert.equal(camps.records[0]?.article_count, 2);
      assert.equal(camps.records[0]?.published_count, 1);
      assert.equal(
        buildListCampaignArticlesResult(envelope, { teamSlug: 'acme', campaignId: 'c1' }).records.length,
        25,
      );
    }),
    { numRuns: 30 },
  );
});

// ============================================================================
// 2. Directory Policy, Slug Validation, Error Formatting & get_order
// ============================================================================

test('PBT [645c818, 8441728] directory/tools/definition.ts: directoryTeamSlugSchema rejects dot-only, traversal, control, whitespace, and lone surrogates while accepting valid Unicode surrogate pairs', () => {
  const loneSurrogatePattern =
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  fc.assert(
    fc.property(
      fc.oneof(
        fc.string({ minLength: 0, maxLength: 140 }),
        fc.constantFrom(
          '',
          '   ',
          '.',
          '..',
          '...',
          ' .. ',
          '../admin',
          'a/b',
          'a\\b',
          'a?b=1',
          'a#frag',
          'a%2fb',
          'a&b=2',
          'a\u0000b',
          'a\u007fb',
          '\uD800',
          'a\uD800b',
          'a\uDC00b',
          '\uDC00\uD800',
          'studio-𠮷',
          'team\uD83D\uDE00',
          'acme.co',
          "o'reilly",
          'team~1',
          'x'.repeat(129),
        ),
      ),
      raw => {
        const parsed = directoryTeamSlugSchema.safeParse(raw);
        const trimmed = raw.trim();
        const expectedValid =
          trimmed.length >= 1 &&
          trimmed.length <= 128 &&
          !/[\s/\\?#%&=\u0000-\u001f\u007f]/.test(trimmed) &&
          !loneSurrogatePattern.test(trimmed) &&
          !/^\.+$/.test(trimmed);

        assert.equal(parsed.success, expectedValid, `slug=${JSON.stringify(raw)}`);
        if (parsed.success) {
          const resolved = new URL(teamRoute(parsed.data, '/orders/123'), 'https://api.presscart.test');
          assert.equal(resolved.pathname, `/teams/${encodeURIComponent(parsed.data)}/orders/123`);
        }
      },
    ),
    { numRuns: 100 },
  );

  for (const validUnicode of ['studio-𠮷', 'team\uD83D\uDE00']) {
    assert.equal(
      directoryTeamSlugSchema.safeParse(validUnicode).success,
      true,
      `must accept valid surrogate pair ${JSON.stringify(validUnicode)}`,
    );
  }
  for (const loneSurrogate of ['\uD800', 'a\uD800b', 'a\uDC00b', '\uDC00\uD800']) {
    assert.equal(
      directoryTeamSlugSchema.safeParse(loneSurrogate).success,
      false,
      `must reject lone surrogate ${JSON.stringify(loneSurrogate)}`,
    );
  }
});

test('PBT [5aeb180] directory/tools/index.ts: formatDirectoryToolError never leaks statusText, bodies, or non-400/409 messages', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: -50, max: 999 }),
      fc.string({ unit: fc.constantFrom(...ALPHA_NUM), minLength: 8, maxLength: 16 }),
      fc.string({ unit: fc.constantFrom(...ALPHA_NUM), minLength: 8, maxLength: 16 }),
      (status, msgCanary, bodyCanary) => {
        const err = new PresscartApiError(`SECRET_MSG_${msgCanary}`, status, { leak: bodyCanary });
        const formatted = formatDirectoryToolError(err);

        assert.equal(formatted.includes(bodyCanary), false);
        if (status === 401 || status === 403) {
          assert.equal(formatted, 'Unauthorized');
        } else if (status === 404) {
          assert.equal(formatted, 'Presscart API resource not found');
        } else if (status === 504) {
          assert.equal(formatted, 'Presscart API request timed out');
        } else if (status >= 500) {
          assert.equal(formatted, 'Presscart API is unavailable');
        } else if (status === 400 || status === 409) {
          assert.equal(formatted, err.message);
        } else if (status >= 400 && status < 500) {
          assert.equal(formatted, `Presscart API rejected the request (${status})`);
          assert.equal(formatted.includes(msgCanary), false);
        } else {
          assert.equal(formatted, 'Internal server error');
          assert.equal(formatted.includes(msgCanary), false);
        }

        // Plain Error and non-Error redaction
        const plain = formatDirectoryToolError(new Error(`INTERNAL_${msgCanary}`));
        assert.equal(plain, 'Internal server error');
        assert.equal(plain.includes(msgCanary), false);

        const missingCred = formatDirectoryToolError(new MissingSessionCredentialError());
        assert.equal(missingCred, 'Unauthorized');
        const spoofedPrefix = formatDirectoryToolError(
          new Error('No Presscart API credential is bound to the MCP session. extra details'),
        );
        assert.equal(spoofedPrefix, 'Internal server error');
        assert.equal(spoofedPrefix.includes('extra details'), false);
      },
    ),
    { numRuns: 100 },
  );
});

test('PBT [87f8169, b41254b] directory policy, coverage & get_order: rejects unknown/duplicate profiles & tool defs, and get_order requests outlet data while stripping extra fields', async () => {
  // parseEnabledDirectoryProfiles
  fc.assert(
    fc.property(
      fc.array(
        fc.oneof(
          fc.constantFrom(...DIRECTORY_PROFILE_IDS),
          fc.constantFrom('', '   ', 'unknown', 'OPENAI', 'claude', 'anthropic'),
        ),
        { maxLength: 6 },
      ),
      entries => {
        const raw = entries.map(e => ` ${e} `).join(',');
        const nonEmpty = entries.map(e => e.trim()).filter(e => e.length > 0);
        const allKnown = nonEmpty.every(id => (DIRECTORY_PROFILE_IDS as readonly string[]).includes(id));
        const allUnique = new Set(nonEmpty).size === nonEmpty.length;

        if (allKnown && allUnique) {
          const parsed = parseEnabledDirectoryProfiles(raw);
          assert.deepEqual(
            parsed.map(p => p.id),
            nonEmpty,
          );
        } else {
          assert.throws(() => parseEnabledDirectoryProfiles(raw));
        }
      },
    ),
    { numRuns: 100 },
  );

  // assertDirectoryToolCoverage catches duplicates (even unreferenced) and missing defs
  const allDefs = [...DIRECTORY_TOOL_DEFINITIONS.values()];
  fc.assert(
    fc.property(
      fc.subarray([...allDefs], { minLength: 1 }),
      fc.boolean(),
      fc.boolean(),
      (subsetDefs, duplicateExtra, dropOneReferenced) => {
        const profileTools: DirectoryToolName[] = subsetDefs.map(d => d.name);
        const testProfile: DirectoryProfile = {
          id: 'openai',
          path: '/mcp/openai',
          tools: profileTools,
        };

        let defs = [...subsetDefs];
        if (dropOneReferenced) {
          defs = defs.slice(1);
        }
        if (duplicateExtra) {
          // Pick a definition (possibly unreferenced by testProfile) and duplicate it
          const unreferenced = allDefs.find(d => !profileTools.includes(d.name)) ?? subsetDefs[0];
          defs.push(unreferenced, unreferenced);
        }

        const shouldPass = !dropOneReferenced && !duplicateExtra;
        if (shouldPass) {
          assert.doesNotThrow(() => assertDirectoryToolCoverage([testProfile], defs));
        } else {
          assert.throws(() => assertDirectoryToolCoverage([testProfile], defs));
        }
      },
    ),
    { numRuns: 60 },
  );

  // b41254b: directory get_order always sends include_outlets_data=true and strips extra outlet fields
  const originalFetch = globalThis.fetch;
  try {
    await fc.assert(
      fc.asyncProperty(SAFE_SEG_ARB, fc.uuid(), fc.string({ maxLength: 20 }), async (slug, orderId, secretNote) => {
        let capturedUrl: URL | undefined;
        globalThis.fetch = (async input => {
          capturedUrl = new URL(String(input));
          return new Response(
            JSON.stringify({
              id: orderId,
              reference_number: 'ORD12345',
              status: 'paid',
              line_items: [
                {
                  id: 'li-1',
                  name: 'Feature',
                  outlet: {
                    name: 'Daily News',
                    website_url: 'https://daily.example.com',
                    requirements: `SECRET_REQ_${secretNote}`,
                    logo: 'https://signed.s3.example/logo.png',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        const result = await getOrderTool.handler(
          { team_slug: slug, order_id: orderId },
          { authInfo: { token: 'tok', extra: { source: 'mcp', oauth_grant_id: 'grant-1' } } },
          {},
        );
        assert.ok(capturedUrl);
        assert.equal(capturedUrl.searchParams.get('include_outlets_data'), 'true');
        const parsed = DIRECTORY_RESULT_SCHEMAS.get_order.safeParse(result);
        assert.equal(parsed.success, true);
        const serialized = JSON.stringify(result);
        assert.equal(serialized.includes('requirements'), false);
        assert.equal(serialized.includes('signed.s3.example'), false);
      }),
      { numRuns: 25 },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ============================================================================
// 3. OAuth Protocol, Session Auth, Router, Verifier, Route Errors & Server Card
// ============================================================================

test('PBT [da1fc4c, 699f1a0, 90de3bb, 02a3550, ea2e231, e4f1de1, 079a815] oauth-protocol.ts & oauth-http.ts: scope, metadata, redirect URI, DCR UTF-8/app_type/consistency, token response, session identity, audiences', () => {
  // parseFacadeScope: exact 2-token set {'profile', 'offline_access'}
  fc.assert(
    fc.property(
      fc.oneof(
        fc.constant(undefined),
        fc.array(
          fc.constantFrom('profile', 'offline_access', 'openid', 'email', 'PROFILE', 'admin'),
          { minLength: 0, maxLength: 4 },
        ).map(tokens => tokens.join(' ')),
      ),
      scope => {
        if (scope === undefined) {
          assert.deepEqual(parseFacadeScope(scope), {
            facade: 'profile offline_access',
            upstream: 'profile',
          });
          return;
        }
        const parts = scope.trim().split(/\s+/).filter(Boolean);
        const expectedOk =
          parts.length === 2 && new Set(parts).size === 2 && parts.includes('profile') && parts.includes('offline_access');
        if (expectedOk) {
          assert.deepEqual(parseFacadeScope(scope), {
            facade: 'profile offline_access',
            upstream: 'profile',
          });
        } else {
          assert.throws(() => parseFacadeScope(scope), OAuthProtocolError);
        }
      },
    ),
    { numRuns: 100 },
  );

  // 079a815: protected resource & AS metadata NEVER advertise openid
  fc.assert(
    fc.property(VALID_HTTPS_URL_ARB, VALID_HTTPS_URL_ARB, fc.boolean(), (resUrl, asUrl, translatorEnabled) => {
      const prm = createProtectedResourceMetadata({
        resource: new URL(resUrl),
        authorizationServer: new URL(asUrl),
        translatorEnabled,
      });
      assert.equal(prm.scopes_supported.includes('openid'), false);
      assert.deepEqual(
        prm.scopes_supported,
        translatorEnabled ? ['profile', 'offline_access'] : ['profile'],
      );

      const asm = createAuthorizationServerMetadata(new URL(asUrl));
      assert.equal(asm.scopes_supported.includes('openid'), false);
    }),
    { numRuns: 60 },
  );

  // 90de3bb & 02a3550: parseRedirectUri, validateUpstreamIssuer, validatePublicOAuthUrl
  fc.assert(
    fc.property(
      fc.oneof(
        VALID_HTTPS_URL_ARB,
        fc.integer({ min: 1, max: 254 }).map(o => `http://127.0.0.${o}:8787/cb`),
        fc.constantFrom('http://localhost:3000/callback', 'http://[::1]:4000/cb'),
      ),
      validUri => {
        assert.equal(parseRedirectUri(validUri), validUri);
        assert.doesNotThrow(() => validateUpstreamIssuer(new URL(validUri)));
        assert.doesNotThrow(() => validatePublicOAuthUrl(new URL(validUri), 'MCP_SERVER_URL'));
      },
    ),
    { numRuns: 60 },
  );

  for (const invalidRedirect of [
    'http://evil.example/cb',
    'http://127.0.0.1.evil.example/cb',
    'http://2130706433/cb', // obfuscated integer IPv4 loopback
    'http://0x7f000001/cb', // hex IPv4 loopback
    'http://127.1/cb', // short IPv4 loopback
    'http://0177.0.0.1/cb', // octal IPv4 loopback
    'http://0.0.0.0/cb',
    'http://128.0.0.1/cb',
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'myapp://callback',
    'https://user:pass@client.example/cb',
    'https://user@client.example/cb',
    'https://client.example/cb#frag',
    'https://client.example/cb#',
    ' https://client.example/cb',
    'https://client.example/cb ',
    'https://client.example/cb\r\n',
    'http://localhost\\@evil.example/cb',
  ]) {
    assert.throws(() => parseRedirectUri(invalidRedirect), OAuthProtocolError, invalidRedirect);
  }
  assert.throws(() => validateUpstreamIssuer(new URL('http://supabase.example.com/auth/v1')));
  assert.throws(() => validatePublicOAuthUrl(new URL('http://mcp.example.com/mcp'), 'MCP_OAUTH_AUDIENCE'));

  // ea2e231 & e4f1de1: translateRegistrationRequest UTF-8 byte limits, hostile URIs, application_type stripping
  fc.assert(
    fc.property(
      fc.integer({ min: 340, max: 345 }), // 341 * 3 = 1023 <= 1024; 342 * 3 = 1026 > 1024 (UTF-8 vs UTF-16 length!)
      fc.constantFrom('native', 'web', undefined, 'desktop', ''),
      (cjkCount, appType) => {
        const cjkName = '漢'.repeat(cjkCount); // 3 UTF-8 bytes each, JS .length === cjkCount (< 1024!)
        const byteLen = Buffer.byteLength(cjkName, 'utf8');
        const req: Record<string, unknown> = {
          redirect_uris: ['https://client.example/cb'],
          client_name: cjkName,
          ...(appType === undefined ? {} : { application_type: appType }),
        };
        const validAppType = appType === undefined || appType === 'native' || appType === 'web';
        if (byteLen <= 1024 && validAppType) {
          const translated = translateRegistrationRequest(req);
          assert.equal(translated.facade.application_type, appType);
          assert.equal('application_type' in translated.upstream, false);
          assert.equal(translated.upstream.scope, 'profile');
          assert.equal(translated.facade.scope, 'profile offline_access');
        } else {
          assert.throws(() => translateRegistrationRequest(req), OAuthProtocolError);
        }
      },
    ),
    { numRuns: 50 },
  );

  for (const hostileMetaUri of [
    'javascript:alert(1)',
    'data:text/html,x',
    'file:///etc/passwd',
    'http://remote.example/logo.png',
    'https://u:p@client.example/logo.png',
    `https://client.example/${'é'.repeat(1025)}`, // > 2048 UTF-8 bytes
  ]) {
    assert.throws(
      () =>
        translateRegistrationRequest({
          redirect_uris: ['https://client.example/cb'],
          client_uri: hostileMetaUri,
        }),
      OAuthProtocolError,
    );
    assert.throws(
      () =>
        translateRegistrationRequest({
          redirect_uris: ['https://client.example/cb'],
          logo_uri: hostileMetaUri,
        }),
      OAuthProtocolError,
    );
  }

  // da1fc4c & 699f1a0: translateRegistrationResponse consistency & stripping internal Supabase fields
  fc.assert(
    fc.property(
      fc.constantFrom('none', 'client_secret_basic', 'client_secret_post'),
      fc.constantFrom('public', 'confidential'),
      fc.boolean(),
      fc.uuid(),
      (authMethod, clientType, hasSecret, clientId) => {
        const request = {
          redirect_uris: ['https://client.example/cb'],
          token_endpoint_auth_method: authMethod,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        };
        const upstream = {
          ...request,
          client_id: clientId,
          ...(hasSecret ? { client_secret: 'secret-value-123' } : {}),
          client_type: clientType,
          registration_type: 'dynamic',
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          scope: 'profile',
        };
        const consistent =
          authMethod === 'none'
            ? !hasSecret && clientType === 'public'
            : hasSecret && clientType === 'confidential';
        if (consistent) {
          const translated = translateRegistrationResponse({ request, upstream });
          assert.equal(translated.scope, 'profile offline_access');
          for (const internalKey of ['client_type', 'registration_type', 'created_at', 'updated_at']) {
            assert.equal(internalKey in translated, false);
          }
        } else {
          assert.throws(() => translateRegistrationResponse({ request, upstream }), OAuthProtocolError);
        }
      },
    ),
    { numRuns: 60 },
  );

  // 699f1a0: translateTokenResponse enforces refresh_token on authorization_code and rejects openid/extra fields
  fc.assert(
    fc.property(
      fc.constantFrom('authorization_code', 'refresh_token'),
      fc.boolean(),
      fc.constantFrom(undefined, 'profile', 'openid', 'profile openid'),
      fc.boolean(),
      (grantType, hasRefresh, scope, hasExtraIdToken) => {
        const upstream: Record<string, unknown> = {
          access_token: 'acc-123',
          token_type: 'Bearer',
          expires_in: 3600,
          ...(hasRefresh ? { refresh_token: 'ref-456' } : {}),
          ...(scope === undefined ? {} : { scope }),
          ...(hasExtraIdToken ? { id_token: 'forbidden.jwt.token' } : {}),
        };
        const shouldSucceed =
          !hasExtraIdToken &&
          (scope === undefined || scope === 'profile') &&
          (grantType === 'refresh_token' || hasRefresh);
        if (shouldSucceed) {
          const res = translateTokenResponse({ grantType, upstream });
          assert.equal(res.scope, 'profile offline_access');
        } else {
          assert.throws(() => translateTokenResponse({ grantType, upstream }), OAuthProtocolError);
        }
      },
    ),
    { numRuns: 60 },
  );

  // 699f1a0: validateOAuthSessionAuth exact non-empty triple
  const claimValArb = fc.oneof(
    fc.constantFrom('a', 'b', ''),
    fc.constant(undefined),
  );
  fc.assert(
    fc.property(
      fc.tuple(claimValArb, claimValArb, claimValArb),
      fc.tuple(claimValArb, claimValArb, claimValArb),
      ([sClient, sSub, sGrant], [rClient, rSub, rGrant]) => {
        const sessionAuth: AuthInfo = {
          token: 't1',
          clientId: sClient ?? '',
          scopes: [],
          extra: { sub: sSub, oauth_grant_id: sGrant },
        };
        const requestAuth: AuthInfo = {
          token: 't2',
          clientId: rClient ?? '',
          scopes: [],
          extra: { sub: rSub, oauth_grant_id: rGrant },
        };
        const bothComplete =
          Boolean(sClient) && Boolean(sSub) && Boolean(sGrant) &&
          Boolean(rClient) && Boolean(rSub) && Boolean(rGrant);
        const match = bothComplete && sClient === rClient && sSub === rSub && sGrant === rGrant;

        if (match) {
          assert.equal(validateOAuthSessionAuth(sessionAuth, requestAuth), requestAuth);
        } else {
          assert.throws(() => validateOAuthSessionAuth(sessionAuth, requestAuth), OAuthSessionAuthError);
        }
      },
    ),
    { numRuns: 100 },
  );

  // 699f1a0: resolveOAuthAudiences rejects mismatched or duplicate legacy audience
  fc.assert(
    fc.property(HOST_LABEL_ARB, HOST_LABEL_ARB, (hostA, hostB) => {
      const serverUrl = new URL(`https://${hostA}.presscart.example/mcp`);
      const resource = new URL(`https://${hostA}.presscart.example/mcp`);
      // Valid distinct legacy origin audience
      const resolved = resolveOAuthAudiences({
        resource,
        serverUrl,
        legacyAudience: new URL(`https://${hostA}.presscart.example`),
      });
      assert.equal(resolved.length, 2);

      // Duplicate (equals resource) must throw
      assert.throws(() =>
        resolveOAuthAudiences({
          resource,
          serverUrl,
          legacyAudience: new URL(resource.href),
        }),
      );

      // Mismatched origin must throw
      if (hostA !== hostB) {
        assert.throws(() =>
          resolveOAuthAudiences({
            resource,
            serverUrl,
            legacyAudience: new URL(`https://${hostB}.presscart.example`),
          }),
        );
      }
    }),
    { numRuns: 50 },
  );
});

test('PBT [0d68758, 4e6c2aa] oauth-router.ts: prompt validation rejects duplicates/none-combos and Supabase token errors map deterministically with zero upstream leak', async () => {
  const originalConsoleError = console.error;
  const originalConsoleWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};

  let fakeNow = Date.now();
  let upstreamTokenResponder: () => Response = () =>
    new Response(JSON.stringify({ code: 400, error_code: 'session_expired', msg: 'secret' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });

  const oauthRouter = createOAuthRouter({
    resources: [new URL('https://mcp.presscart.test/mcp')],
    authorizationServer: new URL('https://mcp.presscart.test'),
    upstreamIssuer: new URL('https://auth.presscart.test/auth/v1'),
    translatorEnabled: true,
    upstreamTimeoutMs: 2_000,
    now: () => fakeNow,
    fetchImpl: (async () => upstreamTokenResponder()) as typeof fetch,
  });
  const app = new Hono();
  app.all('*', async (c, next) => (await oauthRouter.handle(c.req.raw)) ?? next());
  const server = await listenOnLoopback(app);

  try {
    // 0d68758: prompt validation on GET /oauth/authorize
    const promptTokenArb = fc.constantFrom('none', 'login', 'consent', 'select_account', 'unknown', '');
    await fc.assert(
      fc.asyncProperty(fc.array(promptTokenArb, { minLength: 1, maxLength: 3 }), async tokens => {
        fakeNow += 61_000;
        const prompt = tokens.join(' ');
        const validSet = new Set(['none', 'login', 'consent', 'select_account']);
        const unique = new Set(tokens);
        const expectedValid =
          unique.size === tokens.length &&
          !(unique.has('none') && tokens.length > 1) &&
          tokens.every(t => validSet.has(t));

        const params = new URLSearchParams({
          response_type: 'code',
          client_id: 'client-1',
          redirect_uri: 'https://client.example/cb',
          code_challenge: 'a'.repeat(43),
          code_challenge_method: 'S256',
          prompt,
        });
        const res = await fetch(`${server.base}/oauth/authorize?${params.toString()}`, {
          redirect: 'manual',
        });

        if (expectedValid) {
          assert.equal(res.status, 302, `expected 302 for prompt=${JSON.stringify(prompt)}`);
          const loc = new URL(res.headers.get('location') ?? '');
          assert.equal(loc.searchParams.get('prompt'), prompt);
        } else {
          assert.equal(res.status, 400, `expected 400 for prompt=${JSON.stringify(prompt)}`);
          const body = (await res.json()) as { error?: string };
          assert.equal(body.error, 'invalid_request');
        }
      }),
      { numRuns: 30 },
    );

    // 4e6c2aa: Supabase native token error mapping + zero leak
    const retryableCodes = new Set([
      'hook_timeout',
      'hook_timeout_after_retry',
      'conflict',
      'over_request_rate_limit',
    ]);
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 400, max: 499 }),
        fc.oneof(
          fc.constantFrom(
            'hook_timeout',
            'hook_timeout_after_retry',
            'conflict',
            'over_request_rate_limit',
            'invalid_credentials',
            'session_expired',
            'refresh_token_already_used',
            'refresh_token_not_found',
          ),
          SAFE_SEG_ARB.map(s => `custom_${s}`),
        ),
        fc.constantFrom('refresh_token', 'authorization_code'),
        fc.boolean(),
        fc.string({ unit: fc.constantFrom(...ALPHA_NUM), minLength: 10, maxLength: 16 }),
        async (upstreamStatus, errorCode, grantType, useBasicAuth, secretCanary) => {
          fakeNow += 61_000;
          upstreamTokenResponder = () =>
            new Response(
              JSON.stringify({
                code: upstreamStatus,
                error_code: errorCode,
                msg: `INTERNAL_UPSTREAM_MSG_${secretCanary}`,
                error_id: `ERRID_${secretCanary}`,
              }),
              {
                status: upstreamStatus,
                headers: {
                  'content-type': 'application/json',
                  'x-sb-error-code': `SBHDR_${secretCanary}`,
                },
              },
            );

          const form = new URLSearchParams({ grant_type: grantType });
          if (grantType === 'refresh_token') {
            form.set('refresh_token', 'rt-123');
          } else {
            form.set('code', 'code-123');
            form.set('code_verifier', 'v'.repeat(43));
            form.set('redirect_uri', 'https://client.example/cb');
          }
          const headers: Record<string, string> = {
            'content-type': 'application/x-www-form-urlencoded',
          };
          if (useBasicAuth) {
            headers.authorization = `Basic ${Buffer.from('client-1:secret-1').toString('base64')}`;
          } else {
            form.set('client_id', 'client-1');
          }

          const res = await fetch(`${server.base}/oauth/token`, {
            method: 'POST',
            headers,
            body: form.toString(),
          });
          const text = await res.text();
          const body = JSON.parse(text) as { error: string; error_description?: string };

          // Zero leak of upstream msg, error_code, error_id, or x-sb-error-code
          assert.equal(text.includes(secretCanary), false);
          assert.equal(text.includes(errorCode), false);
          assert.equal(res.headers.get('x-sb-error-code'), null);

          if (retryableCodes.has(errorCode)) {
            assert.equal(res.status, 503);
            assert.equal(body.error, 'temporarily_unavailable');
          } else if (errorCode === 'invalid_credentials') {
            assert.equal(res.status, 401);
            assert.equal(body.error, 'invalid_client');
            assert.equal(
              res.headers.get('www-authenticate'),
              useBasicAuth ? 'Basic realm="oauth/token"' : null,
            );
          } else {
            assert.equal(res.status, 400);
            assert.equal(body.error, 'invalid_grant');
          }
        },
      ),
      { numRuns: 30 },
    );
  } finally {
    await server.close();
    console.error = originalConsoleError;
    console.warn = originalConsoleWarn;
  }
});

test('PBT [d2d70e7, cd185c6] supabase-oauth.ts: verifier reports configured resource, rejects missing exp/wrong aud/iss/claims, and tolerates arbitrary user_metadata', async () => {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'pbt-key', alg: 'ES256', use: 'sig' };
  const jwksServer: Server = createServer((req, res) => {
    if (req.url !== '/.well-known/jwks.json') {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  const issuerUrl = new URL(`http://127.0.0.1:${await listenOnLoopbackPort(jwksServer)}`);
  const issuerStr = issuerUrl.href.replace(/\/$/, '');
  const sharedJwks = createSupabaseJwkSet(issuerUrl);
  const canonicalResource = new URL('https://mcp.presscart.test/mcp');
  const legacyAudience = new URL('https://mcp.presscart.test');
  const verifier = new SupabaseOAuthVerifier({
    issuerUrl,
    audiences: [canonicalResource, legacyAudience],
    resource: canonicalResource,
    jwks: sharedJwks,
  });

  try {
    // Valid tokens matching either audience always report configured resource & tolerate arbitrary user_metadata
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(canonicalResource.href, legacyAudience.href.replace(/\/$/, '')),
        fc.oneof(
          fc.jsonValue(),
          fc.record({
            first_name: fc.oneof(fc.string({ maxLength: 16 }), fc.integer(), fc.constant(null)),
            last_name: fc.oneof(fc.string({ maxLength: 16 }), fc.boolean(), fc.constant(null)),
          }),
        ),
        fc.constantFrom('profile', 'profile   offline_access', '  ', ''),
        async (aud, userMetadata, scope) => {
          const jwt = await new SignJWT({
            client_id: 'client-pbt',
            grant_id: '22222222-2222-4222-8222-222222222222',
            scope,
            user_metadata: userMetadata,
          })
            .setProtectedHeader({ alg: 'ES256', kid: 'pbt-key' })
            .setIssuer(issuerStr)
            .setSubject('11111111-1111-4111-8111-111111111111')
            .setAudience(aud)
            .setExpirationTime('5m')
            .sign(privateKey);

          const auth = await verifier.verifyAccessToken(jwt);
          assert.equal(auth.resource?.href, canonicalResource.href);

          const metaObj =
            userMetadata !== null && typeof userMetadata === 'object' && !Array.isArray(userMetadata)
              ? (userMetadata as Record<string, unknown>)
              : null;
          const expectedFirst =
            typeof metaObj?.first_name === 'string' && metaObj.first_name.length > 0
              ? metaObj.first_name
              : undefined;
          const expectedLast =
            typeof metaObj?.last_name === 'string' && metaObj.last_name.length > 0
              ? metaObj.last_name
              : undefined;
          assert.equal(auth.extra?.first_name, expectedFirst);
          assert.equal(auth.extra?.last_name, expectedLast);
        },
      ),
      { numRuns: 25 },
    );

    // Invalid tokens (missing exp, wrong aud, wrong iss, missing required claims) ALWAYS reject
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('missing_exp', 'wrong_aud', 'wrong_iss', 'missing_client', 'missing_grant', 'missing_sub'),
        async defect => {
          const claims: Record<string, unknown> = {
            ...(defect === 'missing_client' ? {} : { client_id: 'client-pbt' }),
            ...(defect === 'missing_grant' ? {} : { grant_id: '22222222-2222-4222-8222-222222222222' }),
          };
          const builder = new SignJWT(claims)
            .setProtectedHeader({ alg: 'ES256', kid: 'pbt-key' })
            .setIssuer(defect === 'wrong_iss' ? 'https://evil.issuer.example' : issuerStr)
            .setAudience(defect === 'wrong_aud' ? 'https://other.audience.example/mcp' : canonicalResource.href);
          if (defect !== 'missing_sub') builder.setSubject('11111111-1111-4111-8111-111111111111');
          if (defect !== 'missing_exp') builder.setExpirationTime('5m');

          const jwt = await builder.sign(privateKey);
          await assert.rejects(() => verifier.verifyAccessToken(jwt));
        },
      ),
      { numRuns: 24 },
    );
  } finally {
    await closeServer(jwksServer);
  }
});

test('PBT [441264c, 699f1a0, 70704f1] http-route-errors.ts: total JSON-RPC 2.0 mapping across all error classes with escaped WWW-Authenticate and zero secret leak', async () => {
  let currentError: unknown = new Error('init');
  const handleError = createHttpRouteErrorHandler({
    resourceMetadataUrl: 'https://mcp.presscart.test/.well-known/oauth-protected-resource/mcp',
    logRouteError() {
      // Silent in PBT
    },
  });
  const app = new Hono();
  app.get('/err', c => handleError(c.req.raw, currentError));
  const server = await listenOnLoopback(app);

  try {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          'http_error',
          'too_large',
          'parse_failed',
          'oauth_session',
          'api_auth',
          'api_other',
          'unknown_error',
          'non_error',
        ),
        fc.string({ unit: fc.constantFrom(...ALPHA_NUM), minLength: 8, maxLength: 14 }),
        fc.constantFrom('plain', 'with "quote" and \\slash\r\ninjected'),
        async (kind, canary, oauthMsgSuffix) => {
          if (kind === 'http_error') {
            currentError = new HttpError(403, `Public ${canary}`);
          } else if (kind === 'too_large') {
            currentError = Object.assign(new Error(`too big ${canary}`), { type: 'entity.too.large' });
          } else if (kind === 'parse_failed') {
            currentError = Object.assign(new SyntaxError(`bad json ${canary}`), {
              type: 'entity.parse.failed',
              status: 400,
            });
          } else if (kind === 'oauth_session') {
            currentError = new OAuthSessionAuthError(`Session ${canary} ${oauthMsgSuffix}`);
          } else if (kind === 'api_auth') {
            currentError = new PresscartApiError(`api secret ${canary}`, 403, { leak: canary });
          } else if (kind === 'api_other') {
            currentError = new PresscartApiError(`api secret ${canary}`, 502, { leak: canary });
          } else if (kind === 'unknown_error') {
            currentError = new Error(`DB_PASSWORD_${canary}`);
          } else {
            currentError = { secret: canary };
          }

          const res = await fetch(`${server.base}/err`);
          const body = (await res.json()) as {
            jsonrpc: string;
            error: { code: number; message: string };
            id: null;
          };
          assert.equal(body.jsonrpc, '2.0');
          assert.equal(body.id, null);

          if (kind === 'http_error') {
            assert.equal(res.status, 403);
            assert.equal(body.error.code, -32000);
            assert.equal(body.error.message, `Public ${canary}`);
          } else if (kind === 'too_large') {
            assert.equal(res.status, 413);
            assert.equal(body.error.code, -32000);
            assert.equal(body.error.message.includes(canary), false);
            assert.match(body.error.message, /100 KB/);
          } else if (kind === 'parse_failed') {
            assert.equal(res.status, 400);
            assert.equal(body.error.code, -32700);
            assert.equal(body.error.message, 'Invalid JSON request body');
          } else if (kind === 'oauth_session') {
            assert.equal(res.status, 401);
            assert.equal(body.error.code, -32000);
            const wwwAuth = res.headers.get('www-authenticate') ?? '';
            assert.ok(wwwAuth.startsWith('Bearer error="invalid_token"'));
            assert.equal(/[\u0000-\u001f\u007f]/.test(wwwAuth), false);
          } else if (kind === 'api_auth') {
            assert.equal(res.status, 401);
            assert.equal(body.error.message, 'Unauthorized');
            assert.equal(body.error.message.includes(canary), false);
          } else if (kind === 'api_other') {
            assert.equal(res.status, 500);
            assert.equal(body.error.message, 'Presscart API is unavailable');
            assert.equal(body.error.message.includes(canary), false);
          } else {
            assert.equal(res.status, 500);
            assert.equal(body.error.code, -32000);
            assert.equal(body.error.message, 'Internal server error');
            assert.equal(body.error.message.includes(canary), false);
          }
        },
      ),
      { numRuns: 32 },
    );
  } finally {
    await server.close();
  }
});

test('PBT [server-card] server-card.ts: weak and strong ETag If-None-Match return 304 while mismatched or lowercase w/ return 200', async () => {
  const app = new Hono();
  const handler = createServerCardHandler(new URL('https://mcp.presscart.test/mcp'));
  app.get(`/mcp${SERVER_CARD_PATH_SUFFIX}`, c => handler(c.req.raw));
  const server = await listenOnLoopback(app);

  try {
    const initial = await fetch(`${server.base}/mcp${SERVER_CARD_PATH_SUFFIX}`);
    assert.equal(initial.status, 200);
    const etag = initial.headers.get('etag');
    assert.ok(etag);

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.string({ unit: fc.constantFrom(...ALPHA_NUM), minLength: 3, maxLength: 8 }).map(t => `"${t}"`),
          { maxLength: 3 },
        ),
        fc.constantFrom('strong', 'weak', 'star', 'lowercase_w', 'miss'),
        async (otherTags, mode) => {
          let headerValue: string;
          if (mode === 'strong') headerValue = [...otherTags, etag].join(', ');
          else if (mode === 'weak') headerValue = [...otherTags, `W/${etag}`].join(', ');
          else if (mode === 'star') headerValue = '*';
          else if (mode === 'lowercase_w') headerValue = `w/${etag}`;
          else headerValue = otherTags.length > 0 ? otherTags.join(', ') : '"non-matching-etag"';

          const res = await fetch(`${server.base}/mcp${SERVER_CARD_PATH_SUFFIX}`, {
            headers: { 'if-none-match': headerValue },
          });
          const expectedStatus = mode === 'strong' || mode === 'weak' || mode === 'star' ? 304 : 200;
          assert.equal(res.status, expectedStatus, `header=${headerValue}`);
        },
      ),
      { numRuns: 25 },
    );
  } finally {
    await server.close();
  }
});

// ============================================================================
// 4. Cloudflare Forwarding (cloudflare/forwarding.ts)
// ============================================================================

test('PBT [d599997] cloudflare/forwarding.ts: strips all 10 spoofable headers in any casing, owns forwarding headers, permutation-invariant SHA-256 fingerprint, container URL & env', async () => {
  const spoofableHeaders = [
    'x-forwarded-for',
    'forwarded',
    'x-forwarded-port',
    'x-forwarded-prefix',
    'x-forwarded-ssl',
    'x-forwarded-server',
    'x-real-ip',
    'true-client-ip',
    'x-original-forwarded-for',
    'x-original-host',
  ] as const;

  const headerValArb = fc.string({
    unit: fc.constantFrom(...ALPHA_NUM, '.', '-', '_', ':'),
    minLength: 1,
    maxLength: 20,
  });

  // getForwardedHeaders
  fc.assert(
    fc.property(
      HOST_LABEL_ARB,
      fc.integer({ min: 0, max: 0xffffff }),
      headerValArb,
      fc.option(
        fc.tuple(fc.integer({ min: 1, max: 223 }), fc.integer({ min: 0, max: 255 })).map(
          ([a, b]) => `${a}.10.20.${b}`,
        ),
        { nil: undefined },
      ),
      headerValArb,
      (hostLabel, caseMask, spoofVal, cfIp, benignVal) => {
        const publicUrl = `https://${hostLabel}.presscart.example:8443/mcp`;
        const incoming = new Headers();
        for (const h of spoofableHeaders) {
          incoming.set(randomizeCase(h, caseMask), `SPOOF_${spoofVal}`);
        }
        incoming.set(randomizeCase('x-forwarded-proto', caseMask), 'http');
        incoming.set(randomizeCase('x-forwarded-host', caseMask), 'evil.attacker.example');
        incoming.set('x-custom-safe', benignVal);
        if (cfIp !== undefined) {
          incoming.set(randomizeCase('cf-connecting-ip', caseMask), cfIp);
        }

        const beforeEntries = [...incoming.entries()];
        const forwarded = getForwardedHeaders(publicUrl, incoming);

        // Non-mutation of incoming Headers
        assert.deepEqual([...incoming.entries()], beforeEntries);

        // Spoofable headers stripped (except x-forwarded-for which must equal cf-connecting-ip iff present)
        for (const h of spoofableHeaders) {
          if (h === 'x-forwarded-for') {
            assert.equal(forwarded.get('x-forwarded-for'), cfIp ?? null);
          } else {
            assert.equal(forwarded.get(h), null, `spoofed header survived: ${h}`);
          }
        }

        // Owned forwarding headers
        assert.equal(forwarded.get('x-forwarded-proto'), 'https');
        assert.equal(forwarded.get('x-forwarded-host'), `${hostLabel}.presscart.example:8443`);
        assert.equal(forwarded.get('x-custom-safe'), benignVal);
      },
    ),
    { numRuns: 100 },
  );

  // getEnvironmentFingerprint permutation-invariance & SHA-256 hex format
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.tuple(SAFE_SEG_ARB, fc.string({ maxLength: 24 })), { minLength: 1, maxLength: 10 }),
      async pairs => {
        const uniqueMap = new Map<string, string>(pairs);
        const entries = [...uniqueMap.entries()];
        const forwardObj = Object.fromEntries(entries);
        const reverseObj = Object.fromEntries([...entries].reverse());
        const sortedObj = Object.fromEntries([...entries].sort(([a], [b]) => a.localeCompare(b)));

        const fpForward = await getEnvironmentFingerprint(forwardObj);
        const fpReverse = await getEnvironmentFingerprint(reverseObj);
        const fpSorted = await getEnvironmentFingerprint(sortedObj);

        assert.match(fpForward, /^[0-9a-f]{64}$/);
        assert.equal(fpForward, fpReverse);
        assert.equal(fpForward, fpSorted);
      },
    ),
    { numRuns: 40 },
  );

  // getContainerUrl & getContainerEnvironment
  fc.assert(
    fc.property(
      fc.constantFrom('https:', 'http:'),
      HOST_LABEL_ARB,
      fc.integer({ min: 1024, max: 65535 }),
      SAFE_SEG_ARB,
      SAFE_SEG_ARB,
      (proto, hostLabel, port, pathSeg, queryVal) => {
        const publicUrl = `${proto}//${hostLabel}.presscart.example:${port}/${pathSeg}?q=${queryVal}#h`;
        const containerUrl = new URL(getContainerUrl(publicUrl));
        assert.equal(containerUrl.protocol, 'http:');
        assert.equal(containerUrl.port, '');
        assert.equal(containerUrl.hostname, `${hostLabel}.presscart.example`);
        assert.equal(containerUrl.pathname, `/${pathSeg}`);
        assert.equal(containerUrl.search, `?q=${queryVal}`);
        assert.equal(containerUrl.hash, '#h');
      },
    ),
    { numRuns: 60 },
  );

  fc.assert(
    fc.property(
      fc.dictionary(
        fc.oneof(SAFE_SEG_ARB, fc.constant('PORT')),
        fc.oneof(fc.string({ maxLength: 16 }), fc.integer(), fc.boolean(), fc.constant(null), fc.constant({})),
        { maxKeys: 8 },
      ),
      settings => {
        const envOut = getContainerEnvironment(settings);
        assert.equal(envOut.PORT, String(CONTAINER_PORT));
        assert.equal(envOut.PORT, '8080');
        for (const [k, v] of Object.entries(envOut)) {
          assert.equal(typeof v, 'string');
          if (k !== 'PORT') {
            assert.equal(typeof settings[k], 'string');
            assert.equal(v, settings[k]);
          }
        }
      },
    ),
    { numRuns: 100 },
  );
});

test('PBT [a45a132, 1b4ba23, e874374, 534eb92, de3a385, 06aa189] http-app.ts: origin consistency, directory audience isolation, CORS non-reflection, exact directory paths, and byte-identical discovery aliases', async () => {
  // 534eb92: mismatched oauth.resource.origin vs mcpServerUrl.origin throws synchronously when directory profiles enabled
  fc.assert(
    fc.property(HOST_LABEL_ARB, HOST_LABEL_ARB, (hostA, hostB) => {
      fc.pre(hostA !== hostB);
      assert.throws(() =>
        createHttpApp({
          host: '127.0.0.1',
          mcpServerUrl: new URL(`https://${hostA}.presscart.example/mcp`),
          allowedOrigins: [],
          presscartApiUrl: 'https://api.presscart.test',
          presscartApiTimeoutMs: 2_000,
          directoryProfiles: [DIRECTORY_PROFILES.openai],
          oauth: {
            issuer: new URL('https://auth.presscart.example/auth/v1'),
            resource: new URL(`https://${hostB}.presscart.example/mcp`),
            audiences: [new URL(`https://${hostB}.presscart.example/mcp`)],
            translatorEnabled: true,
            upstreamTimeoutMs: 2_000,
            createVerifier: () => ({
              verifyAccessToken: async () => {
                throw new Error('unused');
              },
            }),
          },
        }),
      );
    }),
    { numRuns: 30 },
  );

  // de3a385: directory verifier receives ONLY its own resource audience (never canonical /mcp or legacy origin)
  const verifierCalls: Array<{ resource: string; audiences: string[] }> = [];
  const allowedOrigin = 'https://claude.ai';
  const httpApp = createHttpApp({
    host: '127.0.0.1',
    mcpServerUrl: new URL('https://mcp.presscart.example/mcp'),
    allowedOrigins: [allowedOrigin],
    presscartApiUrl: 'https://api.presscart.test',
    presscartApiTimeoutMs: 2_000,
    directoryProfiles: [DIRECTORY_PROFILES.openai, DIRECTORY_PROFILES['claude-directory']],
    oauth: {
      issuer: new URL('https://auth.presscart.example/auth/v1'),
      resource: new URL('https://mcp.presscart.example/mcp'),
      audiences: [
        new URL('https://mcp.presscart.example/mcp'),
        new URL('https://mcp.presscart.example'),
      ],
      translatorEnabled: true,
      upstreamTimeoutMs: 2_000,
      createVerifier: args => {
        verifierCalls.push({
          resource: args.resource.href,
          audiences: args.audiences.map(a => a.href),
        });
        return {
          verifyAccessToken: async () => {
            throw new Error('unauthorized');
          },
        };
      },
    },
  });

  for (const profile of [DIRECTORY_PROFILES.openai, DIRECTORY_PROFILES['claude-directory']]) {
    const expectedResource = `https://mcp.presscart.example${profile.path}`;
    const entry = verifierCalls.find(c => c.resource === expectedResource);
    assert.ok(entry, `missing verifier for ${profile.id}`);
    assert.deepEqual(entry.audiences, [expectedResource]);
  }

  const server = await listenOnLoopback(httpApp);
  try {
    // 06aa189: all AS & OIDC discovery aliases return byte-identical canonical metadata
    const aliasPaths = [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server/mcp',
      '/.well-known/oauth-authorization-server/mcp/openai',
      '/.well-known/oauth-authorization-server/mcp/claude-directory',
      '/.well-known/openid-configuration',
      '/.well-known/openid-configuration/mcp',
      '/.well-known/openid-configuration/mcp/openai',
      '/.well-known/openid-configuration/mcp/claude-directory',
    ];
    const baseline = await (await fetch(`${server.base}${aliasPaths[0]}`)).text();
    for (const aliasPath of aliasPaths.slice(1)) {
      const res = await fetch(`${server.base}${aliasPath}`);
      assert.equal(res.status, 200, aliasPath);
      assert.equal(await res.text(), baseline, `alias differed: ${aliasPath}`);
    }

    // e874374: case-mutated, trailing-slash, percent-encoded, and double-slash directory routes & metadata paths return 404
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          '/mcp/OpenAI',
          '/MCP/openai',
          '/mcp/openai/',
          '/mcp/openai//',
          '/mcp/open%61i',
          '/mcp%2fopenai',
          '//mcp/openai',
          '/mcp//openai',
          '/mcp/Claude-Directory',
          '/mcp/claude-directory/',
          '/.well-known/oauth-protected-resource/mcp/OpenAI',
          '/.well-known/oauth-protected-resource/mcp/openai/',
          '/.well-known/oauth-protected-resource/mcp/open%61i',
          '/.well-known/oauth-authorization-server/mcp/OpenAI',
          '/.well-known/openid-configuration/mcp/openai/',
        ),
        async badPath => {
          const res = await fetch(`${server.base}${badPath}`);
          assert.equal(res.status, 404, `expected 404 for ${badPath}`);
        },
      ),
      { numRuns: 20 },
    );

    // a45a132 & 1b4ba23: disallowed Origin gets 403 without ACAO and NEVER reflects untrusted origin; allowed Origin gets 204 on OPTIONS
    const okPreflight = await fetch(`${server.base}/mcp/openai`, {
      method: 'OPTIONS',
      headers: { origin: allowedOrigin },
    });
    assert.equal(okPreflight.status, 204);
    assert.equal(okPreflight.headers.get('access-control-allow-origin'), allowedOrigin);

    await fc.assert(
      fc.asyncProperty(
        HOST_LABEL_ARB,
        fc.constantFrom('OPTIONS', 'POST', 'GET'),
        async (evilLabel, method) => {
          const badOrigin = `https://claude.ai.${evilLabel}.attacker.example`;
          const res = await fetch(`${server.base}/mcp/openai`, {
            method,
            headers: { origin: badOrigin },
          });
          assert.equal(res.status, 403);
          assert.equal(res.headers.get('access-control-allow-origin'), null);
          const text = await res.text();
          assert.equal(text.includes(badOrigin), false, 'must not reflect untrusted Origin');
        },
      ),
      { numRuns: 25 },
    );
  } finally {
    await httpApp.close();
    await server.close();
  }
});
