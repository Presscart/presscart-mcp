import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

import {
  apiTokenExtra,
  collectKeys,
  getRegisteredTool,
  jsonResponse,
  toolOutput,
  withStubbedFetch,
} from './tool-test.fixtures.js';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';

const { registerTeamTools } = await import('./teams.js');

const ids = {
  teamId: '0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f',
  profileId: '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7',
};

const getTool = (name: string) => getRegisteredTool(registerTeamTools, name);

test('list_teams calls GET /teams with pagination, sort, and include_archived params', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        records: [{ id: ids.teamId, slug: 'raintech', name: 'Raintech' }],
        total_records: 1,
      }),
    async calls => {
      const tool = getTool('list_teams');
      assert.equal(tool.config.annotations.readOnlyHint, true);

      const parsed = tool.config.inputSchema.parse({
        limit: 10,
        page: 1,
        sort_by: 'name',
        order_by: 'asc',
        include_archived: false,
      });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, '/teams');
      assert.equal(calls[0]?.url.searchParams.get('limit'), '10');
      assert.equal(calls[0]?.url.searchParams.get('page'), '1');
      assert.equal(calls[0]?.url.searchParams.get('sort_by'), 'name');
      assert.equal(calls[0]?.url.searchParams.get('order_by'), 'asc');
      assert.equal(calls[0]?.url.searchParams.get('include_archived'), 'false');

      assert.deepEqual(toolOutput(result), {
        records: [{ id: ids.teamId, slug: 'raintech', name: 'Raintech' }],
        total_records: 1,
      });
    }
  );
});

test('get_team calls GET /teams/slug/{team_slug} and returns curated team details', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        id: ids.teamId,
        slug: 'raintech',
        name: 'Raintech',
        type: 'agency',
        billing_email: 'billing@example.com',
        contact_email: 'contact@example.com',
        internal_secret: 'should-not-pass',
      }),
    async calls => {
      const tool = getTool('get_team');
      assert.equal(tool.config.annotations.readOnlyHint, true);

      const parsed = tool.config.inputSchema.parse({ team_slug: 'raintech' });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, '/teams/slug/raintech');
      assert.deepEqual(toolOutput(result), {
        name: 'Raintech',
        type: 'agency',
        billing_email: 'billing@example.com',
        contact_email: 'contact@example.com',
      });
    }
  );
});

test('get_team reports has_media_list_access: true without guidance when the team can use the marketplace', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        id: ids.teamId,
        slug: 'raintech',
        name: 'Raintech',
        type: 'Agency',
        type_prefix: 'agency',
        billing_email: 'billing@example.com',
        contact_email: 'contact@example.com',
        can_access_paid_media_list: false,
        pro_pricing_enabled: false,
        has_media_list_access: true,
      }),
    async calls => {
      const tool = getTool('get_team');
      const result = await tool.handler(
        tool.config.inputSchema.parse({ team_slug: 'raintech' }),
        apiTokenExtra()
      );

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, '/teams/slug/raintech');
      assert.equal(calls[0]?.url.search, '');
      assert.equal(calls[0]?.body, undefined);

      const output = toolOutput(result);
      assert.deepEqual(output, {
        name: 'Raintech',
        type: 'Agency',
        billing_email: 'billing@example.com',
        contact_email: 'contact@example.com',
        has_media_list_access: true,
      });
      assert.equal(tool.config.outputSchema?.safeParse(output).success, true);
    }
  );
});

test('get_team reports has_media_list_access: false with NDA guidance for an unsigned agency', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        id: ids.teamId,
        slug: 'raintech',
        name: 'Raintech',
        type: 'Agency',
        type_prefix: 'agency',
        billing_email: 'billing@example.com',
        contact_email: 'contact@example.com',
        can_access_paid_media_list: false,
        pro_pricing_enabled: false,
        has_media_list_access: false,
      }),
    async calls => {
      const tool = getTool('get_team');
      const result = await tool.handler(
        tool.config.inputSchema.parse({ team_slug: 'raintech' }),
        apiTokenExtra()
      );

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, '/teams/slug/raintech');
      assert.equal(calls[0]?.url.search, '');
      assert.equal(calls[0]?.body, undefined);

      const output = toolOutput(result);
      assert.deepEqual(Object.keys(output).sort(), [
        'billing_email',
        'contact_email',
        'has_media_list_access',
        'media_list_access_guidance',
        'name',
        'type',
      ]);
      assert.equal(output.has_media_list_access, false);
      assert.equal(typeof output.media_list_access_guidance, 'string');
      assert.match(
        String(output.media_list_access_guidance),
        /usually means the media-list NDA has not been accepted yet/
      );
      assert.match(String(output.media_list_access_guidance), /An agent cannot grant access or accept the NDA/);
      assert.match(
        String(output.media_list_access_guidance),
        /sign in to Presscart \(https:\/\/app\.presscart\.test\)/
      );
      assert.equal(tool.config.outputSchema?.safeParse(output).success, true);
    }
  );
});

test('get_team description explains has_media_list_access and the NDA handoff', () => {
  const { description } = getTool('get_team').config;
  assert.match(description, /list_publications/);
  assert.match(description, /get_publication/);
  assert.doesNotMatch(description, /list_product_listings|get_product_listing/);
  assert.match(description, /has_media_list_access/);
  assert.match(description, /media_list_access_guidance/);
  assert.match(description, /media-list NDA/);
  assert.match(description, /cannot accept the NDA/);
});

test('list_profiles uses explicit team_id or falls back to bound session team_id', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        records: [{ id: ids.profileId, name: 'Acme Robotics' }],
      }),
    async calls => {
      const tool = getTool('list_profiles');
      assert.equal(tool.config.annotations.readOnlyHint, true);

      const explicitParsed = tool.config.inputSchema.parse({
        team_id: ids.teamId,
        limit: 25,
        include_archived: true,
      });
      await tool.handler(explicitParsed, apiTokenExtra());

      const fallbackParsed = tool.config.inputSchema.parse({});
      await tool.handler(fallbackParsed, apiTokenExtra(ids.teamId));

      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.url.pathname, `/teams/${ids.teamId}/profiles`);
      assert.equal(calls[0]?.url.searchParams.get('limit'), '25');
      assert.equal(calls[0]?.url.searchParams.get('include_archived'), 'true');

      assert.equal(calls[1]?.url.pathname, `/teams/${ids.teamId}/profiles`);
    }
  );
});

test('list_profiles and get_team auto-resolve single-team OAuth sessions when team_id or team_slug is omitted', async () => {
  await withStubbedFetch(
    req => {
      if (req.url.pathname === '/teams') {
        return jsonResponse({
          records: [{ id: ids.teamId, slug: 'viewengine', name: 'ViewEngine' }],
          total_records: 1,
        });
      }
      if (req.url.pathname === `/teams/${ids.teamId}/profiles`) {
        return jsonResponse({ records: [{ id: ids.profileId, name: 'ViewEngine' }] });
      }
      if (req.url.pathname === '/teams/slug/viewengine') {
        return jsonResponse({
          id: ids.teamId,
          slug: 'viewengine',
          name: 'ViewEngine',
          type: 'business',
          billing_email: 'billing@viewengine.test',
          contact_email: 'contact@viewengine.test',
        });
      }
      throw new Error(`Unexpected path: ${req.url.pathname}`);
    },
    async calls => {
      const oauthWithoutBoundTeam = {
        authInfo: {
          token: 'oauth-token',
          extra: { source: 'mcp', oauth_grant_id: 'grant-1' },
        },
      };
      const runtimeOptions = {
        runtimeEnv: {
          presscartApiUrl: 'https://api.presscart.test',
          presscartApiTimeoutMs: 5_000,
          mcpInternalAuthToken: 'internal-secret',
        },
      };
      const profilesTool = getRegisteredTool(registerTeamTools, 'list_profiles', runtimeOptions);
      const profilesResult = await profilesTool.handler(
        profilesTool.config.inputSchema.parse({}),
        oauthWithoutBoundTeam
      );
      assert.deepEqual(toolOutput(profilesResult), {
        records: [{ id: ids.profileId, name: 'ViewEngine' }],
      });

      const teamTool = getRegisteredTool(registerTeamTools, 'get_team', runtimeOptions);
      const teamResult = await teamTool.handler(
        teamTool.config.inputSchema.parse({}),
        oauthWithoutBoundTeam
      );
      assert.deepEqual(toolOutput(teamResult), {
        name: 'ViewEngine',
        type: 'business',
        billing_email: 'billing@viewengine.test',
        contact_email: 'contact@viewengine.test',
      });

      assert.deepEqual(
        calls.map(c => c.url.pathname),
        ['/teams', `/teams/${ids.teamId}/profiles`, '/teams', '/teams/slug/viewengine']
      );
    }
  );
});

test('get_profile fetches full profile details, preserves customer_retention_strategy, and strips sensitive fields', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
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
        additional_information: {
          customer_retention_strategy: 'Quarterly business reviews and dedicated onboarding.',
          customer_email: 'customer@example.com',
          stripe_customer_id: 'cus_nested_secret',
        },
        contact_email: 'founder@example.com',
        customer_email: 'buyer@example.com',
        stripe_customer_id: 'cus_secret',
      }),
    async calls => {
      const tool = getTool('get_profile');
      assert.equal(tool.config.annotations.readOnlyHint, true);

      assert.equal(
        tool.config.inputSchema.safeParse({ team_slug: 'raintech', profile_id: 'invalid-uuid' })
          .success,
        false
      );

      const parsed = tool.config.inputSchema.parse({
        team_slug: 'raintech',
        profile_id: ids.profileId,
      });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, `/teams/raintech/profiles/${ids.profileId}`);

      const output = toolOutput(result);
      const keys = collectKeys(output);
      assert.equal(keys.has('contact_email'), false);
      assert.equal(keys.has('customer_email'), false);
      assert.equal(keys.has('stripe_customer_id'), false);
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
        additional_information: {
          customer_retention_strategy: 'Quarterly business reviews and dedicated onboarding.',
        },
      });
    }
  );
});

test('update_profile sends founded_year integer, clears with null, omits when undefined, and rejects invalid years', async () => {
  await withStubbedFetch(
    () => jsonResponse({ id: ids.profileId, updated: true }),
    async calls => {
      const tool = getTool('update_profile');
      assert.equal(tool.config.annotations.readOnlyHint, false);
      assert.equal(tool.config.annotations.destructiveHint, false);
      const schema = tool.config.inputSchema;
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
        assert.equal(call.url.pathname, `/teams/raintech/profiles/${ids.profileId}`);
      }

      assert.deepEqual(JSON.parse(String(calls[0]?.body ?? '{}')), {
        name: 'Acme Robotics',
        industry: ['Robotics'],
        founded_year: currentYear,
      });
      assert.deepEqual(JSON.parse(String(calls[1]?.body ?? '{}')), { founded_year: 1800 });

      const clearBody = JSON.parse(String(calls[2]?.body ?? '{}')) as Record<string, unknown>;
      assert.equal('founded_year' in clearBody, true);
      assert.deepEqual(clearBody, { founded_year: null });

      const omitBody = JSON.parse(String(calls[3]?.body ?? '{}')) as Record<string, unknown>;
      assert.equal('founded_year' in omitBody, false);
      assert.deepEqual(omitBody, { overview: 'Updated overview.' });
    }
  );
});

test('update_profile evaluates founded_year upper bound at runtime across Dec 31 to Jan 1 rollover', t => {
  const dec31 = new Date(2026, 11, 31, 12, 0, 0).getTime();
  const jan1 = new Date(2027, 0, 1, 12, 0, 0).getTime();
  t.mock.timers.enable({ apis: ['Date'], now: dec31 });

  const tool = getTool('update_profile');
  const schema = tool.config.inputSchema;

  const rejectedBeforeRollover = schema.safeParse({
    team_slug: 'raintech',
    profile_id: ids.profileId,
    founded_year: 2027,
  });
  assert.equal(rejectedBeforeRollover.success, false);
  assert.match(rejectedBeforeRollover.error.issues[0]?.message ?? '', /cannot be in the future/i);

  t.mock.timers.setTime(jan1);

  const acceptedAfterRollover = schema.safeParse({
    team_slug: 'raintech',
    profile_id: ids.profileId,
    founded_year: 2027,
  });
  assert.equal(acceptedAfterRollover.success, true);

  const rejectedFutureAfterRollover = schema.safeParse({
    team_slug: 'raintech',
    profile_id: ids.profileId,
    founded_year: 2028,
  });
  assert.equal(rejectedFutureAfterRollover.success, false);
  assert.match(
    rejectedFutureAfterRollover.error.issues[0]?.message ?? '',
    /cannot be in the future/i
  );
});

test('become_publisher calls POST /teams/{slug}/publisher-application, strips sensitive fields, and adds OAuth re-auth next_step when required', async () => {
  const teamTypeId = '11111111-2222-4333-8444-555555555555';
  await withStubbedFetch(
    () =>
      jsonResponse({
        team: {
          id: ids.teamId,
          slug: 'raintech',
          name: 'Raintech Media',
          is_publisher: true,
          billing_email: 'billing@raintech.example',
          contact_email: 'contact@raintech.example',
          stripe_customer_id: 'cus_secret_123',
          internal_cost: 999,
          vendor_cost: 500,
          payment_url: 'https://checkout.presscart.test/secret',
        },
        redirect_url: '/publisher/settings',
        requires_reauth_for_publisher_tools: true,
      }),
    async calls => {
      const tool = getTool('become_publisher');
      assert.equal(tool.config.annotations.readOnlyHint, false);
      assert.equal(tool.config.annotations.destructiveHint, false);
      assert.equal(tool.config.annotations.idempotentHint, false);
      assert.match(tool.config.description, /fresh OAuth consent/i);
      assert.match(tool.config.description, /token refresh alone is not enough/i);
      assert.match(tool.config.description, /human-only/i);

      // Rejects non-HTTP(S) website_url before calling fetch
      assert.equal(
        tool.config.inputSchema.safeParse({
          team_slug: 'raintech',
          website_url: 'javascript:alert(1)',
        }).success,
        false
      );
      assert.equal(
        tool.config.inputSchema.safeParse({
          team_slug: 'raintech',
          team_type_id: 'not-a-uuid',
        }).success,
        false
      );

      const parsed = tool.config.inputSchema.parse({
        team_slug: 'raintech',
        name: 'Raintech Media',
        website_url: 'https://raintech.example',
        team_type_id: teamTypeId,
      });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'POST');
      assert.equal(calls[0]?.url.pathname, '/teams/raintech/publisher-application');
      assert.deepEqual(JSON.parse(String(calls[0]?.body ?? '{}')), {
        name: 'Raintech Media',
        website_url: 'https://raintech.example',
        team_type_id: teamTypeId,
      });

      const output = toolOutput(result);
      const keys = collectKeys(output);
      assert.equal(keys.has('billing_email'), false);
      assert.equal(keys.has('contact_email'), false);
      assert.equal(keys.has('stripe_customer_id'), false);
      assert.equal(keys.has('internal_cost'), false);
      assert.equal(keys.has('vendor_cost'), false);
      assert.equal(keys.has('payment_url'), false);
      assert.equal(output.redirect_url, '/publisher/settings');
      assert.equal(output.requires_reauth_for_publisher_tools, true);
      assert.match(String(output.next_step), /fresh OAuth consent/i);
      assert.match(String(output.next_step), /token refresh alone is not enough/i);
      assert.deepEqual(output.team, {
        id: ids.teamId,
        slug: 'raintech',
        name: 'Raintech Media',
        is_publisher: true,
      });
      assert.equal(tool.config.outputSchema?.safeParse(output).success, true);
    }
  );
});

test('become_publisher accepts empty optional application body and preserves response when re-auth is not required', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        team: { id: ids.teamId, slug: 'raintech', is_publisher: true },
        redirect_url: '/publisher/settings',
        requires_reauth_for_publisher_tools: false,
      }),
    async calls => {
      const tool = getTool('become_publisher');
      const parsed = tool.config.inputSchema.parse({ team_slug: 'raintech' });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.deepEqual(JSON.parse(String(calls[0]?.body ?? '{}')), {});
      const output = toolOutput(result);
      assert.equal(output.requires_reauth_for_publisher_tools, false);
      assert.equal('next_step' in output, false);
      assert.equal(tool.config.outputSchema?.safeParse(output).success, true);
    }
  );
});

test('complete_onboarding requires team_type or team_type_id, posts to /onboarding/complete, and instructs adopting returned slug and profile_id', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        team_slug: 'acme-corp',
        profile_id: ids.profileId,
        message: 'Onboarding completed successfully',
        billing_email: 'hidden@acme.example',
      }),
    async calls => {
      const tool = getTool('complete_onboarding');
      assert.equal(tool.config.annotations.readOnlyHint, false);
      assert.equal(tool.config.annotations.destructiveHint, false);
      assert.match(tool.config.description, /adopt the returned team_slug and profile_id/i);

      // Rejects when neither team_type nor team_type_id is provided
      const missingType = tool.config.inputSchema.safeParse({
        team_slug: 'new-team',
        team_name: 'Acme Corp',
      });
      assert.equal(missingType.success, false);

      // Rejects invalid team_type enum value
      const invalidType = tool.config.inputSchema.safeParse({
        team_slug: 'new-team',
        team_name: 'Acme Corp',
        team_type: 'enterprise',
      });
      assert.equal(invalidType.success, false);

      // Rejects team_name shorter than 2 characters
      const shortName = tool.config.inputSchema.safeParse({
        team_slug: 'new-team',
        team_name: 'A',
        team_type: 'business',
      });
      assert.equal(shortName.success, false);

      // Rejects http:// website_url and overly large tag arrays matching backend limits
      for (const badUrl of ['http://acme.com', 'http:acme.com', 'ftp://acme.com', 'https://127.0.0.1']) {
        assert.equal(
          tool.config.inputSchema.safeParse({
            team_slug: 'new-team',
            team_name: 'Acme Corp',
            team_type: 'business',
            website_url: badUrl,
          }).success,
          false,
          `website_url ${badUrl} should be rejected`
        );
      }
      assert.equal(
        tool.config.inputSchema.safeParse({
          team_slug: 'new-team',
          team_name: 'Acme Corp',
          team_type: 'business',
          industry_tags: ['t1', 't2', 't3', 't4', 't5', 't6'],
        }).success,
        false
      );
      assert.equal(
        tool.config.inputSchema.safeParse({
          team_slug: 'new-team',
          team_name: 'Acme Corp',
          team_type: 'business',
          target_audience_ids: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9'],
        }).success,
        false
      );
      assert.equal(
        tool.config.inputSchema.safeParse({
          team_slug: 'new-team',
          team_name: 'Acme Corp',
          team_type: 'business',
          website_url: 'https://acme.com',
          industry_tags: ['t1', 't2', 't3', 't4', 't5'],
          target_audience_ids: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8'],
        }).success,
        true
      );

      assert.equal(calls.length, 0);

      // Accepts team_type with optional metadata
      const withType = tool.config.inputSchema.parse({
        team_slug: 'new-team',
        team_name: 'Acme Corp',
        team_type: 'agency',
        website_url: 'acme.com',
        primary_goals: ['brand_awareness'],
        target_audience_ids: ['aud-1'],
        industry_tags: ['fintech'],
        timezone: 'America/New_York',
      });
      const result1 = await tool.handler(withType, apiTokenExtra());

      // Accepts team_type_id without team_type
      const withTypeId = tool.config.inputSchema.parse({
        team_slug: 'new-team',
        team_name: 'Acme Corp',
        team_type_id: 'type-uuid-1',
      });
      await tool.handler(withTypeId, apiTokenExtra());

      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.method, 'POST');
      assert.equal(calls[0]?.url.pathname, '/onboarding/complete');
      assert.deepEqual(JSON.parse(String(calls[0]?.body ?? '{}')), {
        team_slug: 'new-team',
        team_name: 'Acme Corp',
        team_type: 'agency',
        website_url: 'acme.com',
        primary_goals: ['brand_awareness'],
        target_audience_ids: ['aud-1'],
        industry_tags: ['fintech'],
        timezone: 'America/New_York',
      });
      assert.deepEqual(JSON.parse(String(calls[1]?.body ?? '{}')), {
        team_slug: 'new-team',
        team_name: 'Acme Corp',
        team_type_id: 'type-uuid-1',
      });

      const output = toolOutput(result1);
      assert.equal(collectKeys(output).has('billing_email'), false);
      assert.deepEqual(output, {
        team_slug: 'acme-corp',
        profile_id: ids.profileId,
        message: 'Onboarding completed successfully',
      });
      assert.equal(tool.config.outputSchema?.safeParse(output).success, true);
    }
  );
});

test('create_profile posts required profile fields to /teams/{slug}/profiles as additiveWriteTool and strips sensitive fields', async () => {
  const createdProfile = {
    id: ids.profileId,
    team_id: ids.teamId,
    name: 'Acme Corp',
    website_url: 'https://acme.com',
    overview: 'Acme Corp automates finance operations.',
    products_and_services: 'Invoice automation and reconciliation.',
    key_achievements: ['Processed over $500M in invoices'],
    unique_value_propositions: ['Built for mid-market finance teams'],
    industry: ['Fintech', 'B2B SaaS'],
    target_audience: ['CFOs', 'Finance operations teams'],
    created_at: '2026-12-16T20:00:00.000Z',
    updated_at: '2026-12-16T20:00:00.000Z',
  };

  await withStubbedFetch(
    () =>
      jsonResponse(
        {
          ...createdProfile,
          contact_email: 'founder@acme.com',
          stripe_customer_id: 'cus_secret',
          internal_cost: 250,
          vendor_cost: 120,
          payment_url: 'https://checkout.presscart.test/profile-secret',
        },
        201
      ),
    async calls => {
      const tool = getTool('create_profile');
      assert.equal(tool.config.annotations.readOnlyHint, false);
      assert.equal(tool.config.annotations.destructiveHint, false);
      assert.equal(tool.config.annotations.idempotentHint, false);

      // Rejects empty required arrays before calling fetch
      const invalidInput = tool.config.inputSchema.safeParse({
        team_slug: 'raintech',
        name: 'Acme Corp',
        website_url: 'https://acme.com',
        overview: 'Overview',
        products_and_services: 'Services',
        key_achievements: [],
        unique_value_propositions: ['UVP'],
        industry: ['Fintech'],
        target_audience: ['CFOs'],
      });
      assert.equal(invalidInput.success, false);
      assert.equal(calls.length, 0);

      const parsed = tool.config.inputSchema.parse({
        team_slug: 'raintech',
        name: createdProfile.name,
        website_url: createdProfile.website_url,
        overview: createdProfile.overview,
        products_and_services: createdProfile.products_and_services,
        key_achievements: createdProfile.key_achievements,
        unique_value_propositions: createdProfile.unique_value_propositions,
        industry: createdProfile.industry,
        target_audience: createdProfile.target_audience,
      });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'POST');
      assert.equal(calls[0]?.url.pathname, '/teams/raintech/profiles');
      assert.deepEqual(JSON.parse(String(calls[0]?.body ?? '{}')), {
        name: createdProfile.name,
        website_url: createdProfile.website_url,
        overview: createdProfile.overview,
        products_and_services: createdProfile.products_and_services,
        key_achievements: createdProfile.key_achievements,
        unique_value_propositions: createdProfile.unique_value_propositions,
        industry: createdProfile.industry,
        target_audience: createdProfile.target_audience,
      });

      const output = toolOutput(result);
      const keys = collectKeys(output);
      assert.equal(keys.has('contact_email'), false);
      assert.equal(keys.has('stripe_customer_id'), false);
      assert.equal(keys.has('internal_cost'), false);
      assert.equal(keys.has('vendor_cost'), false);
      assert.equal(keys.has('payment_url'), false);
      assert.deepEqual(output, createdProfile);
      assert.equal(tool.config.outputSchema?.safeParse(output).success, true);
    }
  );
});
