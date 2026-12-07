import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

process.env.PRESSCART_API_URL ??= 'https://api.presscart.test';
delete process.env.PRESSCART_APP_URL;

const { encodePathSegment, safePathSegmentSchema } = await import('./path-segments.js');
const {
  buildCampaignArticlePageUrl,
  buildPublisherArticlePageUrl,
  safeBuildCampaignArticlePageUrl,
  safeBuildPublisherArticlePageUrl,
} = await import('./article-urls.js');
const { teamBySlugRoute, teamRoute } = await import('./team-routes.js');
const { registerPresscartTools } = await import('../tools/index.js');
const { DIRECTORY_TOOL_DEFINITIONS } = await import('../directory/tools/index.js');
const { buildCampaignArticlesResult } = await import('../tools/campaigns.js');

const UNSAFE_PATH_INPUTS = [
  '',
  '   ',
  '.',
  '..',
  '...',
  '../orders',
  'a/b',
  'a\\b',
  'a?x=1',
  'a#frag',
  'a%2fb',
  'a&b=1',
  'a b',
  'a\nb',
  'a\x00b',
];

const VALID_TEAM_SLUGS = ['acme', 'acme.co', "o'neil", 'team~1', 'abc-123_456'];

test('encodePathSegment percent-encodes special characters and rejects empty, dot-only, or control-char segments', () => {
  assert.equal(encodePathSegment("o'neil.co:team@café", 'team_slug'), "o'neil.co%3Ateam%40caf%C3%A9");
  assert.equal(encodePathSegment('../settings', 'article_id'), '..%2Fsettings');

  for (const invalid of ['', '.', '..', '...', 'bad\nseg', 'bad\x00seg']) {
    assert.throws(() => encodePathSegment(invalid, 'segment'), /Invalid segment/);
  }
});

test('teamRoute and teamBySlugRoute reject empty and dot-only slugs to block URL traversal', () => {
  for (const invalid of ['', '.', '..', '...']) {
    assert.throws(() => teamRoute(invalid, '/orders'), /Invalid team_slug/);
    assert.throws(() => teamBySlugRoute(invalid), /Invalid team_slug/);
  }
});

test('buildPublisherArticlePageUrl and buildCampaignArticlePageUrl encode every segment and reject dot-only traversal', () => {
  const publisherUrl = new URL(buildPublisherArticlePageUrl('../settings'));
  assert.equal(publisherUrl.origin, 'https://app.presscart.test');
  assert.equal(publisherUrl.pathname, '/publisher/articles/..%2Fsettings');
  assert.equal(publisherUrl.search, '');
  assert.equal(publisherUrl.hash, '');

  const campaignUrl = new URL(
    buildCampaignArticlePageUrl({
      teamSlug: "o'neil.co:team@café",
      profileId: 'p/1',
      campaignId: 'c?x=1',
      articleId: '../settings',
    })
  );
  assert.equal(campaignUrl.origin, 'https://app.presscart.test');
  assert.equal(
    campaignUrl.pathname,
    `/o'neil.co%3Ateam%40caf%C3%A9/profiles/p%2F1/campaigns/c%3Fx%3D1/articles/..%2Fsettings`
  );
  assert.equal(campaignUrl.search, '');
  assert.equal(campaignUrl.hash, '');

  for (const dotOnly of ['', '.', '..', '...']) {
    assert.throws(() => buildPublisherArticlePageUrl(dotOnly));
    assert.equal(safeBuildPublisherArticlePageUrl(dotOnly), null);
    assert.throws(() =>
      buildCampaignArticlePageUrl({
        teamSlug: 'acme',
        profileId: 'profile-1',
        campaignId: 'campaign-1',
        articleId: dotOnly,
      })
    );
    assert.equal(
      safeBuildCampaignArticlePageUrl({
        teamSlug: 'acme',
        profileId: 'profile-1',
        campaignId: 'campaign-1',
        articleId: dotOnly,
      }),
      null
    );
  }
});

test('canonical buildCampaignArticlesResult encodes article ids and drops dot-only ids', () => {
  const result = buildCampaignArticlesResult(
    {
      total_records: 2,
      records: [
        { id: '../settings', name: 'Traversal attempt' },
        { id: '..', name: 'Dot-only id' },
      ],
    },
    {
      teamSlug: "o'neil.co",
      profileId: 'profile-id',
      campaignId: 'campaign-id',
    }
  );

  assert.equal(
    result.records?.[0]?.article_page_url,
    "https://app.presscart.test/o'neil.co/profiles/profile-id/campaigns/campaign-id/articles/..%2Fsettings"
  );
  assert.equal(result.records?.[1]?.article_page_url, null);
});

test('safePathSegmentSchema accepts valid slugs and rejects path-traversal or URL-structural characters', () => {
  const schema = safePathSegmentSchema('team_slug');
  for (const valid of VALID_TEAM_SLUGS) {
    assert.equal(schema.safeParse(valid).success, true, valid);
  }
  for (const invalid of UNSAFE_PATH_INPUTS) {
    assert.equal(schema.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
});

test('every registered canonical and directory tool rejects unsafe team_slug and comment_id path inputs', () => {
  const registered = new Map<string, Record<string, z.ZodTypeAny>>();

  registerPresscartTools(
    {
      registerTool(
        name: string,
        config: { inputSchema?: Record<string, z.ZodTypeAny> },
        _handler: unknown
      ) {
        registered.set(`canonical:${name}`, config.inputSchema ?? {});
      },
    } as never,
    {}
  );

  for (const definition of DIRECTORY_TOOL_DEFINITIONS.values()) {
    registered.set(`directory:${definition.name}`, definition.inputSchema);
  }

  let checkedSchemas = 0;
  for (const [toolName, inputSchema] of registered) {
    for (const fieldName of ['team_slug', 'comment_id'] as const) {
      const fieldSchema = inputSchema[fieldName];
      if (!fieldSchema) continue;
      checkedSchemas += 1;

      for (const invalid of UNSAFE_PATH_INPUTS) {
        assert.equal(
          fieldSchema.safeParse(invalid).success,
          false,
          `${toolName}.${fieldName} must reject ${JSON.stringify(invalid)}`
        );
      }

      if (fieldName === 'team_slug') {
        for (const valid of VALID_TEAM_SLUGS) {
          assert.equal(
            fieldSchema.safeParse(valid).success,
            true,
            `${toolName}.team_slug must accept ${JSON.stringify(valid)}`
          );
        }
      }
    }
  }

  assert.ok(checkedSchemas >= 40, `expected to check at least 40 tool path schemas, checked ${checkedSchemas}`);
});
