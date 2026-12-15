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

const { createPresscartMcpServer } = await import('../server.js');
const { registerOutletChannelTools } = await import('./outlet-channels.js');
const { placementTypeSchema } = await import('./schemas.js');

const getTool = (name: string) =>
  getRegisteredTool<ToolInputSchema>(registerOutletChannelTools, name);

const ids = {
  activeDisclaimerId: '33333333-3333-4333-8333-333333333333',
  archivedDisclaimerId: '44444444-4444-4444-8444-444444444444',
};

test('list_disclaimers hits GET /outlet-disclaimers with OAuth auth, maps query filters, strips archived records, and preserves pagination metadata', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        records: [
          {
            id: ids.activeDisclaimerId,
            name: 'Sponsored Content',
            prefix: 'sponsored',
            description: 'Marked as sponsored.',
            deleted_at: null,
            metadata: { internal: true },
          },
          {
            id: ids.archivedDisclaimerId,
            name: 'Archived Disclaimer',
            prefix: 'old',
            description: 'No longer available.',
            deleted_at: '2026-01-15T12:00:00.000Z',
          },
        ],
        total_records: 18,
        total_pages: 2,
        current_page: 1,
        next_page: 2,
        previous_page: null,
      }),
    async calls => {
      const tool = getTool('list_disclaimers');
      assert.equal(tool.config.title, 'List Disclaimers');
      assert.equal(tool.config.annotations.readOnlyHint, true);
      assert.match(tool.config.description, /Archived disclaimers are never included/);
      assert.match(tool.config.description, /include_archived is not supported/);
      assert.match(tool.config.description, /ignored when fetch_all=true/i);
      assert.match(tool.config.description, /MCP OAuth/);
      assert.match(tool.config.description, /prefix/);
      assert.match(tool.config.description, /create_outlet_channel/);
      assert.match(tool.config.description, /update_outlet_channel/);

      const schema = toInputSchema(tool.config.inputSchema);
      assert.equal(schema.safeParse({ include_archived: true }).success, false);

      const parsed = schema.parse({
        limit: 50,
        page: 1,
        sort_by: 'name',
        order_by: 'desc',
        fetch_all: true,
      }) as Record<string, unknown>;

      const result = await tool.handler(parsed, oauthExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, '/outlet-disclaimers');
      assert.equal(calls[0]?.headers.get('authorization'), 'Bearer internal-token-placeholder');
      assert.equal(calls[0]?.headers.get('x-presscart-oauth-grant-id'), 'grant-1');
      assert.equal(calls[0]?.url.searchParams.get('limit'), '50');
      assert.equal(calls[0]?.url.searchParams.get('page'), '1');
      assert.equal(calls[0]?.url.searchParams.get('sort_by'), 'name');
      assert.equal(calls[0]?.url.searchParams.get('order_by'), 'desc');
      assert.equal(calls[0]?.url.searchParams.get('filters[fetch_all]'), 'true');
      assert.equal(calls[0]?.url.searchParams.has('include_archived'), false);
      assert.equal(calls[0]?.url.searchParams.has('filters[include_archived]'), false);

      const output = toolOutput(result);
      assert.deepEqual(output, {
        records: [
          {
            id: ids.activeDisclaimerId,
            name: 'Sponsored Content',
            prefix: 'sponsored',
            description: 'Marked as sponsored.',
            deleted_at: null,
          },
        ],
        total_records: 18,
        total_pages: 2,
        current_page: 1,
        next_page: 2,
        previous_page: null,
      });
      assert.equal(collectKeys(output).has('metadata'), false);
    }
  );
});

test('list_disclaimers omits undefined params, validates sort_by, serializes fetch_all=false, and filters archived records from bare arrays', async () => {
  const tool = getTool('list_disclaimers');
  const schema = toInputSchema(tool.config.inputSchema);

  assert.equal(schema.safeParse({ fetch_all: 'true' }).success, false);
  assert.equal(schema.safeParse({ sort_by: 'deleted_at' }).success, false);
  assert.equal(schema.safeParse({ include_archived: false }).success, false);

  for (const sortBy of [
    'id',
    'name',
    'prefix',
    'description',
    'created_at',
    'updated_at',
  ] as const) {
    assert.equal((schema.parse({ sort_by: sortBy }) as Record<string, unknown>).sort_by, sortBy);
  }

  await withStubbedFetch(
    request => {
      if (request.url.searchParams.get('filters[fetch_all]') === 'true') {
        return jsonResponse([
          {
            id: ids.activeDisclaimerId,
            name: 'Sponsored Content',
            prefix: 'sponsored',
            description: 'Marked as sponsored.',
            deleted_at: null,
            metadata: { internal: true },
          },
          {
            id: ids.archivedDisclaimerId,
            name: 'Archived Disclaimer',
            prefix: 'old',
            description: 'No longer available.',
            deleted_at: '2026-01-15T12:00:00.000Z',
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
      assert.equal(calls[0]?.url.pathname, '/outlet-disclaimers');
      assert.equal(calls[0]?.url.search, '');

      assert.equal(calls[1]?.url.pathname, '/outlet-disclaimers');
      assert.equal(calls[1]?.url.searchParams.get('filters[fetch_all]'), 'false');
      assert.equal(calls[1]?.url.searchParams.has('include_archived'), false);

      const arrayOutput = toolArrayOutput(bareArrayResult);
      assert.deepEqual(arrayOutput, [
        {
          id: ids.activeDisclaimerId,
          name: 'Sponsored Content',
          prefix: 'sponsored',
          description: 'Marked as sponsored.',
          deleted_at: null,
        },
      ]);
      assert.equal(collectKeys(arrayOutput).has('metadata'), false);
    }
  );
});

test('list_disclaimers over in-memory MCP rejects include_archived and invalid sort_by before fetch and filters bare-array archived records', async () => {
  const server = createPresscartMcpServer({
    getSessionAuthInfo: () => oauthExtra().authInfo,
  });
  const { client, close } = await connectInMemoryClient(server);

  try {
    await withStubbedFetch(
      () =>
        jsonResponse([
          {
            id: ids.activeDisclaimerId,
            name: 'Sponsored Content',
            prefix: 'sponsored',
            description: 'Marked as sponsored.',
            deleted_at: null,
          },
          {
            id: ids.archivedDisclaimerId,
            name: 'Archived Disclaimer',
            prefix: 'old',
            description: 'No longer available.',
            deleted_at: '2026-01-15T12:00:00.000Z',
          },
        ]),
      async calls => {
        const archivedResult = await client.callTool({
          name: 'list_disclaimers',
          arguments: { include_archived: true },
        });
        assert.equal(archivedResult.isError, true);
        assert.equal(calls.length, 0);

        const invalidSortResult = await client.callTool({
          name: 'list_disclaimers',
          arguments: { sort_by: 'deleted_at' },
        });
        assert.equal(invalidSortResult.isError, true);
        assert.equal(calls.length, 0);

        const validResult = await client.callTool({
          name: 'list_disclaimers',
          arguments: { fetch_all: true },
        });
        assert.notEqual(validResult.isError, true);
        assert.equal(calls.length, 1);
        assert.deepEqual(validResult.structuredContent, {
          records: [
            {
              id: ids.activeDisclaimerId,
              name: 'Sponsored Content',
              prefix: 'sponsored',
              description: 'Marked as sponsored.',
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

test('create_outlet_channel and update_outlet_channel descriptions instruct callers to use list_disclaimers for active disclaimer_id UUIDs', () => {
  const createDescription = getTool('create_outlet_channel').config.description;
  const updateDescription = getTool('update_outlet_channel').config.description;

  assert.match(createDescription, /list_disclaimers/);
  assert.match(createDescription, /disclaimer_id/);
  assert.match(updateDescription, /list_disclaimers/);
  assert.match(updateDescription, /disclaimer_id/);
});

test('placementTypeSchema and outlet channel tools accept BROADCAST_TV and DIGITAL_TV and reject LISTICLE', () => {
  const validPlacementTypes = [
    'FULL_FEATURE',
    'PRESS_RELEASE',
    'MENTION',
    'QUOTE',
    'BROADCAST_TV',
    'DIGITAL_TV',
  ] as const;

  for (const placementType of validPlacementTypes) {
    assert.equal(placementTypeSchema.safeParse(placementType).success, true, placementType);
  }
  assert.equal(placementTypeSchema.safeParse('LISTICLE').success, false);

  const createSchema = toInputSchema(getTool('create_outlet_channel').config.inputSchema);
  const updateSchema = toInputSchema(getTool('update_outlet_channel').config.inputSchema);
  const outletId = '55555555-5555-4555-8555-555555555555';
  const channelId = '66666666-6666-4666-8666-666666666666';

  for (const placementType of ['BROADCAST_TV', 'DIGITAL_TV', null] as const) {
    assert.equal(
      createSchema.safeParse({
        team_slug: 'acme-media',
        outlet_id: outletId,
        channel_type: 'OTHER',
        placement_type: placementType,
      }).success,
      true,
      `create ${String(placementType)}`
    );
    assert.equal(
      updateSchema.safeParse({
        team_slug: 'acme-media',
        outlet_id: outletId,
        channel_id: channelId,
        placement_type: placementType,
      }).success,
      true,
      `update ${String(placementType)}`
    );
  }

  assert.equal(
    createSchema.safeParse({
      team_slug: 'acme-media',
      outlet_id: outletId,
      channel_type: 'WEBSITE',
      placement_type: 'LISTICLE',
    }).success,
    false
  );
  assert.equal(
    updateSchema.safeParse({
      team_slug: 'acme-media',
      outlet_id: outletId,
      channel_id: channelId,
      placement_type: 'LISTICLE',
    }).success,
    false
  );

  const createDescription = getTool('create_outlet_channel').config.description;
  const serializedCreateSchema = JSON.stringify(getTool('create_outlet_channel').config.inputSchema);
  assert.doesNotMatch(createDescription, /Non-website channels should use placement_type=null/i);
  assert.doesNotMatch(serializedCreateSchema, /Use null for non-website channels/i);
  assert.match(createDescription, /BROADCAST_TV/);
  assert.match(createDescription, /DIGITAL_TV/);
});
