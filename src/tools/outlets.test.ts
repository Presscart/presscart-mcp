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
const { CANONICAL_TOOL_OUTPUT_SCHEMAS } = await import('./output-schemas.js');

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

function buildIsoDates(count: number): string[] {
  const dates: string[] = [];
  const cursor = new Date(Date.UTC(2028, 0, 1));
  for (let i = 0; i < count; i += 1) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

test('get_outlet_publishing_schedule hits GET /teams/{slug}/outlets/{id}/publishing-schedule, validates inputs, and sanitizes sensitive fields', async () => {
  const tool = getTool('get_outlet_publishing_schedule');
  assert.equal(tool.config.title, 'Get Outlet Publishing Schedule');
  assert.equal(tool.config.annotations.readOnlyHint, true);
  assert.equal(tool.config.annotations.destructiveHint, false);
  assert.equal(
    tool.config.outputSchema,
    CANONICAL_TOOL_OUTPUT_SCHEMAS.get_outlet_publishing_schedule
  );
  assert.match(tool.config.description, /update_outlet_publishing_schedule/);
  assert.match(tool.config.description, /PUT/);

  const schema = toInputSchema(tool.config.inputSchema);
  const outletId = '44444444-4444-4444-8444-444444444444';
  assert.equal(schema.safeParse({ team_slug: '../other', outlet_id: outletId }).success, false);
  assert.equal(schema.safeParse({ team_slug: 'acme\u0000media', outlet_id: outletId }).success, false);
  assert.equal(schema.safeParse({ team_slug: 'acme-media', outlet_id: 'not-a-uuid' }).success, false);

  const configuredSchedule = {
    hold_ability: 'set_time',
    time_zone: 'America/New_York',
    weekly_days_off: [0, 6],
    dates_off: ['2026-12-25'],
  };
  const unconfiguredSchedule = {
    hold_ability: null,
    time_zone: null,
    weekly_days_off: [],
    dates_off: [],
  };

  let callIndex = 0;
  await withStubbedFetch(
    () => {
      callIndex += 1;
      if (callIndex === 1) {
        return jsonResponse({
          ...configuredSchedule,
          metadata: { internal: true },
          stripe_account_id: 'acct_secret_placeholder',
        });
      }
      return jsonResponse(unconfiguredSchedule);
    },
    async calls => {
      const configuredResult = await tool.handler(
        schema.parse({ team_slug: 'acme-media', outlet_id: outletId }) as Record<string, unknown>,
        oauthExtra()
      );
      const unconfiguredResult = await tool.handler(
        schema.parse({ team_slug: 'acme-media', outlet_id: outletId }) as Record<string, unknown>,
        oauthExtra()
      );

      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(
        calls[0]?.url.pathname,
        `/teams/acme-media/outlets/${outletId}/publishing-schedule`
      );
      assert.equal(calls[0]?.url.search, '');
      assert.equal(calls[0]?.headers.get('authorization'), 'Bearer internal-token-placeholder');
      assert.equal(calls[0]?.headers.get('x-presscart-oauth-grant-id'), 'grant-1');

      const configuredOutput = toolOutput(configuredResult);
      assert.deepEqual(configuredOutput, configuredSchedule);
      const keys = collectKeys(configuredOutput);
      assert.equal(keys.has('metadata'), false);
      assert.equal(keys.has('stripe_account_id'), false);

      assert.deepEqual(toolOutput(unconfiguredResult), unconfiguredSchedule);
    }
  );
});

test('update_outlet_publishing_schedule hits PUT /teams/{slug}/outlets/{id}/publishing-schedule, deduplicates/sorts arrays, and normalizes cannot_hold time_zone to null', async () => {
  const tool = getTool('update_outlet_publishing_schedule');
  assert.equal(tool.config.title, 'Update Outlet Publishing Schedule');
  assert.equal(tool.config.annotations.readOnlyHint, false);
  assert.equal(tool.config.annotations.destructiveHint, false);
  assert.equal(
    tool.config.outputSchema,
    CANONICAL_TOOL_OUTPUT_SCHEMAS.update_outlet_publishing_schedule
  );
  assert.match(tool.config.description, /PUT/);
  assert.match(tool.config.description, /get_outlet_publishing_schedule/);
  assert.match(tool.config.description, /set_time/);
  assert.match(tool.config.description, /day_only/);
  assert.match(tool.config.description, /cannot_hold/);
  assert.match(tool.config.description, /0 = Sunday/i);
  assert.match(tool.config.description, /6 = Saturday/i);
  assert.match(tool.config.description, /IANA/);

  const schema = toInputSchema(tool.config.inputSchema);
  const outletId = '55555555-5555-4555-8555-555555555555';

  await withStubbedFetch(
    request => {
      const sent = JSON.parse(String(request.body)) as Record<string, unknown>;
      return jsonResponse({ ...sent, metadata: { internal: true } });
    },
    async calls => {
      // 1. set_time with unsorted/duplicate weekly_days_off & dates_off + padded IANA tz + leap day
      const setTimeRes = await tool.handler(
        schema.parse({
          team_slug: 'acme-media',
          outlet_id: outletId,
          hold_ability: 'set_time',
          time_zone: '  America/New_York  ',
          weekly_days_off: [6, 0, 6, 3, 0],
          dates_off: ['2028-12-25', '2028-02-29', '2028-01-01', '2028-12-25'],
        }) as Record<string, unknown>,
        oauthExtra()
      );

      // 2. day_only with null time_zone
      await tool.handler(
        schema.parse({
          team_slug: 'acme-media',
          outlet_id: outletId,
          hold_ability: 'day_only',
          time_zone: null,
          weekly_days_off: [0, 6],
          dates_off: [],
        }) as Record<string, unknown>,
        oauthExtra()
      );

      // 3. cannot_hold normalizes any non-null time_zone (valid or arbitrary) to null
      await tool.handler(
        schema.parse({
          team_slug: 'acme-media',
          outlet_id: outletId,
          hold_ability: 'cannot_hold',
          time_zone: 'Europe/London',
          weekly_days_off: [],
          dates_off: [],
        }) as Record<string, unknown>,
        oauthExtra()
      );
      await tool.handler(
        schema.parse({
          team_slug: 'acme-media',
          outlet_id: outletId,
          hold_ability: 'cannot_hold',
          time_zone: 'Mars/Olympus',
          weekly_days_off: [],
          dates_off: [],
        }) as Record<string, unknown>,
        oauthExtra()
      );

      // 4. null hold_ability clears configuration (also accepts 366 unique dates + duplicates and deduplicates to 366)
      const allLeapYearDates = buildIsoDates(366);
      await tool.handler(
        schema.parse({
          team_slug: 'acme-media',
          outlet_id: outletId,
          hold_ability: null,
          time_zone: null,
          weekly_days_off: [0, 1, 2, 3, 4, 5, 0],
          dates_off: [...allLeapYearDates, allLeapYearDates[0]!, allLeapYearDates[10]!],
        }) as Record<string, unknown>,
        oauthExtra()
      );

      assert.equal(calls.length, 5);
      for (const call of calls) {
        assert.equal(call.method, 'PUT');
        assert.equal(
          call.url.pathname,
          `/teams/acme-media/outlets/${outletId}/publishing-schedule`
        );
        assert.equal(call.headers.get('authorization'), 'Bearer internal-token-placeholder');
        assert.equal(call.headers.get('x-presscart-oauth-grant-id'), 'grant-1');
      }

      assert.deepEqual(JSON.parse(String(calls[0]?.body)), {
        hold_ability: 'set_time',
        time_zone: 'America/New_York',
        weekly_days_off: [0, 3, 6],
        dates_off: ['2028-01-01', '2028-02-29', '2028-12-25'],
      });
      const setTimeOutput = toolOutput(setTimeRes);
      assert.deepEqual(setTimeOutput, {
        hold_ability: 'set_time',
        time_zone: 'America/New_York',
        weekly_days_off: [0, 3, 6],
        dates_off: ['2028-01-01', '2028-02-29', '2028-12-25'],
      });
      assert.equal(collectKeys(setTimeOutput).has('metadata'), false);

      assert.deepEqual(JSON.parse(String(calls[1]?.body)), {
        hold_ability: 'day_only',
        time_zone: null,
        weekly_days_off: [0, 6],
        dates_off: [],
      });

      assert.deepEqual(JSON.parse(String(calls[2]?.body)), {
        hold_ability: 'cannot_hold',
        time_zone: null,
        weekly_days_off: [],
        dates_off: [],
      });

      assert.deepEqual(JSON.parse(String(calls[3]?.body)), {
        hold_ability: 'cannot_hold',
        time_zone: null,
        weekly_days_off: [],
        dates_off: [],
      });

      assert.deepEqual(JSON.parse(String(calls[4]?.body)), {
        hold_ability: null,
        time_zone: null,
        weekly_days_off: [0, 1, 2, 3, 4, 5],
        dates_off: allLeapYearDates,
      });
    }
  );
});

test('update_outlet_publishing_schedule schema rejects invalid schedules at the MCP input boundary', () => {
  const tool = getTool('update_outlet_publishing_schedule');
  const schema = toInputSchema(tool.config.inputSchema);
  const outletId = '66666666-6666-4666-8666-666666666666';

  const validBase = {
    team_slug: 'acme-media',
    outlet_id: outletId,
    hold_ability: 'day_only',
    time_zone: 'America/New_York',
    weekly_days_off: [0, 6],
    dates_off: ['2026-12-25'],
  };

  assert.equal(schema.safeParse(validBase).success, true);
  assert.equal(schema.safeParse({ ...validBase, time_zone: 'UTC' }).success, true);
  assert.equal(schema.safeParse({ ...validBase, time_zone: '  Europe/London  ' }).success, true);
  // 366 distinct dates + duplicates are accepted because deduplication happens before enforcing the 366 cap.
  const dates366 = buildIsoDates(366);
  assert.equal(
    schema.safeParse({ ...validBase, dates_off: [...dates366, dates366[0]!] }).success,
    true
  );
  // cannot_hold skips time_zone validation because the handler normalizes time_zone to null.
  for (const tz of [null, 'Europe/London', 'Mars/Olympus', 'EST', '']) {
    assert.equal(
      schema.safeParse({ ...validBase, hold_ability: 'cannot_hold', time_zone: tz }).success,
      true,
      `expected valid cannot_hold with time_zone=${String(tz)}`
    );
  }

  const rejectedTimeZones = [
    'EST',
    'GMT',
    'US/Eastern',
    'america/new_york',
    'America/NEW_YORK',
    'Invalid/Zone',
    'Not/A_Zone',
  ];

  const invalidCases: Array<[string, Record<string, unknown>]> = [
    ['set_time with null time_zone', { ...validBase, hold_ability: 'set_time', time_zone: null }],
    ...(['set_time', 'day_only', null] as const).flatMap(holdAbility =>
      rejectedTimeZones.map(
        (tz): [string, Record<string, unknown>] => [
          `${String(holdAbility)} rejects ${tz}`,
          { ...validBase, hold_ability: holdAbility, time_zone: tz },
        ]
      )
    ),
    ['numeric UTC offset instead of IANA name', { ...validBase, time_zone: '+05:00' }],
    ['negative UTC offset instead of IANA name', { ...validBase, time_zone: '-05:00' }],
    ['empty string time_zone', { ...validBase, time_zone: '' }],
    ['whitespace time_zone', { ...validBase, time_zone: '   ' }],
    ['time_zone longer than 100 chars', { ...validBase, time_zone: `America/${'A'.repeat(95)}` }],
    ['null byte in time_zone', { ...validBase, time_zone: 'America/New_York\u0000' }],
    ['invalid hold_ability', { ...validBase, hold_ability: 'instant' }],
    ['all 7 days off', { ...validBase, weekly_days_off: [0, 1, 2, 3, 4, 5, 6] }],
    ['all 7 days off with duplicates', { ...validBase, weekly_days_off: [0, 1, 2, 3, 4, 5, 6, 0] }],
    ['negative weekday', { ...validBase, weekly_days_off: [-1] }],
    ['weekday 7 out of bounds', { ...validBase, weekly_days_off: [7] }],
    ['non-integer weekday', { ...validBase, weekly_days_off: [1.5] }],
    ['impossible date 2027-02-31', { ...validBase, dates_off: ['2027-02-31'] }],
    ['non-leap Feb 29 (2026)', { ...validBase, dates_off: ['2026-02-29'] }],
    ['impossible April 31', { ...validBase, dates_off: ['2026-04-31'] }],
    ['year 0050 rejected by Date.UTC calendar validation', { ...validBase, dates_off: ['0050-01-15'] }],
    ['year 0000 rejected by Date.UTC calendar validation', { ...validBase, dates_off: ['0000-01-01'] }],
    ['year 0099 rejected by Date.UTC calendar validation', { ...validBase, dates_off: ['0099-12-31'] }],
    ['month 13', { ...validBase, dates_off: ['2026-13-01'] }],
    ['day 00', { ...validBase, dates_off: ['2026-01-00'] }],
    ['non-ISO date format', { ...validBase, dates_off: ['12/25/2026'] }],
    ['null byte in date', { ...validBase, dates_off: ['2026-12-25\u0000'] }],
    ['more than 366 distinct dates off', { ...validBase, dates_off: buildIsoDates(367) }],
    ['invalid outlet_id', { ...validBase, outlet_id: 'not-a-uuid' }],
    ['null byte in outlet_id', { ...validBase, outlet_id: `${outletId}\u0000` }],
    ['invalid team_slug', { ...validBase, team_slug: '../escape' }],
    ['missing weekly_days_off', { team_slug: 'acme-media', outlet_id: outletId, hold_ability: 'day_only', time_zone: null, dates_off: [] }],
    ['missing dates_off', { team_slug: 'acme-media', outlet_id: outletId, hold_ability: 'day_only', time_zone: null, weekly_days_off: [] }],
  ];

  for (const [label, payload] of invalidCases) {
    assert.equal(schema.safeParse(payload).success, false, `expected invalid: ${label}`);
  }
});

test('outlet publishing schedule tools work over in-memory McpServer with PostHog analytics enabled', async () => {
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_schedule_key',
    host: 'https://posthog.presscart.test',
  });
  const server = createPresscartMcpServer(
    { getSessionAuthInfo: () => oauthExtra().authInfo, hasPublisherTeam: true },
    analytics
  );
  const { client, close } = await connectInMemoryClient(server);
  const outletId = '77777777-7777-4777-8777-777777777777';

  try {
    await withStubbedFetch(
      request => {
        if (request.url.origin === 'https://posthog.presscart.test') {
          return jsonResponse({ status: 1, results: {} });
        }
        if (request.method === 'GET') {
          return jsonResponse({
            hold_ability: null,
            time_zone: null,
            weekly_days_off: [],
            dates_off: [],
          });
        }
        return jsonResponse(JSON.parse(String(request.body)));
      },
      async calls => {
        const getResult = await client.callTool({
          name: 'get_outlet_publishing_schedule',
          arguments: {
            team_slug: 'acme-media',
            outlet_id: outletId,
            context: 'Read publishing schedule',
          },
        });
        assert.notEqual(getResult.isError, true);
        assert.deepEqual(getResult.structuredContent, {
          hold_ability: null,
          time_zone: null,
          weekly_days_off: [],
          dates_off: [],
        });

        const invalidUpdate = await client.callTool({
          name: 'update_outlet_publishing_schedule',
          arguments: {
            team_slug: 'acme-media',
            outlet_id: outletId,
            hold_ability: 'set_time',
            time_zone: null,
            weekly_days_off: [],
            dates_off: [],
            context: 'Try invalid schedule',
          },
        });
        assert.equal(invalidUpdate.isError, true);

        const validUpdate = await client.callTool({
          name: 'update_outlet_publishing_schedule',
          arguments: {
            team_slug: 'acme-media',
            outlet_id: outletId,
            hold_ability: 'set_time',
            time_zone: 'America/New_York',
            weekly_days_off: [6, 0],
            dates_off: ['2026-12-25', '2026-07-04'],
            context: 'Configure schedule',
            llm_model: 'claude-sonnet-4-6',
            conversation_id: 'ses_sched_1',
          },
        });
        assert.notEqual(validUpdate.isError, true);
        assert.deepEqual(validUpdate.structuredContent, {
          hold_ability: 'set_time',
          time_zone: 'America/New_York',
          weekly_days_off: [0, 6],
          dates_off: ['2026-07-04', '2026-12-25'],
        });

        const presscartCalls = calls.filter(c => c.url.origin === 'https://api.presscart.test');
        assert.equal(presscartCalls.length, 2);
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
