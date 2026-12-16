import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createMcpHandler,
  ProtocolError,
  ProtocolErrorCode,
  type AuthInfo,
} from '@modelcontextprotocol/server';
import type { McpAnalytics } from '@posthog/mcp';
import { z } from 'zod';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';
delete process.env.PRESSCART_APP_URL;

const { createPostHogMcpClient } = await import('./analytics.js');
const {
  createDirectoryMcpServer,
  createPresscartMcpServer,
  createPresscartMcpServerWithSkills,
} = await import('./server.js');
const { DIRECTORY_PROFILES, DIRECTORY_PROFILE_IDS, STAGE_A_TOOLS } = await import(
  './directory/policy.js'
);
const { DIRECTORY_SERVER_INSTRUCTIONS } = await import('./directory/instructions.js');
const { campaignArticleStatusCountResponse } = await import('./directory/api.fixtures.js');
const { connectInMemoryClient, withStubbedFetch, jsonResponse } = await import(
  './directory/mcp-client.fixtures.js'
);
const { LEGACY_TOOL_COUNT, LEGACY_TOOL_NAMES } = await import('./legacy-tools.fixtures.js');
const { startPostHogCaptureServer } = await import('./posthog.fixtures.js');
const {
  CANONICAL_SERVER_INSTRUCTIONS,
  CLIENT_SKILL_NAMES,
  getPresscartSkillsCatalog,
  PUBLISHER_SKILL_NAMES,
} = await import('./skills/index.js');
const { PUBLISHER_ONLY_TOOL_NAMES, resolveToolCatalogMode } = await import('./tools/index.js');
const {
  CANONICAL_TOOL_OUTPUT_SCHEMAS,
  campaignArticleStatusOutputSchema,
  commentMentionSuggestionsOutputSchema,
  complianceCheckOutputSchema,
  outletPublishingScheduleOutputSchema,
  publisherScoreboardOutputSchema,
  recordsArrayOutputSchema,
  teamFundingOutputSchema,
} = await import('./tools/output-schemas.js');

const EXPECTED_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const oauthAuthInfo: AuthInfo = {
  token: 'oauth-access-token',
  clientId: 'test-client',
  scopes: [],
  extra: { source: 'mcp', sub: 'user-1', oauth_grant_id: 'grant-1' },
};

function directoryServer(profileId: (typeof DIRECTORY_PROFILE_IDS)[number]) {
  return createDirectoryMcpServer(DIRECTORY_PROFILES[profileId], {
    getSessionAuthInfo: () => oauthAuthInfo,
  });
}

test(`legacy server still lists exactly the current ${LEGACY_TOOL_COUNT} tools`, async () => {
  const { client, close } = await connectInMemoryClient(createPresscartMcpServer({}));
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, LEGACY_TOOL_COUNT);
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
            'request_compliance_check_review',
            'list_credit_transactions',
            'get_publisher_scoreboard',
            'list_tags',
            'invented_tool',
          ]) {
            await assert.rejects(
              () => client.callTool({ name, arguments: {} }),
              error => {
                assert.ok(error instanceof ProtocolError, `${name} should reject with ProtocolError`);
                assert.equal(error.code, ProtocolErrorCode.InvalidParams, name);
                assert.match(error.message, new RegExp(`Tool ${name} not found`), name);
                return true;
              },
            );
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
  const captureServer = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_server_cache_key',
    host: captureServer.url,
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
    const toolsListEvents = captureServer.events.filter(event => event.event === '$mcp_tools_list');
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
    await captureServer.close();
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

// ============================================================================
// Slice 3 / MCP 2.0 coverage: outputSchema, role filtering, Skills,
// dual-era output validation, cacheHints, runtimeEnv, and exchangeTracker
// ============================================================================

const TEST_IDS = {
  teamId: '0f9c2a52-1d7b-4c55-9b0e-3f4f6c1a2b3c',
  profileId: '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7',
  productId: '9d1e2f3a-4b5c-4d6e-8f70-819203a4b5c6',
  orderId: '0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f',
  approvalId: '5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d',
  fileId: '7e8f9a0b-1c2d-4e3f-8a5b-6c7d8e9f0a1b',
  campaignId: '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e',
  articleId: '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f',
};

type JsonRpcResponseBody = {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
};

async function postModernJsonRpc(
  handler: ReturnType<typeof createMcpHandler>,
  method: string,
  params: Record<string, unknown> = {},
  authInfo?: AuthInfo,
): Promise<{ status: number; body: JsonRpcResponseBody }> {
  const payload = {
    jsonrpc: '2.0',
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'presscart-test-client', version: '1.0.0' },
      },
    },
  };
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2026-07-28',
    'mcp-method': method,
  };
  if (method === 'tools/call' && typeof params.name === 'string') {
    headers['mcp-name'] = params.name;
  }
  const request = new Request('https://mcp.presscart.test/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const response = await handler.fetch(request, authInfo ? { authInfo } : undefined);
  const body = (await response.json()) as JsonRpcResponseBody;
  return { status: response.status, body };
}

async function postLegacyJsonRpc(
  handler: ReturnType<typeof createMcpHandler>,
  method: string,
  params: Record<string, unknown> = {},
  authInfo?: AuthInfo,
): Promise<{ status: number; body: JsonRpcResponseBody }> {
  const request = new Request('https://mcp.presscart.test/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params,
    }),
  });
  const response = await handler.fetch(request, authInfo ? { authInfo } : undefined);
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    const sseText = await response.text();
    const dataLine = sseText
      .split('\n')
      .find(line => line.startsWith('data: '));
    assert.ok(dataLine, `expected SSE data line in response: ${sseText}`);
    return {
      status: response.status,
      body: JSON.parse(dataLine.slice('data: '.length)) as JsonRpcResponseBody,
    };
  }
  const body = (await response.json()) as JsonRpcResponseBody;
  return { status: response.status, body };
}

async function startEdgePostHogFixture() {
  const captureServer = await startPostHogCaptureServer();
  const analytics = createPostHogMcpClient({
    apiKey: 'phc_test_server_mcp2_key',
    host: captureServer.url,
    serverBuild: 'test-build-mcp2',
    edgeMode: true,
  });
  return {
    capturedEvents: captureServer.events,
    analytics,
    close: async () => {
      await analytics.shutdown();
      await captureServer.close();
    },
  };
}

test('all 97 canonical tools and 10 directory tools declare object outputSchema and canonical server advertises instructions', async () => {
  const canonical = await connectInMemoryClient(createPresscartMcpServer({}));
  try {
    assert.equal(canonical.client.getInstructions(), CANONICAL_SERVER_INSTRUCTIONS);
    const { tools } = await canonical.client.listTools();
    assert.equal(tools.length, LEGACY_TOOL_COUNT);
    assert.equal(tools.length, 97);
    for (const tool of tools) {
      assert.ok(tool.outputSchema, `${tool.name} must advertise an outputSchema`);
      assert.equal(tool.outputSchema.type, 'object', `${tool.name} outputSchema must be type object`);
    }
  } finally {
    await canonical.close();
  }

  for (const profileId of DIRECTORY_PROFILE_IDS) {
    const dir = await connectInMemoryClient(directoryServer(profileId));
    try {
      const { tools } = await dir.client.listTools();
      assert.equal(tools.length, 10);
      for (const tool of tools) {
        assert.ok(tool.outputSchema, `${profileId}:${tool.name} must advertise an outputSchema`);
        assert.equal(tool.outputSchema.type, 'object', `${profileId}:${tool.name} outputSchema must be type object`);
      }
    } finally {
      await dir.close();
    }
  }
});

test('role-filtered tools/list omits the exact 25 publisher-only tools for hasPublisherTeam=false without poisoning full catalogs', async () => {
  assert.equal(PUBLISHER_ONLY_TOOL_NAMES.size, 25);
  for (const name of PUBLISHER_ONLY_TOOL_NAMES) {
    assert.equal(
      (LEGACY_TOOL_NAMES as readonly string[]).includes(name),
      true,
      `${name} must be a canonical tool`,
    );
  }
  assert.equal(resolveToolCatalogMode(false), 'client');
  assert.equal(resolveToolCatalogMode(true), 'all');
  assert.equal(resolveToolCatalogMode(undefined), 'all');

  const expectedClientToolNames = LEGACY_TOOL_NAMES.filter(
    name => !PUBLISHER_ONLY_TOOL_NAMES.has(name),
  );
  assert.equal(expectedClientToolNames.length, 72);

  const clientServer = createPresscartMcpServer({ hasPublisherTeam: false });
  const publisherServer = createPresscartMcpServer({ hasPublisherTeam: true });
  const defaultServer = createPresscartMcpServer({});

  const registeredClientTools = Object.keys(
    (clientServer as unknown as { _registeredTools: Record<string, unknown> })._registeredTools,
  );
  assert.deepEqual(registeredClientTools, LEGACY_TOOL_NAMES);

  const clientConn = await connectInMemoryClient(clientServer);
  const publisherConn = await connectInMemoryClient(publisherServer);
  const defaultConn = await connectInMemoryClient(defaultServer);

  try {
    const clientList = await clientConn.client.listTools();
    const publisherList = await publisherConn.client.listTools();
    const defaultList = await defaultConn.client.listTools();

    assert.equal(clientList.tools.length, 72);
    assert.deepEqual(
      clientList.tools.map(t => t.name),
      expectedClientToolNames,
    );
    // Cursor fallback path must also omit publisher-only tools in client mode.
    const clientCursorList = await clientConn.client.listTools({ cursor: 'page-2' });
    assert.equal(clientCursorList.tools.length, 72);
    assert.deepEqual(
      clientCursorList.tools.map(t => t.name),
      expectedClientToolNames,
    );
    assert.equal(publisherList.tools.length, 97);
    assert.deepEqual(
      publisherList.tools.map(t => t.name),
      LEGACY_TOOL_NAMES,
    );
    assert.equal(defaultList.tools.length, 97);
    assert.deepEqual(
      defaultList.tools.map(t => t.name),
      LEGACY_TOOL_NAMES,
    );

    // Shared/crossover and lifecycle onboarding/quote tools MUST remain visible in buyer-only ('client') mode.
    const clientToolSet = new Set(clientList.tools.map(t => t.name));
    for (const sharedTool of [
      'list_tags',
      'list_disclaimers',
      'list_product_types',
      'get_publisher_onboarding_status',
      'become_publisher',
      'complete_onboarding',
      'create_profile',
      'quote_order',
    ]) {
      assert.equal(clientToolSet.has(sharedTool), true, `${sharedTool} must stay in client mode`);
    }

    // has_publisher_team only filters tools/list; direct tools/call to a publisher-only tool
    // must NOT fail with MCP -32602 Tool not found and instead invoke the Presscart backend API
    // so live backend permissions remain authoritative.
    const authedClientConn = await connectInMemoryClient(
      createPresscartMcpServer({
        hasPublisherTeam: false,
        getSessionAuthInfo: () => oauthAuthInfo,
      }),
    );
    try {
      await withStubbedFetch(
        request => {
          if (request.url.pathname === '/teams/acme-media/outlets') {
            return jsonResponse({ records: [{ id: 'outlet-1', name: 'Acme News' }], total_records: 1 });
          }
          return jsonResponse({});
        },
        async requests => {
          const result = await authedClientConn.client.callTool({
            name: 'list_outlets',
            arguments: { team_slug: 'acme-media' },
          });
          assert.equal(result.isError, undefined);
          assert.equal(requests.length, 1);
          assert.equal(requests[0]?.url.pathname, '/teams/acme-media/outlets');
          assert.deepEqual(result.structuredContent, {
            records: [{ id: 'outlet-1', name: 'Acme News' }],
            total_records: 1,
          });
        },
      );
    } finally {
      await authedClientConn.close();
    }

    // Second pass confirms legacy:client and legacy:all caches stay isolated.
    const secondClientConn = await connectInMemoryClient(
      createPresscartMcpServer({ hasPublisherTeam: false }),
    );
    const secondAllConn = await connectInMemoryClient(
      createPresscartMcpServer({ hasPublisherTeam: true }),
    );
    try {
      assert.equal((await secondClientConn.client.listTools()).tools.length, 72);
      assert.equal((await secondAllConn.client.listTools()).tools.length, 97);
    } finally {
      await secondClientConn.close();
      await secondAllConn.close();
    }
  } finally {
    await clientConn.close();
    await publisherConn.close();
    await defaultConn.close();
  }
});

test('createPresscartMcpServerWithSkills attaches persona-scoped skills (4 client / 6 all) and directory servers never attach skills', async () => {
  const clientHandler = createMcpHandler(
    () => createPresscartMcpServerWithSkills({ hasPublisherTeam: false }),
    { legacy: 'stateless' },
  );
  const allHandler = createMcpHandler(
    () => createPresscartMcpServerWithSkills({ hasPublisherTeam: true }),
    { legacy: 'stateless' },
  );
  const catalog = await getPresscartSkillsCatalog('all');
  const directoryHandler = createMcpHandler(
    () =>
      createDirectoryMcpServer(DIRECTORY_PROFILES.openai, {
        skillsCatalog: catalog,
        getSessionAuthInfo: () => oauthAuthInfo,
      }),
    { legacy: 'stateless' },
  );

  try {
    const clientDiscover = await postModernJsonRpc(clientHandler, 'server/discover');
    assert.equal(clientDiscover.status, 200);
    const clientExtensions = (
      clientDiscover.body.result?.capabilities as { extensions?: Record<string, unknown> }
    )?.extensions;
    assert.ok(clientExtensions?.['io.modelcontextprotocol/skills']);

    const clientSkills = await postModernJsonRpc(clientHandler, 'skills/list');
    assert.equal(clientSkills.status, 200);
    const clientSkillEntries = clientSkills.body.result?.skills as Array<{
      uri: string;
      frontmatter: { name: string };
    }>;
    assert.equal(clientSkillEntries.length, 4);
    assert.deepEqual(
      clientSkillEntries.map(s => s.frontmatter.name).sort(),
      [...CLIENT_SKILL_NAMES].sort(),
    );
    assert.equal(clientSkills.body.result?.ttlMs, 300_000);
    assert.equal(clientSkills.body.result?.cacheScope, 'private');

    const getSkillRes = await postModernJsonRpc(clientHandler, 'skills/get', {
      uri: 'skill://presscart/discover-and-order-placements/SKILL.md',
    });
    assert.equal(getSkillRes.status, 200);
    assert.equal(
      (getSkillRes.body.result?.skill as { frontmatter?: { name?: string } })?.frontmatter?.name,
      'discover-and-order-placements',
    );

    const allSkills = await postModernJsonRpc(allHandler, 'skills/list');
    assert.equal(allSkills.status, 200);
    const allSkillEntries = allSkills.body.result?.skills as Array<{
      uri: string;
      frontmatter: { name: string };
    }>;
    assert.equal(allSkillEntries.length, 6);
    assert.deepEqual(
      allSkillEntries.map(s => s.frontmatter.name).sort(),
      [...CLIENT_SKILL_NAMES, ...PUBLISHER_SKILL_NAMES].sort(),
    );

    // Directory servers MUST NEVER attach skills even when skillsCatalog is supplied in options.
    const dirDiscover = await postModernJsonRpc(directoryHandler, 'server/discover');
    assert.equal(dirDiscover.status, 200);
    const dirExtensions = (
      dirDiscover.body.result?.capabilities as { extensions?: Record<string, unknown> } | undefined
    )?.extensions;
    assert.equal(dirExtensions?.['io.modelcontextprotocol/skills'], undefined);

    const dirSkills = await postModernJsonRpc(directoryHandler, 'skills/list');
    assert.ok(dirSkills.body.error, 'directory server must reject skills/list');
  } finally {
    await clientHandler.close();
    await allHandler.close();
    await directoryHandler.close();
  }
});

test('real McpServer tools/call output validation succeeds across both 2026-07-28 and 2025-11-25 eras for checkout, PENDING_APPROVAL, array { records }, and empty/scalar { value }', async () => {
  const mcpHandler = createMcpHandler(
    ({ authInfo }) =>
      createPresscartMcpServer({
        getSessionAuthInfo: () => authInfo ?? oauthAuthInfo,
      }),
    { legacy: 'stateless' },
  );
  const inMemory = await connectInMemoryClient(
    createPresscartMcpServer({
      getSessionAuthInfo: () => oauthAuthInfo,
    }),
  );

  let deleteMode: 'empty_204' | 'scalar_true' = 'empty_204';
  let checkoutMode: 'normal' | 'pending_approval' = 'normal';

  const responder = (request: { method: string; url: URL }) => {
    if (request.url.pathname === '/teams/acme-media/orders/checkout') {
      if (checkoutMode === 'pending_approval') {
        return jsonResponse(
          {
            status: 'pending_approval',
            approval_id: TEST_IDS.approvalId,
            amount: 500,
            monthly_cap: 1000,
            spent_this_month: 600,
            expires_at: '2026-12-08T00:00:00.000Z',
            message: 'Awaiting owner approval.',
          },
          202,
        );
      }
      return jsonResponse({
        id: TEST_IDS.orderId,
        reference_number: 'ORD12345',
        status: 'PENDING',
        payment_status: 'PENDING',
        subtotal: 100,
        discount: 0,
        processing_fee: 3,
        credits_applied: 0,
        total: 103,
        checkout_link: 'https://checkout.presscart.test/pay/ORD12345',
      });
    }
    if (request.url.pathname === '/teams/acme-media/folders') {
      return jsonResponse([{ id: 'folder-1', name: 'Press Kits' }]);
    }
    if (request.url.pathname === `/teams/acme-media/files/${TEST_IDS.fileId}`) {
      if (deleteMode === 'empty_204') {
        return new Response(null, { status: 204 });
      }
      return jsonResponse(true);
    }
    return jsonResponse({ ok: true });
  };

  const orderArgs = {
    team_slug: 'acme-media',
    profile_id: TEST_IDS.profileId,
    line_items: [{ product_id: TEST_IDS.productId, quantity: 1, is_add_on: false }],
  };

  try {
    await withStubbedFetch(responder, async () => {
      // 1. Normal checkout across 2026-07-28, 2025-11-25 HTTP stateless, and 2025 InMemoryTransport
      checkoutMode = 'normal';
      const modernOrder = await postModernJsonRpc(
        mcpHandler,
        'tools/call',
        { name: 'create_order', arguments: orderArgs },
        oauthAuthInfo,
      );
      assert.equal(modernOrder.status, 200);
      assert.equal(modernOrder.body.result?.isError, undefined);
      assert.equal(
        (modernOrder.body.result?.structuredContent as Record<string, unknown>)?.reference_number,
        'ORD12345',
      );

      const legacyOrder = await postLegacyJsonRpc(
        mcpHandler,
        'tools/call',
        { name: 'create_order', arguments: orderArgs },
        oauthAuthInfo,
      );
      assert.equal(legacyOrder.status, 200);
      assert.equal(legacyOrder.body.result?.isError, undefined);
      assert.equal(
        (legacyOrder.body.result?.structuredContent as Record<string, unknown>)?.total,
        103,
      );

      const memOrder = await inMemory.client.callTool({ name: 'create_order', arguments: orderArgs });
      assert.equal(memOrder.isError, undefined);
      assert.equal((memOrder.structuredContent as Record<string, unknown>)?.total, 103);

      // 2. PENDING_APPROVAL across both eras
      checkoutMode = 'pending_approval';
      const modernApproval = await postModernJsonRpc(
        mcpHandler,
        'tools/call',
        { name: 'create_order', arguments: orderArgs },
        oauthAuthInfo,
      );
      assert.equal(modernApproval.status, 200);
      assert.equal(modernApproval.body.result?.isError, undefined);
      assert.equal(
        (modernApproval.body.result?.structuredContent as Record<string, unknown>)?.status,
        'pending_approval',
      );

      const legacyApproval = await postLegacyJsonRpc(
        mcpHandler,
        'tools/call',
        { name: 'create_order', arguments: orderArgs },
        oauthAuthInfo,
      );
      assert.equal(legacyApproval.status, 200);
      assert.equal(legacyApproval.body.result?.isError, undefined);
      assert.equal(
        (legacyApproval.body.result?.structuredContent as Record<string, unknown>)?.approval_id,
        TEST_IDS.approvalId,
      );

      const memApproval = await inMemory.client.callTool({ name: 'create_order', arguments: orderArgs });
      assert.equal(memApproval.isError, undefined);
      assert.equal((memApproval.structuredContent as Record<string, unknown>)?.status, 'pending_approval');

      // 3. Array response -> structuredContent { records: [...] } across both eras
      const modernFolders = await postModernJsonRpc(
        mcpHandler,
        'tools/call',
        { name: 'list_folders', arguments: { team_slug: 'acme-media' } },
        oauthAuthInfo,
      );
      assert.equal(modernFolders.status, 200);
      assert.equal(modernFolders.body.result?.isError, undefined);
      assert.deepEqual(modernFolders.body.result?.structuredContent, {
        records: [{ id: 'folder-1', name: 'Press Kits' }],
      });

      const legacyFolders = await postLegacyJsonRpc(
        mcpHandler,
        'tools/call',
        { name: 'list_folders', arguments: { team_slug: 'acme-media' } },
        oauthAuthInfo,
      );
      assert.equal(legacyFolders.status, 200);
      assert.equal(legacyFolders.body.result?.isError, undefined);
      assert.deepEqual(legacyFolders.body.result?.structuredContent, {
        records: [{ id: 'folder-1', name: 'Press Kits' }],
      });

      // 4. Empty 204 -> { value: null } AND scalar true -> { value: true } across both eras
      deleteMode = 'empty_204';
      const modernEmpty = await postModernJsonRpc(
        mcpHandler,
        'tools/call',
        { name: 'delete_file', arguments: { team_slug: 'acme-media', file_id: TEST_IDS.fileId } },
        oauthAuthInfo,
      );
      assert.equal(modernEmpty.status, 200);
      assert.equal(modernEmpty.body.result?.isError, undefined);
      assert.deepEqual(modernEmpty.body.result?.structuredContent, { value: null });

      const legacyEmpty = await postLegacyJsonRpc(
        mcpHandler,
        'tools/call',
        { name: 'delete_file', arguments: { team_slug: 'acme-media', file_id: TEST_IDS.fileId } },
        oauthAuthInfo,
      );
      assert.equal(legacyEmpty.status, 200);
      assert.equal(legacyEmpty.body.result?.isError, undefined);
      assert.deepEqual(legacyEmpty.body.result?.structuredContent, { value: null });

      deleteMode = 'scalar_true';
      const modernScalar = await postModernJsonRpc(
        mcpHandler,
        'tools/call',
        { name: 'delete_file', arguments: { team_slug: 'acme-media', file_id: TEST_IDS.fileId } },
        oauthAuthInfo,
      );
      assert.equal(modernScalar.status, 200);
      assert.equal(modernScalar.body.result?.isError, undefined);
      assert.deepEqual(modernScalar.body.result?.structuredContent, { value: true });

      const memScalar = await inMemory.client.callTool({
        name: 'delete_file',
        arguments: { team_slug: 'acme-media', file_id: TEST_IDS.fileId },
      });
      assert.equal(memScalar.isError, undefined);
      assert.deepEqual(memScalar.structuredContent, { value: true });
    });
  } finally {
    await inMemory.close();
    await mcpHandler.close();
  }
});

test('cacheHints (ttlMs and cacheScope) are emitted on 2026-07-28 server/discover and tools/list across cache misses, cache hits, and PostHog instrumentation', async () => {
  const ph = await startEdgePostHogFixture();
  const canonicalUninstrumented = createMcpHandler(
    () => createPresscartMcpServer({ hasPublisherTeam: true }),
    { legacy: 'stateless' },
  );
  const canonicalInstrumented = createMcpHandler(
    () => createPresscartMcpServer({ hasPublisherTeam: true }, ph.analytics),
    { legacy: 'stateless' },
  );
  const directoryHandler = createMcpHandler(
    () =>
      createDirectoryMcpServer(
        DIRECTORY_PROFILES.openai,
        { getSessionAuthInfo: () => oauthAuthInfo },
        ph.analytics,
      ),
    { legacy: 'stateless' },
  );

  try {
    const discover = await postModernJsonRpc(canonicalUninstrumented, 'server/discover');
    assert.equal(discover.status, 200);
    assert.equal(discover.body.result?.ttlMs, 300_000);
    assert.equal(discover.body.result?.cacheScope, 'public');

    // First and second canonical calls exercise staticToolsListCache miss -> hit.
    const list1 = await postModernJsonRpc(canonicalUninstrumented, 'tools/list');
    const list2 = await postModernJsonRpc(canonicalUninstrumented, 'tools/list');
    assert.equal(list1.status, 200);
    assert.equal(list2.status, 200);
    assert.equal(list1.body.result?.ttlMs, 60_000);
    assert.equal(list1.body.result?.cacheScope, 'private');
    assert.equal(list2.body.result?.ttlMs, 60_000);
    assert.equal(list2.body.result?.cacheScope, 'private');

    // Instrumented canonical server hits staticToolsListCache while preserving cacheHints and capturing analytics.
    const instList = await postModernJsonRpc(canonicalInstrumented, 'tools/list', {}, oauthAuthInfo);
    assert.equal(instList.status, 200);
    assert.equal(instList.body.result?.ttlMs, 60_000);
    assert.equal(instList.body.result?.cacheScope, 'private');

    // Directory server emits public 300_000ms cacheHints on both server/discover and cached tools/list.
    const dirDiscover = await postModernJsonRpc(directoryHandler, 'server/discover');
    assert.equal(dirDiscover.status, 200);
    assert.equal(dirDiscover.body.result?.ttlMs, 300_000);
    assert.equal(dirDiscover.body.result?.cacheScope, 'public');

    const dirList1 = await postModernJsonRpc(directoryHandler, 'tools/list', {}, oauthAuthInfo);
    const dirList2 = await postModernJsonRpc(directoryHandler, 'tools/list', {}, oauthAuthInfo);
    assert.equal(dirList1.status, 200);
    assert.equal(dirList2.status, 200);
    assert.equal(dirList1.body.result?.ttlMs, 300_000);
    assert.equal(dirList1.body.result?.cacheScope, 'public');
    assert.equal(dirList2.body.result?.ttlMs, 300_000);
    assert.equal(dirList2.body.result?.cacheScope, 'public');

    await ph.analytics.flush();
    const listEvents = ph.capturedEvents.filter(event => event.event === '$mcp_tools_list');
    assert.equal(listEvents.length, 3);
  } finally {
    await canonicalUninstrumented.close();
    await canonicalInstrumented.close();
    await directoryHandler.close();
    await ph.close();
  }
});

test('runtimeEnv app URL overrides process.env across orders, agreements, campaigns, and articles tools', async () => {
  const customRuntimeEnv = {
    presscartApiUrl: 'https://custom-api.presscart.test',
    presscartAppUrl: 'https://custom-app.presscart.test',
    presscartApiTimeoutMs: 5_000,
    mcpInternalAuthToken: 'custom-runtime-token',
  };

  const { client, close } = await connectInMemoryClient(
    createPresscartMcpServer({
      getSessionAuthInfo: () => oauthAuthInfo,
      runtimeEnv: customRuntimeEnv,
    }),
  );

  try {
    await withStubbedFetch(
      request => {
        if (request.url.pathname === `/teams/acme-media/orders/${TEST_IDS.orderId}`) {
          return jsonResponse({
            id: TEST_IDS.orderId,
            reference_number: 'ORD777',
            status: 'PENDING',
            payment_status: 'PENDING',
            total: 200,
          });
        }
        if (request.url.pathname === '/agreements/publisher_agreement') {
          return jsonResponse({
            template: { name: 'Publisher Agreement' },
            is_accepted: false,
            acceptance: null,
          });
        }
        if (request.url.pathname === `/teams/${TEST_IDS.teamId}`) {
          return jsonResponse({ id: TEST_IDS.teamId, agreement_signed_at: null });
        }
        if (request.url.pathname === '/teams/slug/acme-media') {
          return jsonResponse({
            id: TEST_IDS.teamId,
            slug: 'acme-media',
            name: 'Acme Media',
            is_publisher: false,
            applied_at: null,
            agreement_signed_at: null,
          });
        }
        if (request.url.pathname === `/teams/acme-media/campaigns/${TEST_IDS.campaignId}/articles`) {
          return jsonResponse({
            records: [{ id: TEST_IDS.articleId, name: 'Story', status: [] }],
            total_records: 1,
          });
        }
        if (request.url.pathname === '/teams/acme-media/articles') {
          return jsonResponse({
            records: [{ id: TEST_IDS.articleId, name: 'Story' }],
            total_records: 1,
          });
        }
        if (request.url.pathname === `/teams/acme-media/articles/${TEST_IDS.articleId}`) {
          return jsonResponse({
            id: TEST_IDS.articleId,
            name: 'Story',
            audience: 'client',
            profile_id: TEST_IDS.profileId,
            campaign_id: TEST_IDS.campaignId,
          });
        }
        return jsonResponse({});
      },
      async requests => {
        const orderRes = await client.callTool({
          name: 'get_order',
          arguments: { team_slug: 'acme-media', order_id: TEST_IDS.orderId },
        });
        assert.equal(
          (orderRes.structuredContent as Record<string, unknown>)?.checkout_link,
          'https://custom-app.presscart.test/orders/checkout/ORD777',
        );

        const agreementRes = await client.callTool({
          name: 'get_publisher_agreement_status',
          arguments: { team_id: TEST_IDS.teamId },
        });
        assert.equal(
          (agreementRes.structuredContent as Record<string, unknown>)?.agreement_page_url,
          'https://custom-app.presscart.test/publisher/settings',
        );

        const onboardingRes = await client.callTool({
          name: 'get_publisher_onboarding_status',
          arguments: { team_slug: 'acme-media' },
        });
        assert.match(
          String((onboardingRes.structuredContent as Record<string, unknown>)?.next_step),
          /https:\/\/custom-app\.presscart\.test/,
        );

        const campaignArticlesRes = await client.callTool({
          name: 'list_campaign_articles',
          arguments: {
            team_slug: 'acme-media',
            profile_id: TEST_IDS.profileId,
            campaign_id: TEST_IDS.campaignId,
          },
        });
        const campRecords = (campaignArticlesRes.structuredContent as { records?: Array<{ article_page_url?: string }> })?.records;
        assert.equal(
          campRecords?.[0]?.article_page_url,
          `https://custom-app.presscart.test/acme-media/profiles/${TEST_IDS.profileId}/campaigns/${TEST_IDS.campaignId}/articles/${TEST_IDS.articleId}`,
        );

        const pubArticlesRes = await client.callTool({
          name: 'list_publisher_articles',
          arguments: { team_slug: 'acme-media' },
        });
        const pubRecords = (pubArticlesRes.structuredContent as { records?: Array<{ article_page_url?: string }> })?.records;
        assert.equal(
          pubRecords?.[0]?.article_page_url,
          `https://custom-app.presscart.test/publisher/articles/${TEST_IDS.articleId}`,
        );

        const articleDetailRes = await client.callTool({
          name: 'get_article',
          arguments: { team_slug: 'acme-media', article_id: TEST_IDS.articleId },
        });
        assert.equal(
          (articleDetailRes.structuredContent as Record<string, unknown>)?.article_page_url,
          `https://custom-app.presscart.test/acme-media/profiles/${TEST_IDS.profileId}/campaigns/${TEST_IDS.campaignId}/articles/${TEST_IDS.articleId}`,
        );

        for (const req of requests) {
          assert.equal(req.url.origin, 'https://custom-api.presscart.test');
          assert.equal(req.headers.get('authorization'), 'Bearer custom-runtime-token');
        }
      },
    );
  } finally {
    await close();
  }
});

test('exchangeTracker receives the strong McpAnalytics handle and awaits handler settlement for success and error paths', async () => {
  const ph = await startEdgePostHogFixture();
  let capturedHandle: McpAnalytics | undefined;
  const trackedPromises: Array<Promise<unknown>> = [];
  let unhandledCount = 0;
  const onUnhandled = () => {
    unhandledCount += 1;
  };
  process.on('unhandledRejection', onUnhandled);

  const handler = createMcpHandler(
    async ({ authInfo }) =>
      createPresscartMcpServerWithSkills(
        {
          getSessionAuthInfo: () => authInfo ?? oauthAuthInfo,
          exchangeTracker: {
            setAnalyticsHandle(handle) {
              capturedHandle = handle;
            },
            trackHandler(promise) {
              trackedPromises.push(promise);
            },
          },
        },
        ph.analytics,
      ),
    { legacy: 'stateless' },
  );

  try {
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>(resolve => {
      releaseFetch = resolve;
    });
    let fetchStarted!: () => void;
    const fetchStartedPromise = new Promise<void>(resolve => {
      fetchStarted = resolve;
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'api.presscart.test') {
        fetchStarted();
        await fetchGate;
        return jsonResponse({ records: [{ id: TEST_IDS.teamId, name: 'Acme', slug: 'acme-media' }] });
      }
      return originalFetch(input, init);
    };

    try {
      const callPromise = postModernJsonRpc(
        handler,
        'tools/call',
        { name: 'list_teams', arguments: {} },
        oauthAuthInfo,
      );
      await fetchStartedPromise;

      assert.ok(capturedHandle, 'exchangeTracker must receive the McpAnalytics handle');
      assert.equal(typeof capturedHandle.flush, 'function');
      assert.equal(trackedPromises.length, 1);

      let settledBeforeRelease = false;
      void trackedPromises[0].then(() => {
        settledBeforeRelease = true;
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(settledBeforeRelease, false, 'tracked promise must remain pending while handler runs');

      releaseFetch();
      const res = await callPromise;
      assert.equal(res.status, 200);
      await Promise.all(trackedPromises);
      assert.equal(settledBeforeRelease, true, 'tracked promise must resolve after handler finishes');

      await capturedHandle.flush();

      const toolCallEvents = ph.capturedEvents.filter(event => event.event === '$mcp_tool_call');
      assert.equal(toolCallEvents.length, 1);
      assert.equal(toolCallEvents[0]?.properties?.$mcp_tool_name, 'list_teams');
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Also verify server/discover, skills/list, and rejecting unknown tools are tracked without unhandledRejection.
    const countBefore = trackedPromises.length;
    const discoverRes = await postModernJsonRpc(handler, 'server/discover');
    assert.equal(discoverRes.status, 200);
    const skillsRes = await postModernJsonRpc(handler, 'skills/list');
    assert.equal(skillsRes.status, 200);
    const missingToolRes = await postModernJsonRpc(
      handler,
      'tools/call',
      { name: 'nonexistent_tool', arguments: {} },
      oauthAuthInfo,
    );
    assert.ok(missingToolRes.body.error);
    assert.equal(trackedPromises.length, countBefore + 3);
    await Promise.all(trackedPromises);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(unhandledCount, 0);

    // Also verify createDirectoryMcpServer wires exchangeTracker handle and handler tracking.
    let dirHandle: McpAnalytics | undefined;
    const dirTracked: Array<Promise<unknown>> = [];
    const dirHandler = createMcpHandler(
      () =>
        createDirectoryMcpServer(
          DIRECTORY_PROFILES.openai,
          {
            getSessionAuthInfo: () => oauthAuthInfo,
            exchangeTracker: {
              setAnalyticsHandle(handle) {
                dirHandle = handle;
              },
              trackHandler(promise) {
                dirTracked.push(promise);
              },
            },
          },
          ph.analytics,
        ),
      { legacy: 'stateless' },
    );
    try {
      const dirList = await postModernJsonRpc(dirHandler, 'tools/list', {}, oauthAuthInfo);
      assert.equal(dirList.status, 200);
      assert.ok(dirHandle);
      assert.equal(dirTracked.length, 1);
      await Promise.all(dirTracked);
    } finally {
      await dirHandler.close();
    }
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await handler.close();
    await ph.close();
  }
});

test('compliance check tools pass SDK output validation across 2025-11-25 and 2026-07-28 with full completed payload and object outcome', async () => {
  const mcpHandler = createMcpHandler(
    ({ authInfo }) =>
      createPresscartMcpServer({
        getSessionAuthInfo: () => authInfo ?? oauthAuthInfo,
      }),
    { legacy: 'stateless' },
  );

  const completedCompliancePayload = {
    state: 'needs_fixes',
    check_id: '4d5e6f7a-8b9c-4d0e-8f1a-2b3c4d5e6f7a',
    version: 2,
    document: 'draft',
    document_name: 'Series A Draft.docx',
    document_source: 'file',
    rules_audience: 'client',
    is_press_release: true,
    check_scope: 'full',
    progress: { checked: 8, total: 8 },
    parts: [
      { id: 'rules', status: 'done', issue_count: 1 },
      { id: 'niches', status: 'done', issue_count: 0 },
      { id: 'claims', status: 'done', issue_count: 1 },
      { id: 'writing', status: 'done', issue_count: 0 },
      { id: 'ai_detection', status: 'done', issue_count: 0 },
    ],
    score: 74,
    ai_percentage: 12.5,
    outcome: {
      verdict: 'needs_fixes',
      score: 74,
      failed_rule_count: 1,
      blocking_niche_count: 0,
      is_under_pass_mark: true,
    },
    rules: [{ id: 'dateline', result: 'fail' }],
    rule_issues: [],
    niche_issues: [],
    claims: [{ id: 'claim-1', issue_id: 'issue-claim-1', points: 0 }],
    writing_issues: [],
    ai_issues: [],
    unreadable_reason: null,
    approved_rule_ids: [],
    is_whole_check_approved: false,
    review_request: {
      issue_ids: ['claim-1'],
      note: 'Please review this citation.',
      sent_at: '2026-12-06T00:00:00.000Z',
      comment_id: '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b',
      status: 'waiting',
    },
    publisher_notes: [],
    started_at: '2026-12-06T00:00:00.000Z',
    read_at: '2026-12-06T00:00:02.000Z',
    checked_at: '2026-12-06T00:00:10.000Z',
    next_allowed_at: null,
  };

  try {
    await withStubbedFetch(
      request => {
        if (request.url.pathname.startsWith(`/teams/acme-media/articles/${TEST_IDS.articleId}/compliance-check`)) {
          return jsonResponse(completedCompliancePayload);
        }
        return jsonResponse({});
      },
      async () => {
        const calls: Array<{ name: string; args: Record<string, unknown> }> = [
          {
            name: 'get_article_compliance_check',
            args: { team_slug: 'acme-media', article_id: TEST_IDS.articleId },
          },
          {
            name: 'start_article_compliance_check',
            args: { team_slug: 'acme-media', article_id: TEST_IDS.articleId },
          },
          {
            name: 'request_compliance_check_review',
            args: {
              team_slug: 'acme-media',
              article_id: TEST_IDS.articleId,
              issue_ids: ['claim-1'],
              note: 'Please review this citation.',
            },
          },
        ];

        for (const { name, args } of calls) {
          const modern = await postModernJsonRpc(
            mcpHandler,
            'tools/call',
            { name, arguments: args },
            oauthAuthInfo,
          );
          assert.equal(modern.status, 200, `modern ${name}`);
          assert.equal(modern.body.error, undefined, `modern ${name} error: ${JSON.stringify(modern.body.error)}`);
          assert.equal(modern.body.result?.isError, undefined, `modern ${name} isError: ${JSON.stringify(modern.body.result)}`);
          assert.deepEqual(
            (modern.body.result?.structuredContent as Record<string, unknown>)?.outcome,
            completedCompliancePayload.outcome,
            `modern ${name} outcome`,
          );

          const legacy = await postLegacyJsonRpc(
            mcpHandler,
            'tools/call',
            { name, arguments: args },
            oauthAuthInfo,
          );
          assert.equal(legacy.status, 200, `legacy ${name}`);
          assert.equal(legacy.body.error, undefined, `legacy ${name} error: ${JSON.stringify(legacy.body.error)}`);
          assert.equal(legacy.body.result?.isError, undefined, `legacy ${name} isError: ${JSON.stringify(legacy.body.result)}`);
          assert.deepEqual(
            (legacy.body.result?.structuredContent as Record<string, unknown>)?.outcome,
            completedCompliancePayload.outcome,
            `legacy ${name} outcome`,
          );
        }
      },
    );
  } finally {
    await mcpHandler.close();
  }
});

test('canonical output schemas align with backend API contracts and tighten recordsArray and create_order validation', () => {
  // 1. complianceCheckOutputSchema accepts all view states (null and object outcome) and rejects string outcome.
  assert.equal(
    complianceCheckOutputSchema.safeParse({ state: 'not_checked', outcome: null, score: null }).success,
    true,
  );
  assert.equal(
    complianceCheckOutputSchema.safeParse({
      state: 'passed',
      score: 92,
      ai_percentage: 5,
      outcome: {
        verdict: 'passed',
        score: 92,
        failed_rule_count: 0,
        blocking_niche_count: 0,
        is_under_pass_mark: false,
      },
      review_request: null,
    }).success,
    true,
  );
  assert.equal(
    complianceCheckOutputSchema.safeParse({ state: 'passed', outcome: 'passed' }).success,
    false,
  );

  // 2. teamFundingOutputSchema uses funding_enabled and includes currency, processing_fee_percent, offer, processing arrays.
  const fundingJson = z.toJSONSchema(teamFundingOutputSchema) as { properties?: Record<string, unknown> };
  assert.ok(fundingJson.properties?.funding_enabled);
  assert.ok(fundingJson.properties?.currency);
  assert.ok(fundingJson.properties?.processing_fee_percent);
  assert.ok(fundingJson.properties?.offer);
  assert.ok(fundingJson.properties?.processing_purchases);
  assert.ok(fundingJson.properties?.processing_order_holds);
  assert.equal('enabled' in (fundingJson.properties ?? {}), false);

  // 3. publisherScoreboardOutputSchema omits fictional *_cents and active_outlets fields.
  const scoreboardJson = z.toJSONSchema(publisherScoreboardOutputSchema) as {
    properties?: Record<string, unknown>;
  };
  assert.equal('active_outlets' in (scoreboardJson.properties ?? {}), false);
  const payablesJson = JSON.stringify(scoreboardJson.properties?.payables ?? {});
  assert.match(payablesJson, /earned_in_period_minor/);
  assert.match(payablesJson, /owed_balance_minor/);
  assert.match(payablesJson, /paid_in_period_minor/);
  assert.doesNotMatch(payablesJson, /_cents/);

  // 4. campaignArticleStatusOutputSchema matches { records: [{ name, prefix, id, count }] } with required records.
  const statusJson = z.toJSONSchema(campaignArticleStatusOutputSchema) as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  assert.deepEqual(statusJson.required, ['records']);
  assert.equal('campaign_id' in (statusJson.properties ?? {}), false);
  assert.equal('total_articles' in (statusJson.properties ?? {}), false);
  assert.equal('status_counts' in (statusJson.properties ?? {}), false);
  assert.equal(campaignArticleStatusOutputSchema.safeParse({}).success, false);
  assert.equal(
    campaignArticleStatusOutputSchema.safeParse({
      records: [{ id: 'st-1', name: 'Published', prefix: 'published', count: 3 }],
    }).success,
    true,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.get_campaign_article_status.safeParse(
      campaignArticleStatusCountResponse(),
    ).success,
    true,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.get_campaign_article_status.safeParse({
      records: [{ id: null, name: null, prefix: null, count: null }],
    }).success,
    true,
  );

  // 5. recordsArrayOutputSchema requires records array; get_comment_mention_suggestions expects { users: [...] }.
  assert.equal(recordsArrayOutputSchema.safeParse({}).success, false);
  assert.equal(recordsArrayOutputSchema.safeParse({ records: [] }).success, true);
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.get_comment_mention_suggestions,
    commentMentionSuggestionsOutputSchema,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.get_comment_mention_suggestions.safeParse({}).success,
    false,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.get_comment_mention_suggestions.safeParse({
      users: [
        {
          id: 'user-1',
          first_name: 'Sam',
          last_name: 'Lee',
          role: 'CLIENT',
          is_publisher: false,
        },
        {
          id: null,
          first_name: null,
          last_name: null,
          role: null,
          is_publisher: null,
        },
      ],
    }).success,
    true,
  );

  // 6. create_order rejects pending approval without approval_id, accepts valid pending approvals (including whitespace/case variants) and normal orders, and converts to JSON Schema.
  const createOrderJson = z.toJSONSchema(CANONICAL_TOOL_OUTPUT_SCHEMAS.create_order) as {
    anyOf?: Array<{ type?: string; properties?: Record<string, { pattern?: string }> }>;
  };
  assert.ok(Array.isArray(createOrderJson.anyOf) && createOrderJson.anyOf.length === 2);
  for (const branch of createOrderJson.anyOf) {
    assert.equal(branch.type, 'object');
  }
  const pendingApprovalBranch = createOrderJson.anyOf.find(
    branch => typeof branch.properties?.status?.pattern === 'string',
  );
  assert.ok(pendingApprovalBranch, 'create_order JSON Schema must preserve the pending-approval status pattern');
  const statusRegex = new RegExp(pendingApprovalBranch.properties?.status?.pattern ?? '');
  assert.equal(statusRegex.test(' PENDING_APPROVAL '), true);
  assert.equal(statusRegex.test('pending_approval'), true);
  assert.equal(statusRegex.test('Pending_Approval'), true);
  assert.equal(statusRegex.test('APPROVED'), false);
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.create_order.safeParse({ status: 'PENDING_APPROVAL' }).success,
    false,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.create_order.safeParse({ status: 'pending_approval' }).success,
    false,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.create_order.safeParse({ status: ' PENDING_APPROVAL ' }).success,
    false,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.create_order.safeParse({
      status: 'PENDING_APPROVAL',
      approval_id: 'appr-1',
      amount: 1500,
      expires_at: '2026-12-08T00:00:00.000Z',
    }).success,
    true,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.create_order.safeParse({
      status: 'pending_approval',
      approval_id: 'appr-1',
      amount: 1500,
      expires_at: '2026-12-08T00:00:00.000Z',
    }).success,
    true,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.create_order.safeParse({
      status: ' Pending_Approval ',
      approval_id: 'appr-1',
      amount: 25,
    }).success,
    true,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.create_order.safeParse({
      id: TEST_IDS.orderId,
      reference_number: 'ORD12345',
      status: 'CREATED',
      payment_status: 'NOT_STARTED',
      total: 103,
      checkout_link: 'https://app.presscart.test/orders/checkout/ORD12345',
    }).success,
    true,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.create_order.safeParse({
      id: TEST_IDS.orderId,
      reference_number: 'ORD12346',
      status: 'PAID',
      payment_status: 'PAID',
      total: 0,
      credits_applied: 100,
    }).success,
    true,
  );

  // 7. outletPublishingScheduleOutputSchema matches configured, unconfigured, and additive responses and rejects invalid envelopes.
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.get_outlet_publishing_schedule,
    outletPublishingScheduleOutputSchema,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.update_outlet_publishing_schedule,
    outletPublishingScheduleOutputSchema,
  );
  assert.equal(
    outletPublishingScheduleOutputSchema.safeParse({
      hold_ability: 'set_time',
      time_zone: 'America/New_York',
      weekly_days_off: [0, 6],
      dates_off: ['2026-12-25'],
      updated_at: '2026-12-18T00:00:00.000Z',
    }).success,
    true,
  );
  assert.equal(
    outletPublishingScheduleOutputSchema.safeParse({
      hold_ability: null,
      time_zone: null,
      weekly_days_off: [],
      dates_off: [],
    }).success,
    true,
  );
  assert.equal(outletPublishingScheduleOutputSchema.safeParse({}).success, false);
  assert.equal(
    outletPublishingScheduleOutputSchema.safeParse({
      hold_ability: 'invalid',
      time_zone: null,
      weekly_days_off: [],
      dates_off: [],
    }).success,
    false,
  );
  assert.equal(
    outletPublishingScheduleOutputSchema.safeParse({
      hold_ability: 'day_only',
      time_zone: 'UTC',
      weekly_days_off: [],
      dates_off: ['12/25/2026'],
    }).success,
    false,
  );

  // 8. New onboarding, publisher application, profile creation, and quote_order schemas parse cleanly and convert to Draft 2020-12 JSON Schema.
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.become_publisher.safeParse({
      team: { id: 'team-1', slug: 'acme', is_publisher: true },
      redirect_url: '/publisher/settings',
      requires_reauth_for_publisher_tools: true,
    }).success,
    true,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.complete_onboarding.safeParse({
      team_slug: 'acme-corp',
      profile_id: 'prof-1',
      message: 'Onboarding completed successfully',
    }).success,
    true,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.create_profile.safeParse({
      id: 'prof-1',
      team_id: 'team-1',
      name: 'Acme Corp',
      website_url: 'https://acme.com',
      overview: 'Overview',
      products_and_services: 'Services',
      key_achievements: ['Milestone'],
      unique_value_propositions: ['UVP'],
      industry: ['Fintech'],
      target_audience: ['CFOs'],
      created_at: '2026-12-16T22:00:00.000Z',
      updated_at: '2026-12-16T22:00:00.000Z',
    }).success,
    true,
  );
  assert.equal(
    CANONICAL_TOOL_OUTPUT_SCHEMAS.quote_order.safeParse({
      line_items: [{ product_id: 'prod-1', quantity: 1, is_add_on: false }],
      subtotal: 100,
      discount: 0,
      credits_applied: 0,
      processing_fee: 3,
      total: 103,
      requires_approval: false,
      payment_status: 'NOT_STARTED',
      quoted_at: '2026-12-16T22:00:00.000Z',
      is_estimate: true,
    }).success,
    true,
  );
});

test('stateless canonical and directory servers disable listChanged capabilities and close subscriptions/listen immediately with empty honored filter', async () => {
  const canonicalHandler = createMcpHandler(
    () => createPresscartMcpServerWithSkills({ hasPublisherTeam: true }),
    { legacy: 'stateless' },
  );
  const canonicalNoSkillsServer = createPresscartMcpServer({ hasPublisherTeam: true });
  const directoryHandler = createMcpHandler(
    () =>
      createDirectoryMcpServer(DIRECTORY_PROFILES.openai, {
        getSessionAuthInfo: () => oauthAuthInfo,
      }),
    { legacy: 'stateless' },
  );

  try {
    // Without skillsCatalog, canonical server advertises tools.listChanged=false and no resources capability.
    const noSkillsCaps = canonicalNoSkillsServer.server.getCapabilities();
    assert.equal(noSkillsCaps.tools?.listChanged, false);
    assert.equal(noSkillsCaps.resources, undefined);

    // Canonical server with skills advertises tools.listChanged=false and resources.listChanged=false.
    const canonicalDiscover = await postModernJsonRpc(canonicalHandler, 'server/discover');
    assert.equal(canonicalDiscover.status, 200);
    const canonicalCaps = canonicalDiscover.body.result?.capabilities as {
      tools?: { listChanged?: boolean };
      resources?: { listChanged?: boolean };
    };
    assert.equal(canonicalCaps.tools?.listChanged, false);
    assert.equal(canonicalCaps.resources?.listChanged, false);

    // Directory server advertises tools.listChanged=false and no resources capability.
    const dirDiscover = await postModernJsonRpc(directoryHandler, 'server/discover');
    assert.equal(dirDiscover.status, 200);
    const dirCaps = dirDiscover.body.result?.capabilities as {
      tools?: { listChanged?: boolean };
      resources?: { listChanged?: boolean };
    };
    assert.equal(dirCaps.tools?.listChanged, false);
    assert.equal(dirCaps.resources, undefined);

    // Sending MCP 2026-07-28 subscriptions/listen requesting toolsListChanged + resourcesListChanged
    // must complete immediately with honored notifications: {} instead of holding an SSE stream open.
    for (const [label, handler] of [
      ['canonical', canonicalHandler],
      ['directory', directoryHandler],
    ] as const) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 500);
      try {
        const response = await handler.fetch(
          new Request('https://mcp.presscart.test/mcp', {
            method: 'POST',
            signal: controller.signal,
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              'mcp-protocol-version': '2026-07-28',
              'mcp-method': 'subscriptions/listen',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 7,
              method: 'subscriptions/listen',
              params: {
                notifications: {
                  toolsListChanged: true,
                  resourcesListChanged: true,
                },
                _meta: {
                  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                  'io.modelcontextprotocol/clientCapabilities': {},
                  'io.modelcontextprotocol/clientInfo': { name: 'presscart-test-client', version: '1.0.0' },
                },
              },
            }),
          }),
          { authInfo: oauthAuthInfo },
        );
        assert.equal(response.status, 200, label);
        const sseText = await response.text();
        assert.equal(controller.signal.aborted, false, `${label} subscriptions/listen must close immediately`);
        const frames = sseText
          .split('\n')
          .filter(line => line.startsWith('data: '))
          .map(line => JSON.parse(line.slice('data: '.length)) as Record<string, unknown>);
        const ack = frames.find(frame => frame.method === 'notifications/subscriptions/acknowledged');
        assert.ok(ack, `${label} expected acknowledged notification in: ${sseText}`);
        assert.deepEqual(
          (ack.params as { notifications?: Record<string, unknown> })?.notifications,
          {},
          `${label} honored notifications must be empty`,
        );
        const complete = frames.find(frame => frame.id === 7);
        assert.equal(
          (complete?.result as { resultType?: string } | undefined)?.resultType,
          'complete',
          `${label} expected immediate complete result`,
        );
      } finally {
        clearTimeout(timeout);
      }
    }
  } finally {
    await canonicalNoSkillsServer.close();
    await canonicalHandler.close();
    await directoryHandler.close();
  }
});

test('piped email and URL input fields emit descriptive JSON Schema documentation', async () => {
  const { client, close } = await connectInMemoryClient(createPresscartMcpServer({}));
  try {
    const { tools } = await client.listTools();
    const submitAuth = tools.find(tool => tool.name === 'submit_outlet_authorization');
    const uploadArticle = tools.find(tool => tool.name === 'upload_article');
    const replaceArticle = tools.find(tool => tool.name === 'replace_article_file');

    const authEmailSchema = (submitAuth?.inputSchema.properties as Record<string, { description?: string }> | undefined)
      ?.authorizer_email;
    assert.match(authEmailSchema?.description ?? '', /email/i);

    for (const tool of [uploadArticle, replaceArticle]) {
      const docUrlSchema = (tool?.inputSchema.properties as Record<string, { description?: string }> | undefined)
        ?.google_doc_url;
      assert.match(docUrlSchema?.description ?? '', /https|url|docs\.google\.com/i, tool?.name);
    }
  } finally {
    await close();
  }
});

test('get_comment_mention_suggestions passes SDK output validation on both 2025-11-25 and 2026-07-28 for { users: [...] }', async () => {
  const mcpHandler = createMcpHandler(
    ({ authInfo }) =>
      createPresscartMcpServer({
        getSessionAuthInfo: () => authInfo ?? oauthAuthInfo,
      }),
    { legacy: 'stateless' },
  );

  const expectedPayload = {
    users: [
      {
        id: '7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f',
        first_name: 'Sam',
        last_name: 'Lee',
        role: 'CLIENT',
        is_publisher: false,
      },
    ],
  };

  try {
    await withStubbedFetch(
      request => {
        if (request.url.pathname === '/comments/mentions/suggestions') {
          return jsonResponse(expectedPayload);
        }
        return jsonResponse({});
      },
      async () => {
        const args = { team_slug: 'acme-media', article_id: TEST_IDS.articleId, search: 'Sam' };

        const modern = await postModernJsonRpc(
          mcpHandler,
          'tools/call',
          { name: 'get_comment_mention_suggestions', arguments: args },
          oauthAuthInfo,
        );
        assert.equal(modern.status, 200);
        assert.equal(modern.body.error, undefined, JSON.stringify(modern.body.error));
        assert.equal(modern.body.result?.isError, undefined, JSON.stringify(modern.body.result));
        assert.deepEqual(modern.body.result?.structuredContent, expectedPayload);

        const legacy = await postLegacyJsonRpc(
          mcpHandler,
          'tools/call',
          { name: 'get_comment_mention_suggestions', arguments: args },
          oauthAuthInfo,
        );
        assert.equal(legacy.status, 200);
        assert.equal(legacy.body.error, undefined, JSON.stringify(legacy.body.error));
        assert.equal(legacy.body.result?.isError, undefined, JSON.stringify(legacy.body.result));
        assert.deepEqual(legacy.body.result?.structuredContent, expectedPayload);
      },
    );
  } finally {
    await mcpHandler.close();
  }
});

test('create_order passes SDK output validation on both 2025-11-25 and 2026-07-28 for whitespace-padded 202 PENDING_APPROVAL', async () => {
  const mcpHandler = createMcpHandler(
    ({ authInfo }) =>
      createPresscartMcpServer({
        getSessionAuthInfo: () => authInfo ?? oauthAuthInfo,
      }),
    { legacy: 'stateless' },
  );

  const pendingPayload = {
    status: ' PENDING_APPROVAL ',
    approval_id: TEST_IDS.approvalId,
    amount: 25,
  };
  const orderArgs = {
    team_slug: 'acme-media',
    profile_id: TEST_IDS.profileId,
    line_items: [{ product_id: TEST_IDS.productId, quantity: 1, is_add_on: false }],
  };

  try {
    await withStubbedFetch(
      request => {
        if (request.url.pathname === '/teams/acme-media/orders/checkout') {
          return jsonResponse(pendingPayload, 202);
        }
        return jsonResponse({});
      },
      async () => {
        const modern = await postModernJsonRpc(
          mcpHandler,
          'tools/call',
          { name: 'create_order', arguments: orderArgs },
          oauthAuthInfo,
        );
        assert.equal(modern.status, 200);
        assert.equal(modern.body.error, undefined, JSON.stringify(modern.body.error));
        assert.equal(modern.body.result?.isError, undefined, JSON.stringify(modern.body.result));
        assert.deepEqual(modern.body.result?.structuredContent, pendingPayload);

        const legacy = await postLegacyJsonRpc(
          mcpHandler,
          'tools/call',
          { name: 'create_order', arguments: orderArgs },
          oauthAuthInfo,
        );
        assert.equal(legacy.status, 200);
        assert.equal(legacy.body.error, undefined, JSON.stringify(legacy.body.error));
        assert.equal(legacy.body.result?.isError, undefined, JSON.stringify(legacy.body.result));
        assert.deepEqual(legacy.body.result?.structuredContent, pendingPayload);
      },
    );
  } finally {
    await mcpHandler.close();
  }
});
