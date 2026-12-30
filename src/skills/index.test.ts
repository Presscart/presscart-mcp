import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { InMemoryTransport, McpServer, createMcpHandler } from '@modelcontextprotocol/server';

import {
  CANONICAL_SERVER_INSTRUCTIONS,
  CLIENT_SKILL_NAMES,
  PUBLISHER_SKILL_NAMES,
  getPresscartSkillsCatalog,
  type PresscartSkillCatalogMode,
} from './index.js';

const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const NO_GUARANTEE_SENTENCE =
  'No placement can guarantee search rankings, AI-assistant citations, traffic, sales, or immigration outcomes.';

async function connectSkillsServer(mode: PresscartSkillCatalogMode) {
  const catalog = await getPresscartSkillsCatalog(mode);
  const server = new McpServer(
    { name: 'presscart-skills-test', version: '1.0.0' },
    { instructions: CANONICAL_SERVER_INSTRUCTIONS }
  );
  catalog.attach(server);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'presscart-skills-test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  const skillsClient = new SkillsClient(client);

  return {
    client,
    skillsClient,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('getPresscartSkillsCatalog loads strict SEP-2640 catalogs with SHA-256 digests and caches per mode', async () => {
  const clientPromise1 = getPresscartSkillsCatalog('client');
  const clientPromise2 = getPresscartSkillsCatalog('client');
  const allPromise1 = getPresscartSkillsCatalog('all');
  const allPromise2 = getPresscartSkillsCatalog('all');

  assert.equal(clientPromise1, clientPromise2);
  assert.equal(allPromise1, allPromise2);
  assert.notEqual(clientPromise1, allPromise1);

  const [clientCatalog, allCatalog] = await Promise.all([clientPromise1, allPromise1]);

  assert.deepEqual(
    clientCatalog.entries.map(entry => entry.frontmatter.name).sort(),
    [...CLIENT_SKILL_NAMES].sort()
  );
  assert.deepEqual(
    allCatalog.entries.map(entry => entry.frontmatter.name).sort(),
    [...CLIENT_SKILL_NAMES, ...PUBLISHER_SKILL_NAMES].sort()
  );

  for (const entry of allCatalog.entries) {
    assert.equal(entry.uri, `skill://presscart/${entry.frontmatter.name}/SKILL.md`);
    assert.ok(entry.frontmatter.description.length > 0 && entry.frontmatter.description.length <= 1024);
    assert.ok(Array.isArray(entry.resources), `${entry.uri} should have static resource manifest`);
    assert.equal(entry.resources.length, 1);
    const manifestFile = entry.resources[0];
    assert.ok(manifestFile);
    assert.equal(manifestFile.uri, entry.uri);
    assert.match(manifestFile.digest, SHA256_DIGEST_PATTERN);
    assert.ok(manifestFile.size > 0);
  }
});

test('all-mode MCP server exposes all 6 skills via skills/list and verified resources/read', async () => {
  const { client, skillsClient, close } = await connectSkillsServer('all');
  try {
    assert.equal(skillsClient.supported, true);

    const listing = await skillsClient.list();
    assert.deepEqual(listing.invalid, []);
    assert.equal(listing.skills.length, 6);
    assert.deepEqual(
      listing.skills.map(skill => skill.uri).sort(),
      [...CLIENT_SKILL_NAMES, ...PUBLISHER_SKILL_NAMES]
        .map(name => `skill://presscart/${name}/SKILL.md`)
        .sort()
    );

    const contentByName = new Map<string, string>();
    for (const entry of listing.skills) {
      const verifiedFile = await skillsClient.read(entry);
      assert.equal(verifiedFile.verified, true, entry.uri);
      assert.ok(typeof verifiedFile.text === 'string' && verifiedFile.text.length > 0);

      const resource = await client.readResource({ uri: entry.uri });
      const first = resource.contents[0];
      assert.ok(first && 'text' in first, `expected text resource for ${entry.uri}`);
      assert.equal(first.text, verifiedFile.text);
      contentByName.set(entry.frontmatter.name, first.text);
    }

    const orderSkill = contentByName.get('discover-and-order-placements') ?? '';
    assert.match(orderSkill, /list_publications/);
    assert.match(orderSkill, /get_publication/);
    assert.match(orderSkill, /complete_onboarding/);
    assert.match(orderSkill, /create_profile/);
    assert.match(orderSkill, /quote_order/);
    assert.doesNotMatch(orderSkill, /list_product_listings/);
    assert.doesNotMatch(orderSkill, /get_product_listing/);
    assert.match(orderSkill, /audience_tags/);
    assert.match(orderSkill, /disclaimer_ids/);
    assert.match(orderSkill, /min_monthly_visits/);
    assert.match(orderSkill, /idempotency_key/);
    assert.match(orderSkill, /409 DUPLICATE_CREDIT_ORDER/);
    assert.match(orderSkill, /409 idempotency_key_in_flight/);
    assert.match(orderSkill, /422 idempotency_key_reused/);
    assert.match(orderSkill, /NEVER auto-mint a fresh `idempotency_key` on `422`/);
    assert.match(orderSkill, /get_order_approval/);
    assert.match(orderSkill, /list_pending_swaps/);
    assert.ok(orderSkill.includes(NO_GUARANTEE_SENTENCE));

    const campaignSkill = contentByName.get('manage-campaigns-and-articles') ?? '';
    assert.match(campaignSkill, /list_profile_order_items/);
    assert.match(campaignSkill, /start_article_compliance_check/);
    assert.match(campaignSkill, /get_article_compliance_check/);
    assert.match(campaignSkill, /request_compliance_check_review/);
    assert.match(campaignSkill, /claims\[\]\.id/);
    assert.match(campaignSkill, /submit_article/);
    assert.match(campaignSkill, /advisory and do not block/i);
    assert.match(campaignSkill, /409 COMPLIANCE_CHECK_RUNNING/);
    assert.match(campaignSkill, /409 NO_DRAFT_DOCUMENT/);
    assert.match(campaignSkill, /403.*Presscart-written draft/i);
    assert.match(campaignSkill, /next_allowed_at.*get_article_compliance_check/i);
    assert.doesNotMatch(campaignSkill, /COMPLIANCE_CHECK_NOT_CLIENT_DOCUMENT/);
    assert.doesNotMatch(
      campaignSkill,
      /COMPLIANCE_CHECK_REQUIRED|COMPLIANCE_CHECK_FAILED|COMPLIANCE_CHECK_NEEDS_FIXES|PRESS_RELEASE_RECHECK_REQUIRED/
    );
    assert.doesNotMatch(campaignSkill, /blocking compliance issues/i);
    assert.doesNotMatch(campaignSkill, /Until the current client-written draft passes/i);

    const checkOrderSkill = contentByName.get('check-order-status') ?? '';
    assert.match(checkOrderSkill, /list_pending_swaps/);
    assert.match(checkOrderSkill, /get_order_approval/);
    assert.match(checkOrderSkill, /get_team_credits/);
    assert.match(checkOrderSkill, /list_credit_transactions/);
    assert.ok(checkOrderSkill.includes(NO_GUARANTEE_SENTENCE));

    const reportSkill = contentByName.get('report-campaign-progress') ?? '';
    assert.match(reportSkill, /get_article_order_line_items/);
    assert.match(reportSkill, /list_comments/);
    assert.match(reportSkill, /live_url/);
    assert.ok(reportSkill.includes(NO_GUARANTEE_SENTENCE));

    const publisherCatalogSkill = contentByName.get('manage-publisher-catalog') ?? '';
    assert.match(publisherCatalogSkill, /become_publisher/);
    assert.match(publisherCatalogSkill, /requires_reauth_for_publisher_tools/);
    assert.match(publisherCatalogSkill, /fresh OAuth consent/i);
    assert.match(publisherCatalogSkill, /get_publisher_onboarding_status/);
    assert.match(publisherCatalogSkill, /get_publisher_agreement_status/);
    assert.match(publisherCatalogSkill, /strictly in-app/);
    assert.match(publisherCatalogSkill, /OTHER/);
    assert.match(publisherCatalogSkill, /BROADCAST_TV/);
    assert.match(publisherCatalogSkill, /DIGITAL_TV/);
    assert.doesNotMatch(publisherCatalogSkill, /LISTICLE/);
    assert.doesNotMatch(publisherCatalogSkill, /Use `placement_type: null` for non-website channels/);
    assert.match(publisherCatalogSkill, /is_indexed.*optional/i);
    assert.match(publisherCatalogSkill, /Google indexing automatically/i);
    assert.match(publisherCatalogSkill, /update_outlet_niche/);
    assert.match(publisherCatalogSkill, /\{ acceptance, notes \}/);
    assert.match(publisherCatalogSkill, /get_outlet_publishing_schedule/);
    assert.match(publisherCatalogSkill, /update_outlet_publishing_schedule/);
    assert.match(publisherCatalogSkill, /hold_ability/);
    assert.match(publisherCatalogSkill, /set_time/);
    assert.match(publisherCatalogSkill, /day_only/);
    assert.match(publisherCatalogSkill, /cannot_hold/);
    assert.match(publisherCatalogSkill, /weekly_days_off/);
    assert.match(publisherCatalogSkill, /dates_off/);

    const publisherFulfillmentSkill =
      contentByName.get('track-publisher-fulfillment-and-earnings') ?? '';
    assert.match(publisherFulfillmentSkill, /article_page_url/);
    assert.match(publisherFulfillmentSkill, /docs\.google\.com/);
    assert.match(publisherFulfillmentSkill, /get_publisher_scoreboard/);
    assert.match(publisherFulfillmentSkill, /payables\.earned_in_period_minor/);
    assert.match(publisherFulfillmentSkill, /payables\.owed_balance_minor/);
    assert.match(publisherFulfillmentSkill, /payables\.paid_in_period_minor/);
    assert.match(publisherFulfillmentSkill, /divide by 100/);
    assert.match(publisherFulfillmentSkill, /_bps/);
    assert.match(publisherFulfillmentSkill, /get_outlet_statistics/);
    assert.doesNotMatch(publisherFulfillmentSkill, /_cents/);
    assert.doesNotMatch(publisherFulfillmentSkill, /active_outlets/);
  } finally {
    await close();
  }
});

test('client-mode MCP server serves only the 4 client skills and excludes publisher skills', async () => {
  const { client, skillsClient, close } = await connectSkillsServer('client');
  try {
    assert.equal(skillsClient.supported, true);

    const listing = await skillsClient.list();
    assert.deepEqual(listing.invalid, []);
    assert.equal(listing.skills.length, 4);
    const listedNames = listing.skills.map(skill => skill.frontmatter.name).sort();
    const listedNameSet = new Set<string>(listedNames);
    assert.deepEqual(listedNames, [...CLIENT_SKILL_NAMES].sort());

    for (const publisherSkill of PUBLISHER_SKILL_NAMES) {
      assert.equal(listedNameSet.has(publisherSkill), false);
      const uri = `skill://presscart/${publisherSkill}/SKILL.md`;
      await assert.rejects(() => skillsClient.get(uri));
      await assert.rejects(() => client.readResource({ uri }));
    }
  } finally {
    await close();
  }
});

test('2026-07-28 skills/list returns private 300s cacheHint and respects catalog mode', async () => {
  const catalog = await getPresscartSkillsCatalog('client');
  const handler = createMcpHandler(async () => {
    const server = new McpServer(
      { name: 'presscart-skills-test', version: '1.0.0' },
      { instructions: CANONICAL_SERVER_INSTRUCTIONS }
    );
    catalog.attach(server);
    return server;
  });

  const response = await handler.fetch(
    new Request('https://mcp.presscart.test/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'skills/list',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'skills/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    })
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    result?: { ttlMs?: number; cacheScope?: string; skills?: Array<{ uri: string }> };
  };
  assert.equal(body.result?.ttlMs, 300_000);
  assert.equal(body.result?.cacheScope, 'private');
  assert.equal(body.result?.skills?.length, 4);
});

test('CANONICAL_SERVER_INSTRUCTIONS references skills catalog, role scoping, confirmations, and publisher boundaries', () => {
  assert.match(CANONICAL_SERVER_INSTRUCTIONS, /presscart/i);
  assert.match(CANONICAL_SERVER_INSTRUCTIONS, /skills\/list/);
  assert.match(CANONICAL_SERVER_INSTRUCTIONS, /role-scoped/i);
  assert.match(CANONICAL_SERVER_INSTRUCTIONS, /create_order/);
  assert.match(CANONICAL_SERVER_INSTRUCTIONS, /submit_article/);
  assert.match(CANONICAL_SERVER_INSTRUCTIONS, /Google Doc/);
});
