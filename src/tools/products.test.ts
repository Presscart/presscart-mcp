import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getRegisteredTool,
  jsonResponse,
  oauthExtra,
  toolOutput,
  withStubbedFetch,
  type RecordedRequest,
} from './tool-test.fixtures.js';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';

const { PresscartApiError } = await import('../api.js');
const { registerProductTools } = await import('./products.js');

const TEAM_SLUG = 'raintech';
const LISTINGS_PATH = `/teams/${TEAM_SLUG}/products/marketplace/listings`;
const TEAM_PATH = `/teams/slug/${TEAM_SLUG}`;
const PRODUCT_ID = '5d0c2b1e-8a43-4c1f-9f7d-2e6b8f1a3c55';
const DISCLAIMER_ID = '7a1f6f0e-2a53-4a0e-9f0e-1c7c4f6f2b11';
const NDA_GUIDANCE = /usually means the media-list NDA has not been accepted yet/;

const getTool = (name: string) => getRegisteredTool(registerProductTools, name);

// The filter names the marketplace listings API reads. It silently drops any other name.
const BACKEND_FILTER_NAMES = new Set([
  'search',
  'channel_types',
  'placement_types',
  'min_price',
  'max_price',
  'min_da',
  'max_da',
  'min_dr',
  'max_dr',
  'min_tat',
  'max_tat',
  'tags',
  'disclaimer_ids',
  'country',
  'state',
  'city',
  'is_do_follow',
  'is_indexed',
]);

async function listListings(
  filters: Record<string, unknown> | undefined,
  responder: (request: RecordedRequest) => Response = () => jsonResponse({ records: [] })
) {
  return withStubbedFetch(responder, async calls => {
    const tool = getTool('list_product_listings');
    const parsed = tool.config.inputSchema.parse({
      team_slug: TEAM_SLUG,
      ...(filters === undefined ? {} : { filters }),
    });
    const result = await tool.handler(parsed, oauthExtra());
    return { calls, result };
  });
}

function filterParams(request: RecordedRequest | undefined) {
  assert.ok(request, 'the marketplace listings request should be sent');
  return Object.fromEntries(
    [...request.url.searchParams].filter(([key]) => key.startsWith('filters['))
  );
}

test('list_product_listings sends range filters as the flat min_/max_ params the API reads', async () => {
  const { calls } = await listListings({
    pricing: { min: 100, max: 500 },
    domain_authority: { min: 40, max: 90 },
    domain_ranking: { min: 35, max: 85 },
    turnaround_time: { min: 1, max: 7 },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(calls[0]?.url.pathname, LISTINGS_PATH);
  assert.deepEqual(filterParams(calls[0]), {
    'filters[min_price]': '100',
    'filters[max_price]': '500',
    'filters[min_da]': '40',
    'filters[max_da]': '90',
    'filters[min_dr]': '35',
    'filters[max_dr]': '85',
    'filters[min_tat]': '1',
    'filters[max_tat]': '7',
  });
});

test('list_product_listings sends channel, placement, and disclaimer filters as indexed plural arrays', async () => {
  const { calls } = await listListings({
    channel_type: 'WEBSITE',
    placement_type: 'FULL_FEATURE',
    disclaimer: DISCLAIMER_ID,
  });

  assert.deepEqual(filterParams(calls[0]), {
    'filters[channel_types][0]': 'WEBSITE',
    'filters[placement_types][0]': 'FULL_FEATURE',
    'filters[disclaimer_ids][0]': DISCLAIMER_ID,
  });
});

test('list_product_listings sends the exact query string for a combined marketplace search', async () => {
  const { calls } = await listListings({
    search: 'forbes',
    pricing: { max: 500 },
    domain_authority: { min: 40 },
    domain_ranking: { min: 35 },
    turnaround_time: { max: 7 },
    channel_type: 'WEBSITE',
    placement_type: 'FULL_FEATURE',
    disclaimer: DISCLAIMER_ID,
    tags: ['Tech', 'Finance'],
    is_do_follow: true,
    is_indexed: false,
    country: 'United States',
  });

  const request = calls[0];
  assert.ok(request);
  assert.deepEqual(Object.fromEntries(request.url.searchParams), {
    limit: '100',
    'filters[search]': 'forbes',
    'filters[is_do_follow]': 'true',
    'filters[is_indexed]': 'false',
    'filters[tags][0]': 'Tech',
    'filters[tags][1]': 'Finance',
    'filters[country]': 'United States',
    'filters[channel_types][0]': 'WEBSITE',
    'filters[placement_types][0]': 'FULL_FEATURE',
    'filters[disclaimer_ids][0]': DISCLAIMER_ID,
    'filters[max_tat]': '7',
    'filters[max_price]': '500',
    'filters[min_da]': '40',
    'filters[min_dr]': '35',
  });
  assert.equal(
    decodeURIComponent(request.url.search),
    `?limit=100&filters[search]=forbes&filters[is_do_follow]=true&filters[is_indexed]=false&filters[tags][0]=Tech&filters[tags][1]=Finance&filters[country]=United+States&filters[channel_types][0]=WEBSITE&filters[placement_types][0]=FULL_FEATURE&filters[disclaimer_ids][0]=${DISCLAIMER_ID}&filters[max_tat]=7&filters[max_price]=500&filters[min_da]=40&filters[min_dr]=35`
  );
});

test('list_product_listings only ever sends filter names the marketplace API reads', async () => {
  const { calls } = await listListings({
    search: 'news',
    status: 'ACTIVE',
    channel_type: 'NEWSLETTER',
    placement_type: 'MENTION',
    is_do_follow: false,
    is_indexed: true,
    disclaimer: DISCLAIMER_ID,
    tags: ['Tech'],
    turnaround_time: { min: 2, max: 10 },
    pricing: { min: 50, max: 900 },
    domain_authority: { min: 10, max: 99 },
    domain_ranking: { min: 10, max: 99 },
    country: 'United States',
    state: 'California',
    city: 'San Francisco',
  });

  const sentNames = new Set(
    Object.keys(filterParams(calls[0])).map(key => /^filters\[([^\]]+)\]/.exec(key)?.[1])
  );
  assert.deepEqual([...sentNames].filter(name => !BACKEND_FILTER_NAMES.has(name ?? '')), []);
  assert.equal(sentNames.size, BACKEND_FILTER_NAMES.size);
});

test('list_product_listings keeps pagination and sort params next to the translated filters', async () => {
  await withStubbedFetch(
    () => jsonResponse({ records: [] }),
    async calls => {
      const tool = getTool('list_product_listings');
      const parsed = tool.config.inputSchema.parse({
        team_slug: TEAM_SLUG,
        limit: 25,
        page: 2,
        sort_by: 'domain_authority',
        order_by: 'desc',
        filters: { pricing: { max: 300 } },
      });
      await tool.handler(parsed, oauthExtra());

      assert.deepEqual(Object.fromEntries(calls[0]?.url.searchParams ?? []), {
        limit: '25',
        page: '2',
        sort_by: 'domain_authority',
        order_by: 'desc',
        'filters[max_price]': '300',
      });
    }
  );
});

test('list_product_listings still accepts every advertised filter input', () => {
  const tool = getTool('list_product_listings');
  const filters = {
    search: 'news',
    status: 'ACTIVE',
    channel_type: 'WEBSITE',
    placement_type: 'FULL_FEATURE',
    is_do_follow: true,
    is_indexed: true,
    disclaimer: DISCLAIMER_ID,
    tags: ['Tech'],
    turnaround_time: { min: 1, max: 7 },
    pricing: { min: 100, max: 500 },
    domain_authority: { min: 40, max: 90 },
    domain_ranking: { min: 35, max: 85 },
    country: 'United States',
    state: 'California',
    city: 'San Francisco',
  };

  const parsed = tool.config.inputSchema.parse({ team_slug: TEAM_SLUG, filters });
  assert.deepEqual(parsed.filters, filters);
});

test('list_product_listings treats status ACTIVE as a no-op and never forwards it', async () => {
  const { calls } = await listListings({ status: 'ACTIVE' });

  assert.equal(calls.length, 1);
  assert.deepEqual(filterParams(calls[0]), {});
});

test('list_product_listings rejects a non-ACTIVE status before calling the API', async () => {
  await withStubbedFetch(
    () => jsonResponse({ records: [] }),
    async calls => {
      const tool = getTool('list_product_listings');
      const parsed = tool.config.inputSchema.parse({
        team_slug: TEAM_SLUG,
        filters: { status: 'DRAFT' },
      });

      await assert.rejects(
        () => tool.handler(parsed, oauthExtra()),
        /filters\.status "DRAFT" is not supported: list_product_listings only returns ACTIVE marketplace listings/
      );
      assert.equal(calls.length, 0);
    }
  );
});

test('list_product_listings rejects a disclaimer name before calling the API', async () => {
  await withStubbedFetch(
    () => jsonResponse({ records: [] }),
    async calls => {
      const tool = getTool('list_product_listings');
      const parsed = tool.config.inputSchema.parse({
        team_slug: TEAM_SLUG,
        filters: { disclaimer: 'Sponsored' },
      });

      await assert.rejects(
        () => tool.handler(parsed, oauthExtra()),
        /filters\.disclaimer must be a disclaimer UUID.*list_disclaimers/
      );
      assert.equal(calls.length, 0);
    }
  );
});

test('list_product_listings returns listings with normalized prices', async () => {
  const { result } = await listListings({ pricing: { max: 500 } }, () =>
    jsonResponse({ records: [{ id: PRODUCT_ID, name: 'Forbes' }], total_records: 1 })
  );

  assert.deepEqual(toolOutput(result), {
    records: [{ id: PRODUCT_ID, name: 'Forbes' }],
    total_records: 1,
  });
});

for (const [name, input] of [
  ['list_product_listings', { team_slug: TEAM_SLUG }],
  ['get_product_listing', { team_slug: TEAM_SLUG, product_id: PRODUCT_ID }],
] as const) {
  const callTool = async (responder: (request: RecordedRequest) => Response) =>
    withStubbedFetch(responder, async calls => {
      const tool = getTool(name);
      const error = await tool
        .handler(tool.config.inputSchema.parse(input), oauthExtra())
        .then(
          () => undefined,
          (caught: unknown) => caught
        );
      return { calls, error };
    });

  const marketplaceForbidden = (request: RecordedRequest, team: Response) =>
    request.url.pathname === TEAM_PATH
      ? team
      : jsonResponse({ message: 'Insufficient permissions' }, 403);

  test(`${name} explains a 403 for an agency team that has not accepted the media-list NDA`, async () => {
    const { calls, error } = await callTool(request =>
      marketplaceForbidden(
        request,
        jsonResponse({ name: 'Raintech', type: 'Agency', type_prefix: 'agency', has_media_list_access: false })
      )
    );

    assert.ok(error instanceof PresscartApiError);
    assert.equal(error.status, 403);
    assert.match(error.message, /^Presscart API request failed: 403 Forbidden\. /);
    assert.match(error.message, NDA_GUIDANCE);
    assert.match(error.message, /has_media_list_access is false/);
    assert.match(error.message, /An agent cannot grant access or accept the NDA/);
    assert.match(error.message, /sign in to Presscart \(https:\/\/app\.presscart\.test\)/);
    assert.doesNotMatch(error.message, /Insufficient permissions/);
    // One marketplace attempt, then one team lookup. The refused request is never retried.
    assert.deepEqual(
      calls.map(call => call.url.pathname),
      [calls[0]?.url.pathname, TEAM_PATH]
    );
    assert.match(calls[0]?.url.pathname ?? '', /\/products\/marketplace\/listings/);
  });

  test(`${name} does not blame the NDA for a 403 on a non-agency team without media list access`, async () => {
    const { error } = await callTool(request =>
      marketplaceForbidden(
        request,
        jsonResponse({ name: 'Solo', type: null, type_prefix: null, has_media_list_access: false })
      )
    );

    assert.ok(error instanceof PresscartApiError);
    assert.equal(error.status, 403);
    assert.match(error.message, /does not have Presscart media list access/);
    assert.match(error.message, /contact Presscart support/);
    assert.doesNotMatch(error.message, NDA_GUIDANCE);
  });

  test(`${name} keeps the original 403 when the team already has media list access`, async () => {
    const { calls, error } = await callTool(request =>
      marketplaceForbidden(
        request,
        jsonResponse({ name: 'Raintech', type_prefix: 'agency', has_media_list_access: true })
      )
    );

    assert.ok(error instanceof PresscartApiError);
    assert.equal(error.status, 403);
    assert.equal(error.message, 'Presscart API request failed: 403 Forbidden');
    assert.equal(calls.length, 2);
  });

  test(`${name} points to get_team when the 403 cannot be attributed`, async () => {
    const { error } = await callTool(request =>
      marketplaceForbidden(request, jsonResponse({ message: 'Insufficient permissions' }, 403))
    );

    assert.ok(error instanceof PresscartApiError);
    assert.equal(error.status, 403);
    assert.match(error.message, /^Presscart API request failed: 403 Forbidden\. /);
    assert.match(error.message, /Call get_team and check has_media_list_access/);
    assert.match(error.message, /relay get_team\.media_list_access_guidance/);
    assert.doesNotMatch(error.message, /If it is false, ask the user to sign in.*accept the media-list NDA/);
  });

  test(`${name} does not look up the team for errors other than 403`, async () => {
    for (const status of [401, 404, 500]) {
      const { calls, error } = await callTool(() => jsonResponse({ message: 'nope' }, status));

      assert.ok(error instanceof PresscartApiError, String(status));
      assert.equal(error.status, status);
      assert.doesNotMatch(error.message, /media list|NDA/i, String(status));
      assert.equal(calls.length, 1, String(status));
    }
  });
}

test('marketplace tool descriptions tell agents how to handle a media list 403', () => {
  for (const name of ['list_product_listings', 'get_product_listing']) {
    const { description } = getTool(name).config;
    assert.match(description, /Requires media list access/, name);
    assert.match(description, /get_team/, name);
    assert.match(description, /has_media_list_access/, name);
  }
});
