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
