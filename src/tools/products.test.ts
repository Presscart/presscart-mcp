import assert from 'node:assert/strict';
import test from 'node:test';

import { connectInMemoryClient, readTextContent } from '../directory/mcp-client.fixtures.js';
import {
  collectKeys,
  createToolHarness,
  getRegisteredTool,
  jsonResponse,
  oauthExtra,
  toInputSchema,
  toolOutput,
  withStubbedFetch,
  type RecordedRequest,
  type ToolInputSchema,
} from './tool-test.fixtures.js';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';

const { PresscartApiError } = await import('../api.js');
const { createPresscartMcpServer } = await import('../server.js');
const { registerProductTools } = await import('./products.js');
const { registerOutletTools } = await import('./outlets.js');
const { CANONICAL_TOOL_OUTPUT_SCHEMAS } = await import('./output-schemas.js');

const getProductTool = (name: string) =>
  getRegisteredTool<ToolInputSchema>(registerProductTools, name);

async function withBuyerClient<T>(
  fn: (conn: Awaited<ReturnType<typeof connectInMemoryClient>>) => Promise<T>
): Promise<T> {
  const conn = await connectInMemoryClient(
    createPresscartMcpServer({
      hasPublisherTeam: false,
      getSessionAuthInfo: () => oauthExtra().authInfo,
    })
  );
  try {
    return await fn(conn);
  } finally {
    await conn.close();
  }
}

const ids = {
  outletId: '11111111-1111-4111-8111-111111111111',
  outletId2: '22222222-2222-4222-8222-222222222222',
  productId: '33333333-3333-4333-8333-333333333333',
  addOnId: '44444444-4444-4444-8444-444444444444',
  disclaimerId: '55555555-5555-4555-8555-555555555555',
};

test('products registrar exposes list_publications and get_publication instead of legacy product listing tools', () => {
  const tools = createToolHarness<ToolInputSchema>(registerProductTools);
  assert.equal(tools.has('list_publications'), true);
  assert.equal(tools.has('get_publication'), true);
  assert.equal(tools.has('list_product_listings'), false);
  assert.equal(tools.has('get_product_listing'), false);

  for (const name of ['list_countries', 'list_states', 'list_cities']) {
    const tool = tools.get(name);
    assert.ok(tool, `${name} should be registered`);
    assert.match(tool.config.description, /list_publications/);
    assert.doesNotMatch(tool.config.description, /list_product_listings/);
  }

  const listOutlets = getRegisteredTool<ToolInputSchema>(registerOutletTools, 'list_outlets');
  assert.match(listOutlets.config.description, /list_publications/);
  assert.doesNotMatch(listOutlets.config.description, /list_product_listings/);
});

test('list_publications calls GET /teams/{slug}/outlets/marketplace with default limit=25, passes through v2.11.5 fields, and strips internal/sensitive fields', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        records: [
          {
            outlet_id: ids.outletId,
            name: 'Fintech Daily',
            logo: 'https://cdn.example.com/fintech.png',
            website_url: 'https://fintechdaily.example',
            country: 'US',
            state: 'NY',
            city: 'New York',
            domain_authority: 74,
            domain_authority_checked_at: '2026-12-01T00:00:00.000Z',
            domain_ranking: 80,
            domain_ranking_checked_at: '2026-12-01T00:00:00.000Z',
            monthly_visits: 1_200_000,
            monthly_visits_checked_at: '2026-12-01T00:00:00.000Z',
            is_indexed: true,
            is_indexed_checked_at: '2026-12-01T00:00:00.000Z',
            tags: ['Fintech', 'Finance'],
            is_premium_locked: false,
            editorial_requirements: { version: 1, prohibited_topics: ['Gambling'] },
            niches: [{ id: 'n1', niche: 'CRYPTO', acceptance: 'YES', notes: null }],
            match_probability: 0.94,
            placements: [
              {
                product_id: ids.productId,
                type: 'FULL_FEATURE',
                channel_type: 'WEBSITE',
                price: 900,
                basic_price: 1100,
                min_delivery_days: 3,
                max_delivery_days: 7,
                is_do_follow: false,
                llm_aeo: 'YES',
                disclaimer: { id: ids.disclaimerId, name: 'Sponsored' },
                internal_cost: 400,
                vendor_cost: 350,
                commission_amount: 90,
                reseller_price: 800,
                pro_price: 900,
                stripe_product_id: 'prod_secret',
              },
            ],
            provider: { id: 'prov-1', name: 'Supplier Co' },
            provider_id: 'prov-1',
            provider_name: 'Supplier Co',
            provider_team_id: 'team-prov-1',
            other_provider_name: 'Alt Supplier',
            monthly_visits_source: 'similarweb',
            domain_authority_source: 'moz',
            metrics_domain: 'fintechdaily.example',
            metrics_override_reason: 'manual audit',
            metrics_override_notes: 'internal note',
            external_ref_id: 'ext-pub-1',
            reviewed_by: 'admin-1',
            file_key: 'private/media-kit.pdf',
            guest_email: 'guest@example.com',
          },
        ],
        total_records: 1,
        current_page: 1,
        total_pages: 1,
        search_constraints: ['No-follow'],
        search_mode: 'jev_hybrid_v2',
      }),
    async calls => {
      const tool = getProductTool('list_publications');
      assert.equal(tool.config.title, 'List Publications');
      assert.equal(tool.config.annotations.readOnlyHint, true);
      assert.equal(tool.config.outputSchema, CANONICAL_TOOL_OUTPUT_SCHEMAS.list_publications);
      assert.match(tool.config.description, /placements\[\]/);
      assert.match(tool.config.description, /get_publication/);
      assert.match(tool.config.description, /list_add_ons/);
      assert.match(tool.config.description, /do not divide by 100/i);

      const schema = toInputSchema(tool.config.inputSchema);
      const parsed = schema.parse({ team_slug: 'acme-media' }) as Record<string, unknown>;
      assert.equal(parsed.limit, 25);

      const result = await tool.handler(parsed, oauthExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, '/teams/acme-media/outlets/marketplace');
      assert.equal(calls[0]?.url.searchParams.get('limit'), '25');

      const output = toolOutput(result);
      assert.equal(
        CANONICAL_TOOL_OUTPUT_SCHEMAS.list_publications.safeParse(output).success,
        true
      );

      const keys = collectKeys(output);
      for (const forbidden of [
        'internal_cost',
        'vendor_cost',
        'commission_amount',
        'reseller_price',
        'pro_price',
        'provider',
        'provider_id',
        'provider_name',
        'provider_team_id',
        'other_provider_name',
        'monthly_visits_source',
        'domain_authority_source',
        'metrics_domain',
        'metrics_override_reason',
        'metrics_override_notes',
        'external_ref_id',
        'reviewed_by',
        'file_key',
        'search_mode',
        'stripe_product_id',
        'guest_email',
      ]) {
        assert.equal(keys.has(forbidden), false, `${forbidden} must be stripped from list_publications`);
      }

      assert.deepEqual(output.search_constraints, ['No-follow']);
      const records = output.records as Array<Record<string, unknown>>;
      assert.equal(records.length, 1);
      assert.deepEqual(records[0]?.tags, ['Fintech', 'Finance']);
      assert.equal(records[0]?.is_premium_locked, false);
      assert.equal(records[0]?.domain_authority_checked_at, '2026-12-01T00:00:00.000Z');
      assert.equal(records[0]?.domain_ranking_checked_at, '2026-12-01T00:00:00.000Z');
      assert.equal(records[0]?.monthly_visits_checked_at, '2026-12-01T00:00:00.000Z');
      assert.equal(records[0]?.is_indexed_checked_at, '2026-12-01T00:00:00.000Z');
      assert.equal(records[0]?.match_probability, 0.94);
      assert.deepEqual(records[0]?.editorial_requirements, {
        version: 1,
        prohibited_topics: ['Gambling'],
      });
      assert.deepEqual(records[0]?.niches, [
        { id: 'n1', niche: 'CRYPTO', acceptance: 'YES', notes: null },
      ]);
      assert.deepEqual(records[0]?.placements, [
        {
          product_id: ids.productId,
          type: 'FULL_FEATURE',
          channel_type: 'WEBSITE',
          price: 900,
          basic_price: 1100,
          min_delivery_days: 3,
          max_delivery_days: 7,
          is_do_follow: false,
          llm_aeo: 'YES',
          disclaimer: { id: ids.disclaimerId, name: 'Sponsored' },
        },
      ]);
    }
  );
});

test('list_publications serializes all marketplace filter keys and sort_by=monthly_visits properly', async () => {
  await withStubbedFetch(
    () => jsonResponse({ records: [], total_records: 0 }),
    async calls => {
      const tool = getProductTool('list_publications');
      const schema = toInputSchema(tool.config.inputSchema);
      const parsed = schema.parse({
        team_slug: 'acme-media',
        limit: 50,
        page: 2,
        sort_by: 'monthly_visits',
        order_by: 'desc',
        filters: {
          search: '  fintech  ',
          niches: ['CRYPTO', 'INVESTING'],
          include_conditional_niches: true,
          channel_types: ['WEBSITE', 'NEWSLETTER'],
          placement_types: ['BROADCAST_TV', 'FULL_FEATURE'],
          min_price: 200,
          max_price: 2500,
          min_da: 50,
          max_da: 90,
          min_dr: 45,
          max_dr: 95,
          min_monthly_visits: 100_000,
          min_tat: 2,
          max_tat: 14,
          tags: ['Tech', 'Finance'],
          audience_tags: ['Founders'],
          disclaimer_ids: [ids.disclaimerId],
          country: 'US',
          state: 'NY',
          city: 'New York',
          is_do_follow: true,
          is_indexed: true,
          llm_aeo: ['YES', 'MAYBE'],
          most_popular: true,
          new_last_60_days: false,
          product_ids: [ids.productId],
          outlet_ids: [ids.outletId, ids.outletId2],
        },
      }) as Record<string, unknown>;

      await tool.handler(parsed, oauthExtra());

      assert.equal(calls.length, 1);
      const params = calls[0]?.url.searchParams;
      assert.ok(params);
      assert.equal(params.get('limit'), '50');
      assert.equal(params.get('page'), '2');
      assert.equal(params.get('sort_by'), 'monthly_visits');
      assert.equal(params.get('order_by'), 'desc');
      assert.equal(params.get('filters[search]'), 'fintech');
      assert.equal(params.get('filters[niches][0]'), 'CRYPTO');
      assert.equal(params.get('filters[niches][1]'), 'INVESTING');
      assert.equal(params.get('filters[include_conditional_niches]'), 'true');
      assert.equal(params.get('filters[channel_types][0]'), 'WEBSITE');
      assert.equal(params.get('filters[channel_types][1]'), 'NEWSLETTER');
      assert.equal(params.get('filters[placement_types][0]'), 'BROADCAST_TV');
      assert.equal(params.get('filters[placement_types][1]'), 'FULL_FEATURE');
      assert.equal(params.get('filters[min_price]'), '200');
      assert.equal(params.get('filters[max_price]'), '2500');
      assert.equal(params.get('filters[min_da]'), '50');
      assert.equal(params.get('filters[max_da]'), '90');
      assert.equal(params.get('filters[min_dr]'), '45');
      assert.equal(params.get('filters[max_dr]'), '95');
      assert.equal(params.get('filters[min_monthly_visits]'), '100000');
      assert.equal(params.get('filters[min_tat]'), '2');
      assert.equal(params.get('filters[max_tat]'), '14');
      assert.equal(params.get('filters[tags][0]'), 'Tech');
      assert.equal(params.get('filters[tags][1]'), 'Finance');
      assert.equal(params.get('filters[audience_tags][0]'), 'Founders');
      assert.equal(params.get('filters[disclaimer_ids][0]'), ids.disclaimerId);
      assert.equal(params.get('filters[country]'), 'US');
      assert.equal(params.get('filters[state]'), 'NY');
      assert.equal(params.get('filters[city]'), 'New York');
      assert.equal(params.get('filters[is_do_follow]'), 'true');
      assert.equal(params.get('filters[is_indexed]'), 'true');
      assert.equal(params.get('filters[llm_aeo][0]'), 'YES');
      assert.equal(params.get('filters[llm_aeo][1]'), 'MAYBE');
      assert.equal(params.get('filters[most_popular]'), 'true');
      assert.equal(params.get('filters[new_last_60_days]'), 'false');
      assert.equal(params.get('filters[product_ids][0]'), ids.productId);
      assert.equal(params.get('filters[outlet_ids][0]'), ids.outletId);
      assert.equal(params.get('filters[outlet_ids][1]'), ids.outletId2);
    }
  );
});

test('list_publications rejects unsupported filter keys and inverted ranges locally with 0 API calls', () => {
  const tool = getProductTool('list_publications');
  const schema = toInputSchema(tool.config.inputSchema);

  // Strict schema rejects deprecated/unsupported filter keys
  for (const badFilters of [
    { outlet_list_id: ids.outletId },
    { domain_authority: { min: 50 } },
    { pricing: { max: 1000 } },
    { channel_type: 'WEBSITE' },
    { placement_type: 'FULL_FEATURE' },
  ]) {
    const parsed = schema.safeParse({ team_slug: 'acme-media', filters: badFilters });
    assert.equal(
      parsed.success,
      false,
      `expected unsupported filter ${JSON.stringify(badFilters)} to be rejected`
    );
  }

  // Inverted numeric ranges are rejected locally
  for (const invertedFilters of [
    { min_price: 500, max_price: 200 },
    { min_da: 80, max_da: 40 },
    { min_dr: 75, max_dr: 30 },
    { min_tat: 10, max_tat: 3 },
  ]) {
    const parsed = schema.safeParse({ team_slug: 'acme-media', filters: invertedFilters });
    assert.equal(
      parsed.success,
      false,
      `expected inverted range ${JSON.stringify(invertedFilters)} to be rejected`
    );
  }

  // Equal bounds are valid
  assert.equal(
    schema.safeParse({
      team_slug: 'acme-media',
      filters: {
        min_price: 500,
        max_price: 500,
        min_da: 60,
        max_da: 60,
        min_dr: 60,
        max_dr: 60,
        min_tat: 5,
        max_tat: 5,
      },
    }).success,
    true
  );
});

test('list_publications and get_publication fail closed when session credentials are missing', async () => {
  await withStubbedFetch(
    () => jsonResponse({}),
    async calls => {
      await assert.rejects(
        () => getProductTool('list_publications').handler({ team_slug: 'acme-media', limit: 25 }, {}),
        /No Presscart API credential/
      );
      await assert.rejects(
        () =>
          getProductTool('get_publication').handler(
            { team_slug: 'acme-media', outlet_id: ids.outletId },
            {}
          ),
        /No Presscart API credential/
      );
      assert.equal(calls.length, 0);
    }
  );
});

test('get_publication fetches outlet marketplace products, normalizes prices, preserves v2.11.5 metrics and allowed_sources, and strips internal/sensitive fields', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        outlet: {
          outlet_id: ids.outletId,
          name: 'Global Venture Review',
          website_url: 'https://gvr.example',
          monthly_visits: 3_400_000,
          monthly_visits_previous: 3_100_000,
          monthly_visits_checked_at: '2026-12-01T00:00:00.000Z',
          ai_citations_total: 2_400,
          ai_citations_previous: 2_000,
          ai_citations_chatgpt: 1_100,
          ai_citations_google_ai_overviews: 1_300,
          ai_citations_checked_at: '2026-12-01T00:00:00.000Z',
          median_publish_days: 4,
          median_publish_sample_size: 29,
          us_search_visits: 1_450_000,
          us_search_visits_checked_at: '2026-12-01T00:00:00.000Z',
          ai_crawlers_allowed_count: 9,
          ai_crawlers_total_count: 10,
          ai_crawlers_bots: [
            { agent: 'OAI-SearchBot', allowed: true },
            { agent: 'GPTBot', allowed: true },
          ],
          ai_crawlers_checked_at: '2026-12-01T00:00:00.000Z',
          referring_domains: 22_500,
          referring_domains_checked_at: '2026-12-01T00:00:00.000Z',
          spam_score: 1,
          spam_score_checked_at: '2026-12-01T00:00:00.000Z',
          domain_registered_year: 2009,
          domain_registered_checked_at: '2026-12-01T00:00:00.000Z',
          is_indexed: true,
          is_indexed_checked_at: '2026-12-01T00:00:00.000Z',
          editorial_requirements: { version: 1, prohibited_topics: ['Adult'] },
          niches: [{ id: 'n1', niche: 'CRYPTO', acceptance: 'MAYBE', notes: 'Editorial review' }],
          channels: [
            {
              id: 'ch-1',
              channel_type: 'WEBSITE',
              domain_authority: 81,
              domain_authority_checked_at: '2026-12-01T00:00:00.000Z',
              domain_ranking: 84,
              domain_ranking_checked_at: '2026-12-01T00:00:00.000Z',
            },
          ],
          is_premium_locked: false,
          provider: { id: 'prov-1', name: 'Hidden Partner' },
          provider_id: 'prov-1',
          other_provider_name: 'Backup Partner',
          monthly_visits_source: 'similarweb',
          metrics_override_reason: 'Admin verified',
          metrics_override_by: 'admin-1',
          metrics_override_at: '2026-11-20T00:00:00.000Z',
          metrics_override_domain: 'gvr.example',
          metrics_override_notes: 'Internal override',
          external_ref_id: 'ext-outlet-1',
          reviewed_by: 'reviewer-1',
          review_notes: 'Internal note',
          file_key: 'private/outlet-kit.pdf',
        },
        products: [
          {
            product_id: ids.productId,
            name: 'Sponsored Feature',
            domain_authority: 81,
            domain_authority_checked_at: '2026-12-01T00:00:00.000Z',
            domain_ranking: 84,
            domain_ranking_checked_at: '2026-12-01T00:00:00.000Z',
            internal_cost: 650,
            reseller_price: 1100,
            provider_id: 'prov-prod',
            prices: [
              {
                pricing_tier: 'basic',
                unit_amount: 1500,
                stripe_price_id: 'price_stripe_basic',
                internal_cost: 650,
              },
              {
                pricing_tier: 'pro',
                unit_amount: 1250,
                stripe_price_id: 'price_stripe_pro',
              },
            ],
            submission_requirements: {
              version: 1,
              content: {
                images: {
                  allowed_sources: ['Getty', 'Unsplash'],
                },
              },
            },
            files: [
              {
                id: 'file-1',
                resource_type: 'editorial_guidelines',
                url: 'https://cdn.example.com/guidelines.pdf',
                mime_type: 'application/pdf',
                file_key: 'private/guidelines.pdf',
              },
            ],
            add_ons: [
              {
                product_id: ids.addOnId,
                name: 'Presscart Writing',
                vendor_cost: 80,
                prices: [
                  {
                    pricing_tier: 'basic',
                    unit_amount: 250,
                    stripe_price_id: 'price_stripe_addon',
                  },
                ],
              },
            ],
          },
        ],
      }),
    async calls => {
      const tool = getProductTool('get_publication');
      assert.equal(tool.config.title, 'Get Publication');
      assert.equal(tool.config.annotations.readOnlyHint, true);
      assert.equal(tool.config.outputSchema, CANONICAL_TOOL_OUTPUT_SCHEMAS.get_publication);
      assert.match(tool.config.description, /outlet_id/);
      assert.match(tool.config.description, /products\[\]/);
      assert.match(tool.config.description, /prices\[\]\.price in USD/);
      assert.doesNotMatch(tool.config.description, /listed currency/);
      assert.match(tool.config.description, /do not divide by 100/i);

      const schema = toInputSchema(tool.config.inputSchema);
      const parsed = schema.parse({
        team_slug: 'acme-media',
        outlet_id: ids.outletId,
      }) as Record<string, unknown>;

      const result = await tool.handler(parsed, oauthExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(
        calls[0]?.url.pathname,
        `/teams/acme-media/outlets/marketplace/${ids.outletId}/products`
      );

      const output = toolOutput(result);
      assert.equal(
        CANONICAL_TOOL_OUTPUT_SCHEMAS.get_publication.safeParse(output).success,
        true
      );

      const keys = collectKeys(output);
      for (const forbidden of [
        'internal_cost',
        'vendor_cost',
        'reseller_price',
        'provider',
        'provider_id',
        'other_provider_name',
        'monthly_visits_source',
        'metrics_override_reason',
        'metrics_override_by',
        'metrics_override_at',
        'metrics_override_domain',
        'metrics_override_notes',
        'external_ref_id',
        'reviewed_by',
        'review_notes',
        'file_key',
        'stripe_price_id',
      ]) {
        assert.equal(keys.has(forbidden), false, `${forbidden} must be stripped from get_publication`);
      }

      const outlet = output.outlet as Record<string, unknown>;
      assert.equal(outlet.ai_citations_total, 2_400);
      assert.equal(outlet.ai_citations_chatgpt, 1_100);
      assert.equal(outlet.ai_citations_google_ai_overviews, 1_300);
      assert.equal(outlet.median_publish_days, 4);
      assert.equal(outlet.median_publish_sample_size, 29);
      assert.equal(outlet.us_search_visits, 1_450_000);
      assert.equal(outlet.ai_crawlers_allowed_count, 9);
      assert.deepEqual(outlet.ai_crawlers_bots, [
        { agent: 'OAI-SearchBot', allowed: true },
        { agent: 'GPTBot', allowed: true },
      ]);
      assert.equal(outlet.referring_domains, 22_500);
      assert.equal(outlet.spam_score, 1);
      assert.equal(outlet.domain_registered_year, 2009);
      assert.equal(outlet.is_indexed_checked_at, '2026-12-01T00:00:00.000Z');
      assert.deepEqual(outlet.channels, [
        {
          id: 'ch-1',
          channel_type: 'WEBSITE',
          domain_authority: 81,
          domain_authority_checked_at: '2026-12-01T00:00:00.000Z',
          domain_ranking: 84,
          domain_ranking_checked_at: '2026-12-01T00:00:00.000Z',
        },
      ]);
      assert.deepEqual(outlet.editorial_requirements, {
        version: 1,
        prohibited_topics: ['Adult'],
      });

      const products = output.products as Array<Record<string, unknown>>;
      assert.equal(products.length, 1);
      assert.equal(products[0]?.product_id, ids.productId);
      assert.equal(products[0]?.domain_authority, 81);
      assert.equal(products[0]?.domain_authority_checked_at, '2026-12-01T00:00:00.000Z');
      assert.equal(products[0]?.domain_ranking, 84);
      assert.equal(products[0]?.domain_ranking_checked_at, '2026-12-01T00:00:00.000Z');
      assert.deepEqual(products[0]?.default_price, {
        pricing_tier: 'pro',
        price: 1250,
        display_price: '$1,250.00',
        is_default_price: true,
      });
      assert.equal('currency' in (products[0]?.default_price as Record<string, unknown>), false);
      assert.deepEqual(products[0]?.prices, [
        {
          pricing_tier: 'pro',
          price: 1250,
          display_price: '$1,250.00',
          is_default_price: true,
        },
        {
          pricing_tier: 'basic',
          price: 1500,
          display_price: '$1,500.00',
          is_default_price: false,
        },
      ]);
      assert.deepEqual(products[0]?.submission_requirements, {
        version: 1,
        content: {
          images: {
            allowed_sources: ['Getty', 'Unsplash'],
          },
        },
      });
      assert.deepEqual(products[0]?.files, [
        {
          id: 'file-1',
          resource_type: 'editorial_guidelines',
          url: 'https://cdn.example.com/guidelines.pdf',
          mime_type: 'application/pdf',
        },
      ]);
      assert.deepEqual(products[0]?.add_ons, [
        {
          product_id: ids.addOnId,
          name: 'Presscart Writing',
          default_price: {
            pricing_tier: 'basic',
            price: 250,
            display_price: '$250.00',
            is_default_price: true,
          },
          prices: [
            {
              pricing_tier: 'basic',
              price: 250,
              display_price: '$250.00',
              is_default_price: true,
            },
          ],
        },
      ]);
    }
  );
});

test('get_publication passes through is_premium_locked redacted responses cleanly', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        outlet: {
          outlet_id: ids.outletId,
          name: null,
          website_url: null,
          logo: null,
          description: null,
          requirements: null,
          editorial_requirements: null,
          is_premium_locked: true,
          provider_id: 'prov-hidden',
        },
        products: [
          {
            product_id: ids.productId,
            name: null,
            description: null,
            requirements: null,
            submission_requirements: null,
            prices: [],
            files: [],
            add_ons: [],
          },
        ],
      }),
    async calls => {
      const tool = getProductTool('get_publication');
      const result = await tool.handler(
        { team_slug: 'acme-media', outlet_id: ids.outletId },
        oauthExtra()
      );

      assert.equal(calls.length, 1);
      const output = toolOutput(result);
      assert.equal(
        CANONICAL_TOOL_OUTPUT_SCHEMAS.get_publication.safeParse(output).success,
        true
      );
      assert.deepEqual(output, {
        outlet: {
          outlet_id: ids.outletId,
          name: null,
          website_url: null,
          logo: null,
          description: null,
          requirements: null,
          editorial_requirements: null,
          is_premium_locked: true,
        },
        products: [
          {
            product_id: ids.productId,
            name: null,
            description: null,
            requirements: null,
            submission_requirements: null,
            prices: [],
            files: [],
            add_ons: [],
          },
        ],
      });
    }
  );
});

const NDA_GUIDANCE = /usually means the media-list NDA has not been accepted yet/;

function assertDeniedTeamLookupGuidance(text: string, label?: string) {
  assert.match(
    text,
    /Marketplace access was denied and the team lookup was rejected/,
    label
  );
  assert.match(
    text,
    /Verify team membership, team_slug, and marketplace\/team permissions/,
    label
  );
  assert.match(
    text,
    /verify access in Presscart at https:\/\/app\.presscart\.test/,
    label
  );
  assert.match(
    text,
    /Do not retry the denied request or get_team with the same credentials/,
    label
  );
  assert.doesNotMatch(text, /Call get_team/, label);
  assert.doesNotMatch(text, NDA_GUIDANCE, label);
}

test('buyer-only MCP server exposes list_publications and get_publication with strict filter JSON Schema and surfaces backend 403 permission denials cleanly', async () => {
  await withBuyerClient(async conn => {
    const { tools } = await conn.client.listTools();
    assert.equal(tools.length, 68);
    const listPubs = tools.find(t => t.name === 'list_publications');
    const getPub = tools.find(t => t.name === 'get_publication');
    assert.ok(listPubs, 'list_publications should be exposed in buyer-only mode');
    assert.ok(getPub, 'get_publication should be exposed in buyer-only mode');
    assert.equal(tools.some(t => t.name === 'list_product_listings'), false);
    assert.equal(tools.some(t => t.name === 'get_product_listing'), false);

    const filtersSchema = (listPubs.inputSchema.properties as Record<string, Record<string, unknown>>)
      ?.filters;
    assert.equal(filtersSchema?.additionalProperties, false);

    await withStubbedFetch(
      () =>
        new Response(JSON.stringify({ message: 'Forbidden' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
      async calls => {
        for (const [name, args] of [
          ['list_publications', { team_slug: 'acme-media' }],
          ['get_publication', { team_slug: 'acme-media', outlet_id: ids.outletId }],
        ] as const) {
          const denied = await conn.client.callTool({ name, arguments: args });
          assert.equal(denied.isError, true, name);
          assertDeniedTeamLookupGuidance(readTextContent(denied), name);
        }

        assert.deepEqual(
          calls.map(call => call.url.pathname),
          [
            '/teams/acme-media/outlets/marketplace',
            '/teams/slug/acme-media',
            `/teams/acme-media/outlets/marketplace/${ids.outletId}/products`,
            '/teams/slug/acme-media',
          ]
        );
      }
    );
  });
});

test('buyer-only MCP server returns NDA guidance without leaking raw team fields on marketplace 403', async () => {
  await withBuyerClient(async conn => {
    await withStubbedFetch(
      request =>
        request.url.pathname === '/teams/slug/acme-media'
          ? jsonResponse({
              name: 'Acme Media',
              type: 'Agency',
              type_prefix: 'agency',
              has_media_list_access: false,
              pro_pricing_enabled: false,
              can_access_paid_media_list: false,
              agreement_signed_at: null,
              stripe_customer_id: 'cus_secret_123',
            })
          : jsonResponse({ message: 'Forbidden' }, 403),
      async calls => {
        for (const [name, args] of [
          ['list_publications', { team_slug: 'acme-media' }],
          ['get_publication', { team_slug: 'acme-media', outlet_id: ids.outletId }],
        ] as const) {
          const result = await conn.client.callTool({ name, arguments: args });
          assert.equal(result.isError, true, name);
          const text = readTextContent(result);
          assert.match(text, NDA_GUIDANCE, name);
          assert.match(text, /has_media_list_access is false/, name);
          assert.match(text, /An agent cannot grant access or accept the NDA/, name);
          for (const leaked of [
            'pro_pricing_enabled',
            'can_access_paid_media_list',
            'agreement_signed_at',
            'stripe_customer_id',
            'cus_secret_123',
          ]) {
            assert.equal(text.includes(leaked), false, `${name} should not expose ${leaked}`);
          }
        }
        assert.deepEqual(
          calls.map(call => call.url.pathname),
          [
            '/teams/acme-media/outlets/marketplace',
            '/teams/slug/acme-media',
            `/teams/acme-media/outlets/marketplace/${ids.outletId}/products`,
            '/teams/slug/acme-media',
          ]
        );
      }
    );
  });
});

test('list_publications and get_publication reject unknown top-level keys locally with 0 API calls', async () => {
  await withBuyerClient(async conn => {
    const { tools } = await conn.client.listTools();
    const listPubs = tools.find(t => t.name === 'list_publications');
    const getPub = tools.find(t => t.name === 'get_publication');
    assert.equal(listPubs?.inputSchema.additionalProperties, false);
    assert.equal(getPub?.inputSchema.additionalProperties, false);

    await withStubbedFetch(
      () => jsonResponse({ records: [], total_records: 0 }),
      async calls => {
        for (const args of [
          { team_slug: 'acme-media', outlet_list_id: ids.outletId },
          { team_slug: 'acme-media', min_da: 50 },
          { team_slug: 'acme-media', search: 'fintech' },
        ]) {
          const res = await conn.client.callTool({
            name: 'list_publications',
            arguments: args,
          });
          assert.equal(
            res.isError,
            true,
            `expected list_publications to reject unknown top-level args ${JSON.stringify(args)}`
          );
        }

        for (const args of [
          { team_slug: 'acme-media', outlet_id: ids.outletId, outlet_list_id: ids.outletId2 },
          { team_slug: 'acme-media', outlet_id: ids.outletId, include_prices: true },
        ]) {
          const res = await conn.client.callTool({
            name: 'get_publication',
            arguments: args,
          });
          assert.equal(
            res.isError,
            true,
            `expected get_publication to reject unknown top-level args ${JSON.stringify(args)}`
          );
        }

        assert.equal(calls.length, 0);
      }
    );
  });
});

test('list_publications rejects over-limit filter arrays locally with 0 API calls and accepts exact boundary lengths', async () => {
  const makeStrings = (count: number, prefix: string) =>
    Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`);
  const makeUuids = (count: number) =>
    Array.from(
      { length: count },
      (_, i) => `11111111-1111-4111-8111-${String(i + 1).padStart(12, '0')}`
    );

  const allNiches = [
    'CRYPTO',
    'CBD',
    'GAMBLING',
    'ADULT_CONTENT',
    'SUPPLEMENTS',
    'MEDICAL',
    'INVESTING',
    'POLITICAL',
    'WEIGHT_LOSS',
    'GRAY_AREA_SERVICES',
  ];
  const allChannelTypes = [
    'WEBSITE',
    'NEWSLETTER',
    'INSTAGRAM',
    'LINKEDIN',
    'YOUTUBE',
    'TIKTOK',
    'TWITTER_X',
    'PODCAST',
    'OTHER',
  ];
  const allPlacementTypes = [
    'FULL_FEATURE',
    'PRESS_RELEASE',
    'MENTION',
    'QUOTE',
    'BROADCAST_TV',
    'DIGITAL_TV',
  ];
  const allLlmAeo = ['YES', 'NO', 'MAYBE', 'DISCRETE'];

  await withBuyerClient(async conn => {
    await withStubbedFetch(
      () => jsonResponse({ records: [], total_records: 0 }),
      async calls => {
        const overLimitCases: Array<[string, Record<string, unknown>]> = [
          ['tags (101)', { tags: makeStrings(101, 'topic') }],
          ['audience_tags (101)', { audience_tags: makeStrings(101, 'aud') }],
          ['disclaimer_ids (101)', { disclaimer_ids: makeUuids(101) }],
          ['product_ids (101)', { product_ids: makeUuids(101) }],
          ['outlet_ids (51)', { outlet_ids: makeUuids(51) }],
          ['niches (11)', { niches: [...allNiches, 'CRYPTO'] }],
          ['channel_types (10)', { channel_types: [...allChannelTypes, 'WEBSITE'] }],
          ['placement_types (7)', { placement_types: [...allPlacementTypes, 'FULL_FEATURE'] }],
          ['llm_aeo (5)', { llm_aeo: [...allLlmAeo, 'YES'] }],
        ];

        for (const [label, filters] of overLimitCases) {
          const res = await conn.client.callTool({
            name: 'list_publications',
            arguments: { team_slug: 'acme-media', filters },
          });
          assert.equal(res.isError, true, `expected over-limit ${label} to be rejected locally`);
        }
        assert.equal(calls.length, 0);

        const boundaryCases: Array<[string, Record<string, unknown>]> = [
          ['tags (100)', { tags: makeStrings(100, 'topic') }],
          ['audience_tags (100)', { audience_tags: makeStrings(100, 'aud') }],
          ['disclaimer_ids (100)', { disclaimer_ids: makeUuids(100) }],
          ['product_ids (100)', { product_ids: makeUuids(100) }],
          ['outlet_ids (50)', { outlet_ids: makeUuids(50) }],
          ['niches (10)', { niches: allNiches }],
          ['channel_types (9)', { channel_types: allChannelTypes }],
          ['placement_types (6)', { placement_types: allPlacementTypes }],
          ['llm_aeo (4)', { llm_aeo: allLlmAeo }],
        ];

        for (const [label, filters] of boundaryCases) {
          const res = await conn.client.callTool({
            name: 'list_publications',
            arguments: { team_slug: 'acme-media', filters },
          });
          assert.equal(Boolean(res.isError), false, `expected boundary ${label} to succeed`);
        }
        assert.equal(calls.length, boundaryCases.length);
      }
    );
  });
});

test('list_publications accepts page=10000 and rejects page=10001 locally with 0 API calls', async () => {
  await withBuyerClient(async conn => {
    await withStubbedFetch(
      () => jsonResponse({ records: [], total_records: 0 }),
      async calls => {
        const rejected = await conn.client.callTool({
          name: 'list_publications',
          arguments: { team_slug: 'acme-media', page: 10_001 },
        });
        assert.equal(rejected.isError, true, 'expected page=10001 to be rejected locally');
        assert.equal(calls.length, 0);

        const accepted = await conn.client.callTool({
          name: 'list_publications',
          arguments: { team_slug: 'acme-media', page: 10_000 },
        });
        assert.equal(Boolean(accepted.isError), false, 'expected page=10000 to succeed');
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.url.searchParams.get('page'), '10000');
      }
    );
  });
});

test('list_publications rejects fractional DA/DR and out-of-range int4 TAT filters locally with 0 API calls', async () => {
  await withBuyerClient(async conn => {
    await withStubbedFetch(
      () => jsonResponse({ records: [], total_records: 0 }),
      async calls => {
        for (const badFilters of [
          { min_da: 50.5 },
          { max_da: 80.5 },
          { min_dr: 40.2 },
          { max_dr: 80.2 },
          { min_tat: 2_147_483_648 },
          { max_tat: 2_147_483_648 },
        ]) {
          const res = await conn.client.callTool({
            name: 'list_publications',
            arguments: { team_slug: 'acme-media', filters: badFilters },
          });
          assert.equal(
            res.isError,
            true,
            `expected ${JSON.stringify(badFilters)} to be rejected locally`
          );
        }
        assert.equal(calls.length, 0);

        const valid = await conn.client.callTool({
          name: 'list_publications',
          arguments: {
            team_slug: 'acme-media',
            filters: {
              min_da: 50,
              max_da: 80,
              min_dr: 40,
              max_dr: 80,
              min_tat: 0,
              max_tat: 2_147_483_647,
            },
          },
        });
        assert.equal(Boolean(valid.isError), false);
        assert.equal(calls.length, 1);
      }
    );
  });
});

const MEDIA_ACCESS_TEAM_SLUG = 'raintech';
const MEDIA_ACCESS_TEAM_PATH = `/teams/slug/${MEDIA_ACCESS_TEAM_SLUG}`;

for (const [name, input] of [
  ['list_publications', { team_slug: MEDIA_ACCESS_TEAM_SLUG }],
  ['get_publication', { team_slug: MEDIA_ACCESS_TEAM_SLUG, outlet_id: ids.outletId }],
] as const) {
  const callTool = async (responder: (request: RecordedRequest) => Response | Promise<Response>) =>
    withStubbedFetch(responder, async calls => {
      const tool = getProductTool(name);
      const schema = toInputSchema(tool.config.inputSchema);
      const error = await tool
        .handler(schema.parse(input) as Record<string, unknown>, oauthExtra())
        .then(
          () => undefined,
          (caught: unknown) => caught
        );
      return { calls, error };
    });

  const marketplaceForbidden = (request: RecordedRequest, team: Response) =>
    request.url.pathname === MEDIA_ACCESS_TEAM_PATH
      ? team
      : jsonResponse({ message: 'Insufficient permissions' }, 403);

  test(`${name} explains a 403 for an agency team that has not accepted the media-list NDA`, async () => {
    const { calls, error } = await callTool(request =>
      marketplaceForbidden(
        request,
        jsonResponse({
          name: 'Raintech',
          type: 'Agency',
          type_prefix: 'agency',
          has_media_list_access: false,
        })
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
      [calls[0]?.url.pathname, MEDIA_ACCESS_TEAM_PATH]
    );
    assert.match(calls[0]?.url.pathname ?? '', /\/outlets\/marketplace/);
  });

  test(`${name} explains a 403 for business and individual buyer teams that have not accepted the media-list NDA`, async () => {
    for (const buyerTeam of [
      {
        name: 'Acme',
        slug: 'acme',
        type: 'Business',
        type_prefix: 'business',
        has_media_list_access: false,
      },
      {
        name: 'Founder',
        slug: 'founder',
        type: 'Individual',
        type_prefix: 'individual',
        has_media_list_access: false,
      },
    ]) {
      const { error } = await callTool(request =>
        marketplaceForbidden(request, jsonResponse(buyerTeam))
      );

      assert.ok(error instanceof PresscartApiError, buyerTeam.type_prefix);
      assert.equal(error.status, 403, buyerTeam.type_prefix);
      assert.match(error.message, NDA_GUIDANCE, buyerTeam.type_prefix);
      assert.match(
        error.message,
        new RegExp(`https://app\\.presscart\\.test/${buyerTeam.slug}/marketplace`),
        buyerTeam.type_prefix
      );
    }
  });

  test(`${name} does not blame the NDA for a 403 on an untyped team without media list access`, async () => {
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

  test(`${name} directs callers to verify permissions when team lookup is rejected with a permanent 4xx`, async () => {
    for (const status of [400, 401, 403, 404, 422]) {
      const { calls, error } = await callTool(request =>
        marketplaceForbidden(request, jsonResponse({ message: 'Rejected' }, status))
      );

      assert.ok(error instanceof PresscartApiError, String(status));
      assert.equal(error.status, 403, String(status));
      assert.match(error.message, /^Presscart API request failed: 403 Forbidden\. /, String(status));
      assertDeniedTeamLookupGuidance(error.message, String(status));
      assert.equal(calls.length, 2, String(status));
    }
  });

  test(`${name} points to get_team when the 403 cannot be attributed due to transient lookup failure or omitted entitlement`, async () => {
    const cases: Array<[string, (request: RecordedRequest) => Response]> = [
      [
        '408 team lookup timeout',
        request => marketplaceForbidden(request, jsonResponse({ message: 'Request Timeout' }, 408)),
      ],
      [
        '429 team lookup rate limit',
        request =>
          marketplaceForbidden(request, jsonResponse({ message: 'Too Many Requests' }, 429)),
      ],
      [
        '500 team lookup',
        request => marketplaceForbidden(request, jsonResponse({ message: 'Server error' }, 500)),
      ],
      [
        'network error during team lookup',
        request => {
          if (request.url.pathname === MEDIA_ACCESS_TEAM_PATH) {
            throw new TypeError('fetch failed');
          }
          return jsonResponse({ message: 'Insufficient permissions' }, 403);
        },
      ],
      [
        '200 team response missing has_media_list_access',
        request => marketplaceForbidden(request, jsonResponse({})),
      ],
    ];

    for (const [label, responder] of cases) {
      const { calls, error } = await callTool(responder);

      assert.ok(error instanceof PresscartApiError, label);
      assert.equal(error.status, 403, label);
      assert.match(error.message, /^Presscart API request failed: 403 Forbidden\. /, label);
      assert.match(error.message, /Call get_team and check has_media_list_access/, label);
      assert.match(error.message, /relay get_team\.media_list_access_guidance/, label);
      assert.doesNotMatch(
        error.message,
        /If it is false, ask the user to sign in.*accept the media-list NDA/,
        label
      );
      assert.equal(calls.length, 2, label);
    }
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
  for (const name of ['list_publications', 'get_publication']) {
    const { description } = getProductTool(name).config;
    assert.match(description, /Requires media list access/, name);
    assert.match(description, /before calling, you can check get_team/, name);
    assert.match(description, /Follow the 403 error guidance/, name);
    assert.match(description, /get_team/, name);
    assert.match(description, /has_media_list_access/, name);
    assert.match(description, /media_list_access_guidance/, name);
    assert.match(description, /instead of retrying/, name);
    assert.doesNotMatch(description, /403.*get_team/, name);
  }
});
