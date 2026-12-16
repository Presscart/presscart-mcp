import assert from 'node:assert/strict';
import test from 'node:test';

import { connectInMemoryClient } from '../directory/mcp-client.fixtures.js';
import {
  collectKeys,
  getRegisteredTool,
  jsonResponse,
  oauthExtra,
  toInputSchema,
  toolArrayOutput,
  toolOutput,
  withStubbedFetch,
  type ToolInputSchema,
} from './tool-test.fixtures.js';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';

const { createPostHogMcpClient } = await import('../analytics.js');
const { createPresscartMcpServer } = await import('../server.js');
const { registerOutletTools } = await import('./outlets.js');

const getTool = (name: string) => getRegisteredTool<ToolInputSchema>(registerOutletTools, name);

const ids = {
  activeTagId: '11111111-1111-4111-8111-111111111111',
  archivedTagId: '22222222-2222-4222-8222-222222222222',
};

test('list_tags hits GET /tags with OAuth auth, maps query filters, filters archived records, and preserves pagination metadata', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        records: [
          {
            id: ids.activeTagId,
            name: 'Technology',
            prefix: 'tech',
            category: 'TOPIC',
            deleted_at: null,
            metadata: { internal: true },
          },
          {
            id: ids.archivedTagId,
            name: 'Retired Tag',
            prefix: 'retired',
            category: 'TOPIC',
            deleted_at: '2026-02-01T00:00:00.000Z',
          },
        ],
        total_records: 42,
        total_pages: 2,
        current_page: 2,
        next_page: null,
        previous_page: 1,
      }),
    async calls => {
      const tool = getTool('list_tags');
      assert.equal(tool.config.title, 'List Tags');
      assert.equal(tool.config.annotations.readOnlyHint, true);
      assert.match(tool.config.description, /Archived tags are never included/);
      assert.match(tool.config.description, /include_archived is not supported/);
      assert.match(tool.config.description, /ignored when fetch_all=true/i);
      assert.match(tool.config.description, /MCP OAuth/);
      assert.match(tool.config.description, /direct API-key auth returns tag names only/i);
      assert.match(tool.config.description, /create_outlet/);
      assert.match(tool.config.description, /update_outlet/);

      const schema = toInputSchema(tool.config.inputSchema);
      assert.equal(schema.safeParse({ include_archived: true }).success, false);

      const parsed = schema.parse({
        limit: 25,
        page: 2,
        sort_by: 'name',
        order_by: 'asc',
        search: '  Tech  ',
        category: 'TOPIC',
        fetch_all: true,
      }) as Record<string, unknown>;

      const result = await tool.handler(parsed, oauthExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, '/tags');
      assert.equal(calls[0]?.headers.get('authorization'), 'Bearer internal-token-placeholder');
      assert.equal(calls[0]?.headers.get('x-presscart-oauth-grant-id'), 'grant-1');
      assert.equal(calls[0]?.url.searchParams.get('limit'), '25');
      assert.equal(calls[0]?.url.searchParams.get('page'), '2');
      assert.equal(calls[0]?.url.searchParams.get('sort_by'), 'name');
      assert.equal(calls[0]?.url.searchParams.get('order_by'), 'asc');
      assert.equal(calls[0]?.url.searchParams.get('filters[search]'), 'Tech');
      assert.equal(calls[0]?.url.searchParams.get('filters[category]'), 'TOPIC');
      assert.equal(calls[0]?.url.searchParams.get('filters[fetch_all]'), 'true');
      assert.equal(calls[0]?.url.searchParams.has('include_archived'), false);
      assert.equal(calls[0]?.url.searchParams.has('filters[include_archived]'), false);

      const output = toolOutput(result);
      assert.deepEqual(output, {
        records: [
          {
            id: ids.activeTagId,
            name: 'Technology',
            prefix: 'tech',
            category: 'TOPIC',
            deleted_at: null,
          },
        ],
        total_records: 42,
        total_pages: 2,
        current_page: 2,
        next_page: null,
        previous_page: 1,
      });
      assert.equal(collectKeys(output).has('metadata'), false);
    }
  );
});

test('list_tags omits undefined params, supports fetch_all=false, validates sort_by/category, and filters archived tags from bare arrays', async () => {
  const tool = getTool('list_tags');
  const schema = toInputSchema(tool.config.inputSchema);

  assert.equal(schema.safeParse({ category: 'INDUSTRY' }).success, false);
  assert.equal(schema.safeParse({ search: '   ' }).success, false);
  assert.equal(schema.safeParse({ sort_by: 'deleted_at' }).success, false);
  assert.equal(schema.safeParse({ include_archived: false }).success, false);

  for (const category of ['TOPIC', 'AUDIENCE', 'LOCATION', 'ROLE', 'COMPANY_SIZE'] as const) {
    assert.equal((schema.parse({ category }) as Record<string, unknown>).category, category);
  }
  for (const sortBy of ['id', 'name', 'prefix', 'category', 'created_at', 'updated_at'] as const) {
    assert.equal((schema.parse({ sort_by: sortBy }) as Record<string, unknown>).sort_by, sortBy);
  }

  await withStubbedFetch(
    request => {
      if (request.url.searchParams.get('filters[fetch_all]') === 'true') {
        return jsonResponse([
          {
            id: ids.activeTagId,
            name: 'Technology',
            prefix: 'tech',
            category: 'TOPIC',
            deleted_at: null,
            metadata: { internal: true },
          },
          {
            id: ids.archivedTagId,
            name: 'Retired Tag',
            prefix: 'retired',
            category: 'TOPIC',
            deleted_at: '2026-02-01T00:00:00.000Z',
          },
        ]);
      }
      return jsonResponse({ records: [], total_records: 0 });
    },
    async calls => {
      await tool.handler(schema.parse({}) as Record<string, unknown>, oauthExtra());
      await tool.handler(schema.parse({ fetch_all: false }) as Record<string, unknown>, oauthExtra());
      const bareArrayResult = await tool.handler(
        schema.parse({ fetch_all: true }) as Record<string, unknown>,
        oauthExtra()
      );

      assert.equal(calls.length, 3);
      assert.equal(calls[0]?.url.pathname, '/tags');
      assert.equal(calls[0]?.url.search, '');

      assert.equal(calls[1]?.url.pathname, '/tags');
      assert.equal(calls[1]?.url.searchParams.get('filters[fetch_all]'), 'false');
      assert.equal(calls[1]?.url.searchParams.has('include_archived'), false);

      const arrayOutput = toolArrayOutput(bareArrayResult);
      assert.deepEqual(arrayOutput, [
        {
          id: ids.activeTagId,
          name: 'Technology',
          prefix: 'tech',
          category: 'TOPIC',
          deleted_at: null,
        },
      ]);
      assert.equal(collectKeys(arrayOutput).has('metadata'), false);
    }
  );
});

test('list_tags over in-memory MCP rejects include_archived and invalid sort_by before fetch and filters bare-array archived records', async () => {
  const server = createPresscartMcpServer({
    getSessionAuthInfo: () => oauthExtra().authInfo,
  });
  const { client, close } = await connectInMemoryClient(server);

  try {
    await withStubbedFetch(
      () =>
        jsonResponse([
          {
            id: ids.activeTagId,
            name: 'Technology',
            prefix: 'tech',
            category: 'TOPIC',
            deleted_at: null,
          },
          {
            id: ids.archivedTagId,
            name: 'Retired Tag',
            prefix: 'retired',
            category: 'TOPIC',
            deleted_at: '2026-02-01T00:00:00.000Z',
          },
        ]),
      async calls => {
        const archivedResult = await client.callTool({
          name: 'list_tags',
          arguments: { include_archived: true },
        });
        assert.equal(archivedResult.isError, true);
        assert.equal(calls.length, 0);

        const invalidSortResult = await client.callTool({
          name: 'list_tags',
          arguments: { sort_by: 'deleted_at' },
        });
        assert.equal(invalidSortResult.isError, true);
        assert.equal(calls.length, 0);

        const validResult = await client.callTool({
          name: 'list_tags',
          arguments: { fetch_all: true },
        });
        assert.notEqual(validResult.isError, true);
        assert.equal(calls.length, 1);
        assert.deepEqual(validResult.structuredContent, {
          records: [
            {
              id: ids.activeTagId,
              name: 'Technology',
              prefix: 'tech',
              category: 'TOPIC',
              deleted_at: null,
            },
          ],
        });
      }
    );
  } finally {
    await close();
  }
});

test('list_tags with PostHog analytics enabled accepts injected context param while still rejecting unknown fields before fetch', async () => {
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_list_tags_key',
    host: 'https://posthog.presscart.test',
  });
  const server = createPresscartMcpServer(
    { getSessionAuthInfo: () => oauthExtra().authInfo },
    analytics
  );
  const { client, close } = await connectInMemoryClient(server);

  try {
    const listed = await client.listTools();
    const listTagsTool = listed.tools.find(tool => tool.name === 'list_tags');
    assert.ok(listTagsTool);
    const props = (listTagsTool.inputSchema.properties ?? {}) as Record<string, unknown>;
    assert.equal('context' in props, true);
    assert.equal('llm_model' in props, true);
    assert.equal('conversation_id' in props, true);
    assert.equal('include_archived' in props, false);

    await withStubbedFetch(
      request => {
        if (request.url.origin === 'https://posthog.presscart.test') {
          return jsonResponse({ status: 1, results: {} });
        }
        return jsonResponse({
          records: [
            {
              id: ids.activeTagId,
              name: 'Technology',
              prefix: 'tech',
              category: 'TOPIC',
              deleted_at: null,
            },
          ],
          total_records: 1,
        });
      },
      async calls => {
        const result = await client.callTool({
          name: 'list_tags',
          arguments: {
            context: 'Find tech tags',
          },
        });
        assert.notEqual(result.isError, true);

        const withAllAnalyticsParams = await client.callTool({
          name: 'list_tags',
          arguments: {
            search: 'Tech',
            context: 'Find tech tags',
            llm_model: 'claude-sonnet-4-6',
            conversation_id: 'ses_test_123',
          },
        });
        assert.notEqual(withAllAnalyticsParams.isError, true);

        const presscartCalls = calls.filter(
          call => call.url.origin === 'https://api.presscart.test'
        );
        assert.equal(presscartCalls.length, 2);
        assert.equal(presscartCalls[0]?.url.pathname, '/tags');
        assert.equal(presscartCalls[0]?.url.search, '');
        assert.equal(presscartCalls[1]?.url.pathname, '/tags');
        assert.equal(presscartCalls[1]?.url.searchParams.get('filters[search]'), 'Tech');
        assert.deepEqual(withAllAnalyticsParams.structuredContent, {
          records: [
            {
              id: ids.activeTagId,
              name: 'Technology',
              prefix: 'tech',
              category: 'TOPIC',
              deleted_at: null,
            },
          ],
          total_records: 1,
        });

        const rejected = await client.callTool({
          name: 'list_tags',
          arguments: {
            context: 'Find archived tags',
            include_archived: true,
          },
        });
        assert.equal(rejected.isError, true);
        const presscartCallsAfterReject = calls.filter(
          call => call.url.origin === 'https://api.presscart.test'
        );
        assert.equal(presscartCallsAfterReject.length, 2);
      }
    );
  } finally {
    await close();
    await withStubbedFetch(
      () => jsonResponse({ status: 1, results: {} }),
      async () => {
        await analytics.shutdown();
      }
    );
  }
});

test('get_publisher_scoreboard hits GET /teams/{slug}/overview/scoreboard with OAuth auth, documents units, handles period, and sanitizes sensitive fields', async () => {
  const tool = getTool('get_publisher_scoreboard');
  assert.equal(tool.config.title, 'Get Publisher Scoreboard');
  assert.equal(tool.config.annotations.readOnlyHint, true);
  assert.match(tool.config.description, /is_publisher=true/);
  assert.match(tool.config.description, /list_teams/);
  assert.match(tool.config.description, /earned_in_period_minor/);
  assert.match(tool.config.description, /owed_balance_minor/);
  assert.match(tool.config.description, /paid_in_period_minor/);
  assert.match(tool.config.description, /USD cents/i);
  assert.match(tool.config.description, /100 bps = 1%/);
  assert.match(tool.config.description, /null when the cohort is empty/i);

  const schema = toInputSchema(tool.config.inputSchema);
  assert.equal(schema.safeParse({ team_slug: 'acme-media', period: 'last30Days' }).success, false);
  assert.equal(schema.safeParse({ team_slug: '../other' }).success, false);

  const safeScoreboard = {
    generated_at: '2026-04-01T12:00:00.000Z',
    period: {
      selection: 'sevenDays',
      from: '2026-03-25T00:00:00.000Z',
      to: '2026-04-01T00:00:00.000Z',
      comparison_from: '2026-03-18T00:00:00.000Z',
      comparison_to: '2026-03-25T00:00:00.000Z',
      timezone: 'UTC',
      label: 'Last 7 days',
      comparison_label: 'Previous 7 days',
    },
    fulfillment: {
      total_items: 12,
      published_items: 10,
      overdue_items: 1,
      action_required_queue: {
        total: 2,
        awaiting_review: 1,
        overdue: 1,
      },
      turnaround: {
        median_hours: 36,
        on_time_rate_bps: 9167,
        comparison_on_time_rate_bps: null,
      },
      live_link_health: {
        checked_items: 10,
        healthy_items: 9,
        failing_items: 1,
        healthy_rate_bps: 9000,
      },
    },
    payables: {
      currency: 'USD',
      earned_in_period_minor: 450000,
      owed_balance_minor: 150000,
      paid_in_period_minor: 300000,
    },
    alarms: [
      {
        code: 'LIVE_LINK_DOWN',
        severity: 'warning',
        count: 1,
      },
    ],
  };

  await withStubbedFetch(
    () =>
      jsonResponse({
        ...safeScoreboard,
        stripe_account_id: 'acct_secret_placeholder',
        contact_email: 'ops@publisher.example',
        metadata: { internal: true },
      }),
    async calls => {
      const defaultResult = await tool.handler(
        schema.parse({ team_slug: 'acme-media' }) as Record<string, unknown>,
        oauthExtra()
      );
      const sevenDaysResult = await tool.handler(
        schema.parse({ team_slug: 'acme-media', period: 'sevenDays' }) as Record<string, unknown>,
        oauthExtra()
      );
      await tool.handler(
        schema.parse({ team_slug: 'acme-media', period: 'today' }) as Record<string, unknown>,
        oauthExtra()
      );
      await tool.handler(
        schema.parse({ team_slug: 'acme-media', period: 'monthToDate' }) as Record<string, unknown>,
        oauthExtra()
      );

      assert.equal(calls.length, 4);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, '/teams/acme-media/overview/scoreboard');
      assert.equal(calls[0]?.url.search, '');
      assert.equal(calls[0]?.headers.get('authorization'), 'Bearer internal-token-placeholder');
      assert.equal(calls[0]?.headers.get('x-presscart-oauth-grant-id'), 'grant-1');

      assert.equal(calls[1]?.url.pathname, '/teams/acme-media/overview/scoreboard');
      assert.equal(calls[1]?.url.searchParams.get('period'), 'sevenDays');
      assert.equal(calls[2]?.url.searchParams.get('period'), 'today');
      assert.equal(calls[3]?.url.searchParams.get('period'), 'monthToDate');

      for (const result of [defaultResult, sevenDaysResult]) {
        const output = toolOutput(result);
        assert.deepEqual(output, safeScoreboard);
        const keys = collectKeys(output);
        assert.equal(keys.has('stripe_account_id'), false);
        assert.equal(keys.has('contact_email'), false);
        assert.equal(keys.has('metadata'), false);
      }
    }
  );
});

test('create_outlet and update_outlet descriptions instruct callers to use list_tags and note optional is_indexed', () => {
  const createDescription = getTool('create_outlet').config.description;
  const updateDescription = getTool('update_outlet').config.description;

  assert.match(createDescription, /list_tags/);
  assert.match(createDescription, /tag_id/);
  assert.match(createDescription, /is_indexed.*optional/i);
  assert.match(createDescription, /Google indexing automatically/i);
  assert.match(updateDescription, /list_tags/);
  assert.match(updateDescription, /tag_id/);
  assert.match(updateDescription, /is_indexed.*optional/i);
  assert.match(updateDescription, /Google indexing automatically/i);
});

test('create_outlet and update_outlet accept payloads omitting is_indexed and still accept boolean is_indexed', async () => {
  const createTool = getTool('create_outlet');
  const updateTool = getTool('update_outlet');
  const createSchema = toInputSchema(createTool.config.inputSchema);
  const updateSchema = toInputSchema(updateTool.config.inputSchema);
  const outletId = '33333333-3333-4333-8333-333333333333';

  const basePayload = {
    team_slug: 'acme-media',
    name: 'Acme Daily',
    description: 'Independent tech publication',
    logo: null,
    website_url: 'https://acmedaily.example',
    country: 'US',
    state: 'NY',
    city: 'New York',
    has_author: true,
    has_date: true,
    tags: [{ tag_id: ids.activeTagId }],
  };

  assert.equal(createSchema.safeParse(basePayload).success, true);
  assert.equal(createSchema.safeParse({ ...basePayload, is_indexed: true }).success, true);
  assert.equal(createSchema.safeParse({ ...basePayload, is_indexed: false }).success, true);
  assert.equal(createSchema.safeParse({ ...basePayload, is_indexed: 'true' }).success, false);
  assert.equal(createSchema.safeParse({ ...basePayload, is_indexed: null }).success, false);

  const updateBasePayload = { ...basePayload, outlet_id: outletId };
  assert.equal(updateSchema.safeParse(updateBasePayload).success, true);
  assert.equal(updateSchema.safeParse({ ...updateBasePayload, is_indexed: true }).success, true);
  assert.equal(updateSchema.safeParse({ ...updateBasePayload, is_indexed: false }).success, true);
  assert.equal(updateSchema.safeParse({ ...updateBasePayload, is_indexed: 'false' }).success, false);
  assert.equal(updateSchema.safeParse({ ...updateBasePayload, is_indexed: null }).success, false);

  await withStubbedFetch(
    () => jsonResponse({ id: outletId, name: 'Acme Daily' }),
    async calls => {
      await createTool.handler(createSchema.parse(basePayload) as Record<string, unknown>, oauthExtra());
      await createTool.handler(
        createSchema.parse({ ...basePayload, is_indexed: true }) as Record<string, unknown>,
        oauthExtra()
      );
      await updateTool.handler(
        updateSchema.parse(updateBasePayload) as Record<string, unknown>,
        oauthExtra()
      );
      await updateTool.handler(
        updateSchema.parse({ ...updateBasePayload, is_indexed: false }) as Record<string, unknown>,
        oauthExtra()
      );

      assert.equal(calls.length, 4);

      const createWithoutIndexed = JSON.parse(String(calls[0]?.body)) as Record<string, unknown>;
      assert.equal(calls[0]?.method, 'POST');
      assert.equal(calls[0]?.url.pathname, '/teams/acme-media/outlets');
      assert.equal(Object.hasOwn(createWithoutIndexed, 'is_indexed'), false);

      const createWithIndexed = JSON.parse(String(calls[1]?.body)) as Record<string, unknown>;
      assert.equal(createWithIndexed.is_indexed, true);

      const updateWithoutIndexed = JSON.parse(String(calls[2]?.body)) as Record<string, unknown>;
      assert.equal(calls[2]?.method, 'PUT');
      assert.equal(calls[2]?.url.pathname, `/teams/acme-media/outlets/${outletId}`);
      assert.equal(Object.hasOwn(updateWithoutIndexed, 'is_indexed'), false);

      const updateWithIndexed = JSON.parse(String(calls[3]?.body)) as Record<string, unknown>;
      assert.equal(updateWithIndexed.is_indexed, false);
    }
  );
});
