import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';

const { registerTeamTools } = await import('./teams.js');

const ids = {
  teamId: '0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f',
  profileId: '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7',
};

test('list_teams calls GET /teams with pagination, sort, and include_archived params', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), method: init?.method });
    return jsonResponse({
      records: [{ id: ids.teamId, slug: 'raintech', name: 'Raintech' }],
      total_records: 1,
    });
  }) as typeof fetch;

  try {
    const tool = getTool('list_teams');
    assert.equal(tool.config.annotations.readOnlyHint, true);

    const parsed = z.object(tool.config.inputSchema).parse({
      limit: 10,
      page: 1,
      sort_by: 'name',
      order_by: 'asc',
      include_archived: false,
    });
    const result = await tool.handler(parsed, apiTokenExtra());

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, 'GET');
    const url = new URL(calls[0].url);
    assert.equal(url.pathname, '/teams');
    assert.equal(url.searchParams.get('limit'), '10');
    assert.equal(url.searchParams.get('page'), '1');
    assert.equal(url.searchParams.get('sort_by'), 'name');
    assert.equal(url.searchParams.get('order_by'), 'asc');
    assert.equal(url.searchParams.get('include_archived'), 'false');

    assert.deepEqual(toolOutput(result), {
      records: [{ id: ids.teamId, slug: 'raintech', name: 'Raintech' }],
      total_records: 1,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('get_team calls GET /teams/slug/{team_slug} and returns curated team details', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), method: init?.method });
    return jsonResponse({
      id: ids.teamId,
      slug: 'raintech',
      name: 'Raintech',
      type: 'agency',
      billing_email: 'billing@example.com',
      contact_email: 'contact@example.com',
      internal_secret: 'should-not-pass',
    });
  }) as typeof fetch;

  try {
    const tool = getTool('get_team');
    assert.equal(tool.config.annotations.readOnlyHint, true);

    const parsed = z.object(tool.config.inputSchema).parse({ team_slug: 'raintech' });
    const result = await tool.handler(parsed, apiTokenExtra());

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, 'GET');
    assert.equal(new URL(calls[0].url).pathname, '/teams/slug/raintech');
    assert.deepEqual(toolOutput(result), {
      name: 'Raintech',
      type: 'agency',
      billing_email: 'billing@example.com',
      contact_email: 'contact@example.com',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('list_profiles uses explicit team_id or falls back to bound session team_id', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), method: init?.method });
    return jsonResponse({
      records: [{ id: ids.profileId, name: 'Acme Robotics' }],
    });
  }) as typeof fetch;

  try {
    const tool = getTool('list_profiles');
    assert.equal(tool.config.annotations.readOnlyHint, true);

    const explicitParsed = z.object(tool.config.inputSchema).parse({
      team_id: ids.teamId,
      limit: 25,
      include_archived: true,
    });
    await tool.handler(explicitParsed, apiTokenExtra());

    const fallbackParsed = z.object(tool.config.inputSchema).parse({});
    await tool.handler(fallbackParsed, apiTokenExtra(ids.teamId));

    assert.equal(calls.length, 2);
    const firstUrl = new URL(calls[0].url);
    assert.equal(firstUrl.pathname, `/teams/${ids.teamId}/profiles`);
    assert.equal(firstUrl.searchParams.get('limit'), '25');
    assert.equal(firstUrl.searchParams.get('include_archived'), 'true');

    const secondUrl = new URL(calls[1].url);
    assert.equal(secondUrl.pathname, `/teams/${ids.teamId}/profiles`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('get_profile fetches full profile details and strips sensitive fields', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), method: init?.method });
    return jsonResponse({
      id: ids.profileId,
      name: 'Acme Robotics',
      overview: 'Autonomous warehouse robotics.',
      products_and_services: 'Fleet orchestration and AMR hardware.',
      social_links: ['https://linkedin.com/company/acme-robotics'],
      unique_value_propositions: ['2x throughput'],
      industry: ['Robotics', 'Logistics'],
      target_audience: ['Supply chain leaders'],
      previous_press_links: ['https://tech.example/acme-series-b'],
      founded_year: 2019,
      contact_email: 'founder@example.com',
      stripe_customer_id: 'cus_secret',
    });
  }) as typeof fetch;

  try {
    const tool = getTool('get_profile');
    assert.equal(tool.config.annotations.readOnlyHint, true);

    assert.equal(
      z
        .object(tool.config.inputSchema)
        .safeParse({ team_slug: 'raintech', profile_id: 'invalid-uuid' }).success,
      false
    );

    const parsed = z.object(tool.config.inputSchema).parse({
      team_slug: 'raintech',
      profile_id: ids.profileId,
    });
    const result = await tool.handler(parsed, apiTokenExtra());

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, 'GET');
    assert.equal(
      new URL(calls[0].url).pathname,
      `/teams/raintech/profiles/${ids.profileId}`
    );

    const output = toolOutput(result);
    assert.equal(collectKeys(output).has('contact_email'), false);
    assert.equal(collectKeys(output).has('stripe_customer_id'), false);
    assert.deepEqual(output, {
      id: ids.profileId,
      name: 'Acme Robotics',
      overview: 'Autonomous warehouse robotics.',
      products_and_services: 'Fleet orchestration and AMR hardware.',
      social_links: ['https://linkedin.com/company/acme-robotics'],
      unique_value_propositions: ['2x throughput'],
      industry: ['Robotics', 'Logistics'],
      target_audience: ['Supply chain leaders'],
      previous_press_links: ['https://tech.example/acme-series-b'],
      founded_year: 2019,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('update_profile sends founded_year integer, clears with null, omits when undefined, and rejects invalid years', async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    return jsonResponse({ id: ids.profileId, updated: true });
  }) as typeof fetch;

  try {
    const tool = getTool('update_profile');
    assert.equal(tool.config.annotations.readOnlyHint, false);
    assert.equal(tool.config.annotations.destructiveHint, false);
    const schema = z.object(tool.config.inputSchema);
    const currentYear = new Date().getFullYear();

    // Rejects invalid founded_year values
    for (const invalidYear of [1799, currentYear + 1, 2020.5, '2020']) {
      const parsed = schema.safeParse({
        team_slug: 'raintech',
        profile_id: ids.profileId,
        founded_year: invalidYear,
      });
      assert.equal(parsed.success, false, `founded_year ${String(invalidYear)} should be rejected`);
    }

    // Rejects empty update without calling fetch
    await assert.rejects(
      () =>
        tool.handler(
          schema.parse({ team_slug: 'raintech', profile_id: ids.profileId }),
          apiTokenExtra()
        ),
      /At least one profile field is required/
    );
    assert.equal(calls.length, 0);

    // Valid integer founded_year alongside other fields
    await tool.handler(
      schema.parse({
        team_slug: 'raintech',
        profile_id: ids.profileId,
        name: 'Acme Robotics',
        industry: ['Robotics'],
        founded_year: currentYear,
      }),
      apiTokenExtra()
    );

    // Boundary 1800
    await tool.handler(
      schema.parse({
        team_slug: 'raintech',
        profile_id: ids.profileId,
        founded_year: 1800,
      }),
      apiTokenExtra()
    );

    // Explicit null clearing founded_year
    await tool.handler(
      schema.parse({
        team_slug: 'raintech',
        profile_id: ids.profileId,
        founded_year: null,
      }),
      apiTokenExtra()
    );

    // Omitted founded_year when updating another field
    await tool.handler(
      schema.parse({
        team_slug: 'raintech',
        profile_id: ids.profileId,
        overview: 'Updated overview.',
      }),
      apiTokenExtra()
    );

    assert.equal(calls.length, 4);
    for (const call of calls) {
      assert.equal(call.method, 'PATCH');
      assert.equal(new URL(call.url).pathname, `/teams/raintech/profiles/${ids.profileId}`);
    }

    assert.deepEqual(JSON.parse(calls[0].body ?? '{}'), {
      name: 'Acme Robotics',
      industry: ['Robotics'],
      founded_year: currentYear,
    });
    assert.deepEqual(JSON.parse(calls[1].body ?? '{}'), { founded_year: 1800 });

    const clearBody = JSON.parse(calls[2].body ?? '{}') as Record<string, unknown>;
    assert.equal('founded_year' in clearBody, true);
    assert.deepEqual(clearBody, { founded_year: null });

    const omitBody = JSON.parse(calls[3].body ?? '{}') as Record<string, unknown>;
    assert.equal('founded_year' in omitBody, false);
    assert.deepEqual(omitBody, { overview: 'Updated overview.' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
};

type ToolConfig = {
  description: string;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean };
  inputSchema: z.ZodRawShape;
};

type RegisteredTool = {
  config: ToolConfig;
  handler: (input: Record<string, unknown>, extra: unknown) => Promise<ToolResult>;
};

function getTool(name: string): RegisteredTool {
  const tools = new Map<string, RegisteredTool>();

  registerTeamTools(
    {
      registerTool(
        toolName: string,
        config: ToolConfig,
        handler: RegisteredTool['handler']
      ) {
        tools.set(toolName, { config, handler });
      },
    } as never,
    {}
  );

  const tool = tools.get(name);
  assert.ok(tool, `${name} should be registered`);
  return tool;
}

function apiTokenExtra(teamId?: string) {
  return {
    authInfo: {
      token: 'api-token-placeholder',
      extra: {
        source: 'api_token',
        presscart_api_token: 'api-token-placeholder',
        ...(teamId ? { team_id: teamId } : {}),
      },
    },
  };
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function toolOutput(result: ToolResult | undefined): Record<string, unknown> {
  assert.ok(result, 'tool handler should return a result');
  const parsed: unknown = JSON.parse(result.content[0]?.text ?? 'null');
  assert.deepEqual(result.structuredContent, parsed);
  assert.ok(isRecord(parsed), 'tool output should be a JSON object');
  return parsed;
}

function collectKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
  } else if (isRecord(value)) {
    for (const [key, nested] of Object.entries(value)) {
      keys.add(key);
      collectKeys(nested, keys);
    }
  }
  return keys;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
