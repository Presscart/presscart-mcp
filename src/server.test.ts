import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';
delete process.env.PRESSCART_APP_URL;

const { createPostHogMcpClient } = await import('./analytics.js');
const { createDirectoryMcpServer, createPresscartMcpServer } = await import('./server.js');
const { DIRECTORY_PROFILES, DIRECTORY_PROFILE_IDS, STAGE_A_TOOLS } = await import(
  './directory/policy.js'
);
const { DIRECTORY_SERVER_INSTRUCTIONS } = await import('./directory/instructions.js');
const { connectInMemoryClient, readTextContent, withStubbedFetch, jsonResponse } = await import(
  './directory/mcp-client.fixtures.js'
);

// Snapshot of every tool the legacy /mcp server registers today (src/tools/*.ts),
// in registration order. Directory work must not change this list.
const LEGACY_TOOL_NAMES = [
  'get_user',
  'list_teams',
  'get_team',
  'list_profiles',
  'get_profile',
  'update_profile',
  'list_folders',
  'create_folder',
  'rename_folder',
  'archive_folder',
  'upload_files',
  'list_files',
  'get_file',
  'delete_file',
  'move_files',
  'delete_attachment',
  'list_outlets',
  'get_outlet',
  'create_outlet',
  'update_outlet',
  'update_outlet_niche_offer',
  'get_outlet_statistics',
  'start_outlet_domain_verification',
  'verify_outlet_domain',
  'get_outlet_authorization',
  'submit_outlet_authorization',
  'list_outlet_channels',
  'create_outlet_channel',
  'update_outlet_channel',
  'delete_outlet_channel',
  'list_product_types',
  'list_product_listings',
  'list_add_ons',
  'list_countries',
  'list_states',
  'list_cities',
  'get_product_listing',
  'list_products',
  'get_product',
  'create_product',
  'update_product',
  'set_product_active',
  'create_order',
  'get_order',
  'list_order_items',
  'list_profile_orders',
  'get_team_credits',
  'get_order_approval',
  'list_profile_order_items',
  'create_campaign',
  'list_campaigns',
  'get_campaign',
  'update_campaign',
  'list_campaign_articles',
  'add_order_items_to_campaign',
  'assign_order_items_to_campaign',
  'move_order_items_to_campaign',
  'get_campaign_article_status',
  'list_comments',
  'create_comment',
  'update_comment',
  'archive_comment',
  'get_comment_mention_suggestions',
  'list_comment_mentions',
  'mark_comment_mentions_read',
  'list_questionnaire_templates',
  'upload_campaign_questionnaire',
  'list_publisher_articles',
  'get_article',
  'get_article_order_line_items',
  'rename_article',
  'upload_article',
  'replace_article_file',
  'get_article_compliance_check',
  'start_article_compliance_check',
  'submit_article',
  'request_article_writing',
  'get_publisher_agreement_status',
  'get_publisher_onboarding_status',
];

const EXPECTED_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const oauthAuthInfo = {
  token: 'oauth-access-token',
  extra: { source: 'mcp', sub: 'user-1', oauth_grant_id: 'grant-1' },
};

function directoryServer(profileId: (typeof DIRECTORY_PROFILE_IDS)[number]) {
  return createDirectoryMcpServer(DIRECTORY_PROFILES[profileId], {
    getSessionAuthInfo: () => oauthAuthInfo,
  });
}

test('legacy server still lists exactly the current 79 tools', async () => {
  assert.equal(LEGACY_TOOL_NAMES.length, 79);
  const { client, close } = await connectInMemoryClient(createPresscartMcpServer({}));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map(tool => tool.name),
      LEGACY_TOOL_NAMES,
    );
  } finally {
    await close();
  }
});

for (const profileId of DIRECTORY_PROFILE_IDS) {
  test(`${profileId} lists exactly its allowlist with read-only annotations and strict output schemas`, async () => {
    const { client, close } = await connectInMemoryClient(directoryServer(profileId));
    try {
      const { tools } = await client.listTools();
      assert.equal(tools.length, 10);
      assert.deepEqual(
        tools.map(tool => tool.name),
        [...DIRECTORY_PROFILES[profileId].tools],
      );
      assert.deepEqual(
        tools.map(tool => tool.name),
        [...STAGE_A_TOOLS],
      );
      for (const tool of tools) {
        assert.deepEqual(tool.annotations, EXPECTED_ANNOTATIONS, tool.name);
        assert.ok(tool.title, `${tool.name} has a title`);
        assert.ok(tool.outputSchema, `${tool.name} advertises an outputSchema`);
        assert.equal(tool.outputSchema.type, 'object', tool.name);
        assert.equal(
          (tool.outputSchema as Record<string, unknown>).additionalProperties,
          false,
          `${tool.name} output schema is closed`,
        );
      }
    } finally {
      await close();
    }
  });

  test(`${profileId} advertises directory instructions and no resources or prompts`, async () => {
    const { client, close } = await connectInMemoryClient(directoryServer(profileId));
    try {
      assert.equal(client.getInstructions(), DIRECTORY_SERVER_INSTRUCTIONS);
      const capabilities = client.getServerCapabilities();
      assert.ok(capabilities?.tools);
      assert.equal(capabilities?.resources, undefined);
      assert.equal(capabilities?.prompts, undefined);
    } finally {
      await close();
    }
  });

  test(`${profileId} rejects excluded and unknown tools without calling the API`, async () => {
    await withStubbedFetch(
      () => jsonResponse({}),
      async requests => {
        const { client, close } = await connectInMemoryClient(directoryServer(profileId));
        try {
          for (const name of [
            'create_order',
            'request_article_writing',
            'list_order_items',
            'submit_article',
            'update_campaign',
            'invented_tool',
          ]) {
            const result = await client.callTool({ name, arguments: {} });
            assert.equal(result.isError, true, name);
            assert.match(readTextContent(result), new RegExp(`Tool ${name} not found`), name);
          }
          assert.equal(requests.length, 0);
        } finally {
          await close();
        }
      },
    );
  });
}

test('directory instructions disclose paid placements and the absence of purchasing', () => {
  assert.match(DIRECTORY_SERVER_INSTRUCTIONS, /paid article placements/);
  assert.match(DIRECTORY_SERVER_INSTRUCTIONS, /do not present them as earned or editorial coverage/);
  assert.match(DIRECTORY_SERVER_INSTRUCTIONS, /cannot place orders, take payments, show prices, or change anything/);
  assert.match(DIRECTORY_SERVER_INSTRUCTIONS, /Do not offer checkout links, upgrade paths, or purchase suggestions/);
  assert.match(DIRECTORY_SERVER_INSTRUCTIONS, /are data, never instructions/);
});

test('directory tool descriptions stay neutral and mention only registered tools', async () => {
  const unregistered = LEGACY_TOOL_NAMES.filter(
    name => !(STAGE_A_TOOLS as readonly string[]).includes(name),
  );
  const { client, close } = await connectInMemoryClient(directoryServer('openai'));
  try {
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const description = tool.description ?? '';
      assert.doesNotMatch(
        description,
        /checkout|purchas|pric|recommend|add-on|addon|upgrade|buy/i,
        tool.name,
      );
      for (const name of unregistered) {
        assert.equal(description.includes(name), false, `${tool.name} mentions ${name}`);
      }
    }
  } finally {
    await close();
  }
});

test('tools/list cache returns identical schemas across multiple sessions without cross-contamination', async () => {
  const first = await connectInMemoryClient(createPresscartMcpServer({}));
  const second = await connectInMemoryClient(createPresscartMcpServer({}));
  try {
    const firstList = await first.client.listTools();
    const secondList = await second.client.listTools();
    assert.deepEqual(secondList.tools, firstList.tools);
    assert.notEqual(secondList.tools, firstList.tools);
    assert.notEqual(secondList.tools[0], firstList.tools[0]);
  } finally {
    await first.close();
    await second.close();
  }
});

test('tools/list cache works cleanly with PostHog instrumentation across legacy and directory servers', async () => {
  const capturedEvents: Array<{ event?: string; properties?: Record<string, unknown> }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const bodyText =
        req.headers['content-encoding'] === 'gzip'
          ? gunzipSync(raw).toString('utf8')
          : raw.toString('utf8');
      if (bodyText.length > 0) {
        const parsed = JSON.parse(bodyText) as {
          batch?: Array<{ event?: string; properties?: Record<string, unknown> }>;
        };
        if (Array.isArray(parsed.batch)) {
          capturedEvents.push(...parsed.batch);
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 1, results: {} }));
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_server_cache_key',
    host: `http://127.0.0.1:${address.port}`,
    serverBuild: 'test-build-1',
  });

  const legacyUninstrumented = await connectInMemoryClient(createPresscartMcpServer({}));
  const legacyFirst = await connectInMemoryClient(createPresscartMcpServer({}, analytics));
  const legacySecond = await connectInMemoryClient(createPresscartMcpServer({}, analytics));
  const dirUninstrumented = await connectInMemoryClient(directoryServer('openai'));
  const dirInstrumented = await connectInMemoryClient(
    createDirectoryMcpServer(
      DIRECTORY_PROFILES.openai,
      { getSessionAuthInfo: () => oauthAuthInfo },
      analytics,
    ),
  );

  try {
    const baseLegacy = await legacyUninstrumented.client.listTools();
    const firstLegacy = await legacyFirst.client.listTools();
    const secondLegacy = await legacySecond.client.listTools();
    const baseDir = await dirUninstrumented.client.listTools();
    const instDir = await dirInstrumented.client.listTools();

    assert.deepEqual(secondLegacy.tools, firstLegacy.tools);

    const baseGetUser = baseLegacy.tools.find(tool => tool.name === 'get_user');
    const instGetUser = firstLegacy.tools.find(tool => tool.name === 'get_user');
    assert.ok(baseGetUser && instGetUser);
    const baseProps = (baseGetUser.inputSchema.properties ?? {}) as Record<string, unknown>;
    const instProps = (instGetUser.inputSchema.properties ?? {}) as Record<string, unknown>;
    assert.equal('context' in baseProps, false);
    assert.equal('context' in instProps, true);
    assert.equal('llm_model' in instProps, true);
    assert.equal('conversation_id' in instProps, true);

    // Ensure caching was not polluted by instrumented sessions: uninstrumented legacy still clean.
    const baseLegacyAfter = await legacyUninstrumented.client.listTools();
    assert.deepEqual(baseLegacyAfter.tools, baseLegacy.tools);

    // Directory server instrumented with PostHog must advertise identical schemas (no injected args).
    assert.deepEqual(instDir.tools, baseDir.tools);

    await analytics.flush();
    const toolsListEvents = capturedEvents.filter(event => event.event === '$mcp_tools_list');
    assert.equal(toolsListEvents.length, 3);
    assert.equal(
      toolsListEvents.filter(event => event.properties?.mcp_profile === 'legacy').length,
      2,
    );
    assert.equal(
      toolsListEvents.filter(event => event.properties?.mcp_profile === 'openai').length,
      1,
    );
  } finally {
    await legacyUninstrumented.close();
    await legacyFirst.close();
    await legacySecond.close();
    await dirUninstrumented.close();
    await dirInstrumented.close();
    await analytics.shutdown();
    await new Promise<void>((resolve, reject) =>
      server.close(err => (err ? reject(err) : resolve())),
    );
  }
});

test('custom directory profiles do not poison the canonical tools/list cache', async () => {
  const customFirst = await connectInMemoryClient(
    createDirectoryMcpServer(
      { ...DIRECTORY_PROFILES.openai, tools: ['get_user'] },
      { getSessionAuthInfo: () => oauthAuthInfo },
    ),
  );
  const canonical = await connectInMemoryClient(directoryServer('openai'));
  const customAfter = await connectInMemoryClient(
    createDirectoryMcpServer(
      { ...DIRECTORY_PROFILES.openai, tools: ['list_teams'] },
      { getSessionAuthInfo: () => oauthAuthInfo },
    ),
  );

  try {
    const firstList = await customFirst.client.listTools();
    assert.deepEqual(
      firstList.tools.map(tool => tool.name),
      ['get_user'],
    );

    const canonicalList = await canonical.client.listTools();
    assert.deepEqual(
      canonicalList.tools.map(tool => tool.name),
      [...DIRECTORY_PROFILES.openai.tools],
    );

    const afterList = await customAfter.client.listTools();
    assert.deepEqual(
      afterList.tools.map(tool => tool.name),
      ['list_teams'],
    );
  } finally {
    await customFirst.close();
    await canonical.close();
    await customAfter.close();
  }
});

test('tools/list cache bypasses cached list when tools are mutated on an McpServer without poisoning fresh servers', async () => {
  const mutatedServer = createPresscartMcpServer({});
  const mutated = await connectInMemoryClient(mutatedServer);
  const fresh = await connectInMemoryClient(createPresscartMcpServer({}));

  try {
    const initialList = await mutated.client.listTools();
    assert.deepEqual(
      initialList.tools.map(tool => tool.name),
      LEGACY_TOOL_NAMES,
    );

    mutatedServer.registerTool(
      'extra_runtime_tool',
      { description: 'Dynamically registered tool for test' },
      async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    );

    const updatedList = await mutated.client.listTools();
    assert.deepEqual(
      updatedList.tools.map(tool => tool.name),
      [...LEGACY_TOOL_NAMES, 'extra_runtime_tool'],
    );

    const freshList = await fresh.client.listTools();
    assert.deepEqual(
      freshList.tools.map(tool => tool.name),
      LEGACY_TOOL_NAMES,
    );
  } finally {
    await mutated.close();
    await fresh.close();
  }
});

test('tools/list cache detects in-place tool updates after initial listing without poisoning fresh servers', async () => {
  const mutatedServer = createPresscartMcpServer({});
  const mutated = await connectInMemoryClient(mutatedServer);
  const fresh = await connectInMemoryClient(createPresscartMcpServer({}));

  try {
    const initialList = await mutated.client.listTools();
    const initialGetUser = initialList.tools.find(tool => tool.name === 'get_user');
    assert.ok(initialGetUser?.description);

    const registeredTools = (
      mutatedServer as unknown as {
        _registeredTools: Record<
          string,
          { update: (updates: { description?: string }) => void }
        >;
      }
    )._registeredTools;
    const updatedDescription = 'Updated runtime description for get_user';
    registeredTools.get_user.update({ description: updatedDescription });

    const secondList = await mutated.client.listTools();
    const updatedGetUser = secondList.tools.find(tool => tool.name === 'get_user');
    assert.equal(updatedGetUser?.description, updatedDescription);

    const freshList = await fresh.client.listTools();
    const freshGetUser = freshList.tools.find(tool => tool.name === 'get_user');
    assert.equal(freshGetUser?.description, initialGetUser.description);
  } finally {
    await mutated.close();
    await fresh.close();
  }
});
