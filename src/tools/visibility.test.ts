import assert from 'node:assert/strict';
import test from 'node:test';

import { PresscartApiError } from '../api.js';
import { PUBLISHER_ONLY_TOOL_NAMES } from './index.js';
import { CANONICAL_TOOL_OUTPUT_SCHEMAS } from './output-schemas.js';
import {
  apiTokenExtra,
  createToolHarness,
  getRegisteredTool,
  jsonResponse,
  toolOutput,
  withStubbedFetch,
} from './tool-test.fixtures.js';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';

const { registerVisibilityTools } = await import('./visibility.js');

const ids = {
  panelId: '4b0f4d1e-6f3a-4a52-8d57-0a5c6a6d9f11',
  waveId: '9a7c2f10-3b55-4f0e-9a1d-7c1c2b8e3d22',
  prevWaveId: 'c5d3e9b4-1a2f-4c7e-8b6a-2f9d4e1a7b33',
  profileId: '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7',
  outletId: 'e1a4b7c2-5d3f-4e8a-9c1b-6a2d8f4e0b44',
};

const VISIBILITY_TOOL_NAMES = [
  'get_visibility_panel_state',
  'get_visibility_overview',
  'get_visibility_gaps',
  'get_visibility_citations',
  'suggest_visibility_prompts',
  'run_visibility_wave',
] as const;

const EM_DASH = String.fromCharCode(0x2014);

const getTool = (name: string) => getRegisteredTool(registerVisibilityTools, name);

const gapsResponse = {
  panel_id: ids.panelId,
  wave_id: ids.waveId,
  source: 'gaps',
  gaps: [
    {
      registrable_domain: 'forbes.com',
      source_type: 'editorial',
      citation_count: 14,
      engines: ['chatgpt', 'perplexity'],
      brand_mentioned_rate: 0,
      gap_score: 9.5,
      catalog_match: {
        outlet_id: ids.outletId,
        outlet_slug: 'forbes',
        name: 'Forbes',
        starting_price_cents: 250000,
        turnaround_days: 7,
        discover_url: 'https://app.presscart.test/discover/forbes',
      },
      action_state: 'buy_in_discover',
    },
    {
      registrable_domain: 'smallblog.example',
      source_type: 'editorial',
      citation_count: 3,
      engines: ['gemini'],
      catalog_match: null,
      action_state: 'request_outlet',
    },
    {
      registrable_domain: 'reddit.com',
      source_type: 'community',
      citation_count: 8,
      engines: ['claude'],
      catalog_match: null,
      action_state: 'community',
    },
  ],
};

test('registers exactly the six AI Visibility tools', () => {
  const tools = createToolHarness(registerVisibilityTools);
  assert.deepEqual([...tools.keys()], [...VISIBILITY_TOOL_NAMES]);
});

test('AI Visibility tools stay buyer-visible and declare canonical output schemas', () => {
  for (const name of VISIBILITY_TOOL_NAMES) {
    assert.equal(PUBLISHER_ONLY_TOOL_NAMES.has(name), false, `${name} must be buyer-visible`);
    assert.ok(getTool(name).config.outputSchema, `${name} must declare an outputSchema`);
    assert.equal(getTool(name).config.outputSchema, CANONICAL_TOOL_OUTPUT_SCHEMAS[name]);
  }
});

test('AI Visibility tool copy has no em dashes and makes no guaranteed-citation or 2x claims', () => {
  for (const name of VISIBILITY_TOOL_NAMES) {
    const { config } = getTool(name);
    const text = `${config.title ?? ''}\n${config.description}\n${JSON.stringify(
      CANONICAL_TOOL_OUTPUT_SCHEMAS[name]
    )}`;
    assert.equal(text.includes(EM_DASH), false, `${name} must not contain em dashes`);
    assert.doesNotMatch(text, /2x/i, `${name} must not mention 2x`);
    assert.doesNotMatch(text, /guaranteed/i, `${name} must not promise guaranteed citations`);
  }
});

test('read tools are read-only and run_visibility_wave is a non-idempotent additive write', () => {
  for (const name of [
    'get_visibility_panel_state',
    'get_visibility_overview',
    'get_visibility_gaps',
    'get_visibility_citations',
    'suggest_visibility_prompts',
  ]) {
    const { annotations } = getTool(name).config;
    assert.equal(annotations.readOnlyHint, true, name);
    assert.equal(annotations.destructiveHint, false, name);
  }

  const run = getTool('run_visibility_wave').config;
  assert.equal(run.annotations.readOnlyHint, false);
  assert.equal(run.annotations.destructiveHint, false);
  assert.equal(run.annotations.idempotentHint, false);
  assert.match(run.description, /explicit confirmation/i);
  assert.match(run.description, /Presscart Balance/);
  assert.match(run.description, /no dry run/i);
  assert.match(run.description, /suggest_visibility_prompts/);
});

test('suggest_visibility_prompts posts to /panels/suggest-prompts for starter prompts', async () => {
  const suggested = {
    domain: 'acme.io',
    brand_name: 'Acme',
    competitors: ['RivalCo'],
    prompts: [
      { prompt: 'best workflow automation tools for B2B teams', prompt_type: 'unbranded', topic: 'Category' },
    ],
    free_tier_limits: { max_prompts: 5, engines: ['chatgpt', 'google_ai_mode'] },
  };
  await withStubbedFetch(
    () => jsonResponse(suggested),
    async calls => {
      const tool = getTool('suggest_visibility_prompts');
      const parsed = tool.config.inputSchema.parse({
        team_slug: 'acme',
        domain: 'acme.io',
        brand_name: 'Acme',
      });
      const result = await tool.handler(parsed, apiTokenExtra());
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'POST');
      assert.equal(calls[0]?.url.pathname, '/teams/acme/visibility-unwrapped/panels/suggest-prompts');
      assert.deepEqual(toolOutput(result), suggested);
    }
  );
});

test('get_visibility_panel_state calls GET /teams/{slug}/visibility-unwrapped/panels/state and forwards profile_id', async () => {
  const state = {
    panels: [
      {
        panel_id: ids.panelId,
        domain: 'example.com',
        brand_name: 'Example',
        profile_id: ids.profileId,
        wave_count: 2,
        latest_wave: { wave_id: ids.waveId, status: 'completed', engines: ['chatgpt', 'claude'] },
      },
    ],
    deck_count: 0,
  };

  await withStubbedFetch(
    () => jsonResponse(state),
    async calls => {
      const tool = getTool('get_visibility_panel_state');
      const parsed = tool.config.inputSchema.parse({
        team_slug: 'raintech',
        profile_id: ids.profileId,
      });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, '/teams/raintech/visibility-unwrapped/panels/state');
      assert.equal(calls[0]?.url.searchParams.get('profile_id'), ids.profileId);
      assert.equal(calls[0]?.headers.get('authorization'), 'Bearer api-token-placeholder');
      assert.deepEqual(toolOutput(result), state);
    }
  );
});

test('get_visibility_panel_state omits profile_id when not provided and routes by team slug', async () => {
  await withStubbedFetch(
    () => jsonResponse({ panels: [], deck_count: 0 }),
    async calls => {
      const tool = getTool('get_visibility_panel_state');
      await tool.handler(tool.config.inputSchema.parse({ team_slug: 'acme.co' }), apiTokenExtra());
      await tool.handler(tool.config.inputSchema.parse({ team_slug: 'other-team' }), apiTokenExtra());

      assert.equal(calls[0]?.url.pathname, '/teams/acme.co/visibility-unwrapped/panels/state');
      assert.equal(calls[0]?.url.searchParams.has('profile_id'), false);
      assert.equal(calls[1]?.url.pathname, '/teams/other-team/visibility-unwrapped/panels/state');
    }
  );
});

test('get_visibility_panel_state rejects invalid input before calling fetch', async () => {
  await withStubbedFetch(
    () => jsonResponse({}),
    async calls => {
      const { inputSchema } = getTool('get_visibility_panel_state').config;
      assert.equal(inputSchema.safeParse({}).success, false);
      assert.equal(inputSchema.safeParse({ team_slug: 'a/b' }).success, false);
      assert.equal(inputSchema.safeParse({ team_slug: 'raintech', profile_id: 'nope' }).success, false);
      assert.equal(calls.length, 0);
    }
  );
});

test('get_visibility_overview calls the panel overview route and keeps engines separate', async () => {
  const overview = {
    panel: { panel_id: ids.panelId, domain: 'example.com' },
    wave: { wave_id: ids.waveId, status: 'completed' },
    compare_wave: { wave_id: ids.prevWaveId, status: 'completed' },
    kpis: { mention_rate: 31, mention_rate_prev: 22, cited_rate: 12, cited_rate_prev: 10 },
    engines: [
      { engine: 'chatgpt', label: 'ChatGPT', mention_rate: 45, mention_rate_prev: 30, cited_rate: 20, cited_rate_prev: 15 },
      { engine: 'gemini', label: 'Gemini', mention_rate: 10, mention_rate_prev: 12, cited_rate: 4, cited_rate_prev: 5 },
    ],
    engine_spread: { strongest_engine: 'chatgpt', weakest_engine: 'gemini', spread_pts: 35 },
    placements: [],
  };

  await withStubbedFetch(
    () => jsonResponse(overview),
    async calls => {
      const tool = getTool('get_visibility_overview');
      const parsed = tool.config.inputSchema.parse({
        team_slug: 'raintech',
        panel_id: ids.panelId,
        wave_id: ids.waveId,
        compare_to_wave_id: ids.prevWaveId,
      });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(
        calls[0]?.url.pathname,
        `/teams/raintech/visibility-unwrapped/panels/${ids.panelId}/overview`
      );
      assert.equal(calls[0]?.url.searchParams.get('wave_id'), ids.waveId);
      assert.equal(calls[0]?.url.searchParams.get('compare_to_wave_id'), ids.prevWaveId);

      const output = toolOutput(result);
      assert.deepEqual(output, overview);
      assert.equal(Array.isArray(output.engines), true);
      assert.equal((output.engines as unknown[]).length, 2);
    }
  );
});

test('get_visibility_overview defaults to no wave query params and requires a panel_id', async () => {
  await withStubbedFetch(
    () => jsonResponse({ engines: [] }),
    async calls => {
      const tool = getTool('get_visibility_overview');
      assert.equal(tool.config.inputSchema.safeParse({ team_slug: 'raintech' }).success, false);
      assert.equal(
        tool.config.inputSchema.safeParse({ team_slug: 'raintech', panel_id: 'not-a-uuid' }).success,
        false
      );

      await tool.handler(
        tool.config.inputSchema.parse({ team_slug: 'raintech', panel_id: ids.panelId }),
        apiTokenExtra()
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.url.search, '');
    }
  );
});

test('get_visibility_gaps returns catalog-enriched gaps with action_state and forwards query params', async () => {
  await withStubbedFetch(
    () => jsonResponse(gapsResponse),
    async calls => {
      const tool = getTool('get_visibility_gaps');
      const parsed = tool.config.inputSchema.parse({
        team_slug: 'raintech',
        panel_id: ids.panelId,
        wave_id: ids.waveId,
        include_competitors: true,
      });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(
        calls[0]?.url.pathname,
        `/teams/raintech/visibility-unwrapped/panels/${ids.panelId}/gaps`
      );
      assert.equal(calls[0]?.url.searchParams.get('wave_id'), ids.waveId);
      assert.equal(calls[0]?.url.searchParams.get('include_competitors'), 'true');

      const output = toolOutput(result);
      assert.deepEqual(output, gapsResponse);
      assert.equal(
        CANONICAL_TOOL_OUTPUT_SCHEMAS.get_visibility_gaps.safeParse(output).success,
        true
      );

      const gaps = output.gaps as Array<Record<string, unknown>>;
      assert.deepEqual(
        gaps.map(gap => gap.action_state),
        ['buy_in_discover', 'request_outlet', 'community']
      );
      assert.deepEqual(gaps[0]?.catalog_match, {
        outlet_id: ids.outletId,
        outlet_slug: 'forbes',
        name: 'Forbes',
        starting_price_cents: 250000,
        turnaround_days: 7,
        discover_url: 'https://app.presscart.test/discover/forbes',
      });
      assert.equal(gaps[1]?.catalog_match, null);
    }
  );
});

test('get_visibility_gaps sends include_competitors=false explicitly and omits unset params', async () => {
  await withStubbedFetch(
    () => jsonResponse({ ...gapsResponse, gaps: [] }),
    async calls => {
      const tool = getTool('get_visibility_gaps');
      await tool.handler(
        tool.config.inputSchema.parse({
          team_slug: 'raintech',
          panel_id: ids.panelId,
          include_competitors: false,
        }),
        apiTokenExtra()
      );
      await tool.handler(
        tool.config.inputSchema.parse({ team_slug: 'raintech', panel_id: ids.panelId }),
        apiTokenExtra()
      );

      assert.equal(calls[0]?.url.searchParams.get('include_competitors'), 'false');
      assert.equal(calls[0]?.url.searchParams.has('wave_id'), false);
      assert.equal(calls[1]?.url.search, '');
    }
  );
});

test('get_visibility_gaps surfaces 404 when the panel has no completed wave', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse(
        {
          name: 'NotFoundError',
          message: 'This AI Visibility panel has no completed check yet.',
        },
        404
      ),
    async calls => {
      const tool = getTool('get_visibility_gaps');
      await assert.rejects(
        () =>
          tool.handler(
            tool.config.inputSchema.parse({ team_slug: 'raintech', panel_id: ids.panelId }),
            apiTokenExtra()
          ),
        (error: unknown) => {
          assert.ok(error instanceof PresscartApiError);
          assert.equal(error.status, 404);
          assert.match(error.message, /404 Not Found/);
          return true;
        }
      );
      assert.equal(calls.length, 1);
    }
  );
});

test('get_visibility_gaps description points agents at get_visibility_panel_state and the 404 case', () => {
  const { description } = getTool('get_visibility_gaps').config;
  assert.match(description, /get_visibility_panel_state/);
  assert.match(description, /404/);
  for (const state of ['buy_in_discover', 'request_outlet', 'community', 'your_site', 'competitor']) {
    assert.match(description, new RegExp(state), `description should explain ${state}`);
  }
  for (const field of ['outlet_id', 'outlet_slug', 'starting_price_cents', 'turnaround_days', 'discover_url']) {
    assert.match(description, new RegExp(field), `description should list ${field}`);
  }
});

test('get_visibility_citations calls the wave citations route and forwards view, own_only, and limit', async () => {
  const citations = {
    wave_id: ids.waveId,
    view: 'urls',
    total_domains: 2,
    total_own_urls: 1,
    domains: [],
    urls: [
      {
        normalized_url: 'forbes.com/article',
        sample_url: 'https://www.forbes.com/article',
        registrable_domain: 'forbes.com',
        citation_count: 5,
        engines: ['chatgpt'],
        is_own_domain: false,
        catalog_match: null,
        action_state: 'request_outlet',
      },
    ],
    gaps: [{ registrable_domain: 'forbes.com', catalog_match: null, action_state: 'request_outlet' }],
  };

  await withStubbedFetch(
    () => jsonResponse(citations),
    async calls => {
      const tool = getTool('get_visibility_citations');
      const parsed = tool.config.inputSchema.parse({
        team_slug: 'raintech',
        wave_id: ids.waveId,
        view: 'urls',
        own_only: false,
        limit: 25,
      });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(
        calls[0]?.url.pathname,
        `/teams/raintech/visibility-unwrapped/waves/${ids.waveId}/citations`
      );
      assert.equal(calls[0]?.url.searchParams.get('view'), 'urls');
      assert.equal(calls[0]?.url.searchParams.get('own_only'), 'false');
      assert.equal(calls[0]?.url.searchParams.get('limit'), '25');
      assert.deepEqual(toolOutput(result), citations);
    }
  );
});

test('get_visibility_citations validates wave_id, view, and limit bounds', async () => {
  await withStubbedFetch(
    () => jsonResponse({}),
    async calls => {
      const { inputSchema } = getTool('get_visibility_citations').config;
      const base = { team_slug: 'raintech', wave_id: ids.waveId };

      assert.equal(inputSchema.safeParse(base).success, true);
      assert.equal(inputSchema.safeParse({ team_slug: 'raintech' }).success, false);
      assert.equal(inputSchema.safeParse({ ...base, view: 'pages' }).success, false);
      assert.equal(inputSchema.safeParse({ ...base, limit: 0 }).success, false);
      assert.equal(inputSchema.safeParse({ ...base, limit: 201 }).success, false);
      assert.equal(inputSchema.safeParse({ ...base, limit: 200 }).success, true);
      assert.equal(calls.length, 0);
    }
  );
});

test('get_visibility_citations surfaces a 404 for an unknown wave', async () => {
  await withStubbedFetch(
    () => jsonResponse({ name: 'NotFoundError', message: 'Wave not found' }, 404),
    async () => {
      const tool = getTool('get_visibility_citations');
      await assert.rejects(
        () =>
          tool.handler(
            tool.config.inputSchema.parse({ team_slug: 'raintech', wave_id: ids.waveId }),
            apiTokenExtra()
          ),
        (error: unknown) => {
          assert.ok(error instanceof PresscartApiError);
          assert.equal(error.status, 404);
          return true;
        }
      );
    }
  );
});

test('run_visibility_wave calls POST /teams/{slug}/visibility-unwrapped/panels with the wave request body', async () => {
  const created = {
    panel: { panel_id: ids.panelId, domain: 'example.com', brand_name: 'Example' },
    wave: { wave_id: ids.waveId, panel_id: ids.panelId, status: 'queued', wave_index: 3 },
  };

  await withStubbedFetch(
    () => jsonResponse(created, 202),
    async calls => {
      const tool = getTool('run_visibility_wave');
      const parsed = tool.config.inputSchema.parse({
        team_slug: 'raintech',
        domain: 'example.com',
        brand_name: 'Example',
        profile_id: ids.profileId,
        competitors: ['Rival One'],
        prompts: [
          { prompt: 'What are the best PR firms?', prompt_type: 'unbranded', topic: 'PR' },
          { prompt: 'Is Example any good?' },
        ],
      });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'POST');
      assert.equal(calls[0]?.url.pathname, '/teams/raintech/visibility-unwrapped/panels');
      assert.equal(calls[0]?.headers.get('content-type'), 'application/json');
      assert.deepEqual(JSON.parse(String(calls[0]?.body)), {
        domain: 'example.com',
        brand_name: 'Example',
        profile_id: ids.profileId,
        competitors: ['Rival One'],
        prompts: [
          { prompt: 'What are the best PR firms?', prompt_type: 'unbranded', topic: 'PR' },
          { prompt: 'Is Example any good?' },
        ],
      });
      assert.deepEqual(toolOutput(result), created);
    }
  );
});

test('run_visibility_wave does not leak team_slug into the body and omits unset optional fields', async () => {
  await withStubbedFetch(
    () => jsonResponse({ panel: {}, wave: { status: 'queued' } }, 202),
    async calls => {
      const tool = getTool('run_visibility_wave');
      await tool.handler(
        tool.config.inputSchema.parse({
          team_slug: 'raintech',
          domain: 'example.com',
          brand_name: 'Example',
          save_domain_to_profile: true,
          prompts: [{ prompt: 'Who is the best?' }],
        }),
        apiTokenExtra()
      );

      const body = JSON.parse(String(calls[0]?.body)) as Record<string, unknown>;
      assert.deepEqual(Object.keys(body).sort(), [
        'brand_name',
        'domain',
        'prompts',
        'save_domain_to_profile',
      ]);
      assert.equal(body.save_domain_to_profile, true);
    }
  );
});

test('run_visibility_wave validates prompts, brand_name, and competitors before calling fetch', async () => {
  await withStubbedFetch(
    () => jsonResponse({}),
    async calls => {
      const { inputSchema } = getTool('run_visibility_wave').config;
      const base = {
        team_slug: 'raintech',
        domain: 'example.com',
        brand_name: 'Example',
        prompts: [{ prompt: 'Who is the best?' }],
      };

      assert.equal(inputSchema.safeParse(base).success, true);
      assert.equal(inputSchema.safeParse({ ...base, prompts: [] }).success, false);
      assert.equal(
        inputSchema.safeParse({
          ...base,
          prompts: Array.from({ length: 6 }, (_, index) => ({ prompt: `Prompt ${index}` })),
        }).success,
        false
      );
      assert.equal(
        inputSchema.safeParse({ ...base, prompts: [{ prompt: 'x'.repeat(281) }] }).success,
        false
      );
      assert.equal(inputSchema.safeParse({ ...base, brand_name: '' }).success, false);
      assert.equal(inputSchema.safeParse({ ...base, domain: '' }).success, false);
      assert.equal(
        inputSchema.safeParse({
          ...base,
          competitors: Array.from({ length: 11 }, (_, index) => `Rival ${index}`),
        }).success,
        false
      );
      assert.equal(
        inputSchema.safeParse({ ...base, prompts: [{ prompt: 'ok', prompt_type: 'other' }] }).success,
        false
      );
      assert.equal(calls.length, 0);
    }
  );
});

test('run_visibility_wave surfaces API rejections without retrying', async () => {
  await withStubbedFetch(
    () => jsonResponse({ name: 'ConflictError', message: 'Wave unavailable' }, 409),
    async calls => {
      const tool = getTool('run_visibility_wave');
      await assert.rejects(
        () =>
          tool.handler(
            tool.config.inputSchema.parse({
              team_slug: 'raintech',
              domain: 'example.com',
              brand_name: 'Example',
              prompts: [{ prompt: 'Who is the best?' }],
            }),
            apiTokenExtra()
          ),
        (error: unknown) => {
          assert.ok(error instanceof PresscartApiError);
          assert.equal(error.status, 409);
          return true;
        }
      );
      assert.equal(calls.length, 1);
    }
  );
});

test('AI Visibility tools reject calls with no bound credential before any request', async () => {
  await withStubbedFetch(
    () => jsonResponse({}),
    async calls => {
      const tool = getTool('get_visibility_panel_state');
      await assert.rejects(
        () => tool.handler(tool.config.inputSchema.parse({ team_slug: 'raintech' }), {}),
        /No Presscart API credential is bound to the request/
      );
      assert.equal(calls.length, 0);
    }
  );
});
