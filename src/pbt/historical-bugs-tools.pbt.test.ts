import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import fc from 'fast-check';

// Configure required env vars before dynamically importing app modules that parse src/env.ts.
process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.PRESSCART_APP_URL = 'https://app.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';

const {
  connectInMemoryClient,
  jsonResponse,
  readTextContent,
  withStubbedFetch,
} = await import('../directory/mcp-client.fixtures.js');
const { createPresscartMcpServer } = await import('../server.js');
const {
  buildCampaignArticlesResult,
  collectPendingBaseOrderItemIds,
} = await import('../tools/campaigns.js');
const { isCheckoutPaymentDue } = await import('../tools/orders.js');
const { isRecord } = await import('../utils/is-record.js');

import type { ConnectedClient, FetchResponder, RecordedRequest } from '../directory/mcp-client.fixtures.js';

const TEAM_SLUG = 'acme-media';
const TEAM_ID = '0f9c2a52-1d7b-4c55-9b0e-3f4f6c1a2b3c';
const PROFILE_ID = '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7';
const PRODUCT_ID = '9d1e2f3a-4b5c-4d6e-8f70-819203a4b5c6';
const TYPE_ID = '4a5b6c7d-8e9f-4a1b-9c2d-3e4f5a6b7c8d';
const CHANNEL_ID = '7e8f9a0b-1c2d-4e3f-8a5b-6c7d8e9f0a1b';
const OUTLET_ID = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const ORDER_ID = '0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f';
const CAMPAIGN_ID = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const ARTICLE_ID = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';

const ALPHA_NUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.split('');
const LOWER_ALPHA_NUM = 'abcdefghijklmnopqrstuvwxyz0123456789'.split('');
const SAFE_ID_ARB = fc.string({
  unit: fc.constantFrom(...LOWER_ALPHA_NUM, '-', '_'),
  minLength: 1,
  maxLength: 20,
});

const oauthAuthInfo = {
  token: 'oauth-access-token',
  extra: {
    source: 'mcp',
    sub: 'user-pbt-1',
    oauth_grant_id: 'grant-pbt-1',
    team_id: TEAM_ID,
  },
};

let connected: ConnectedClient;

before(async () => {
  connected = await connectInMemoryClient(
    createPresscartMcpServer({ getSessionAuthInfo: () => oauthAuthInfo }),
  );
});

after(async () => {
  await connected.close();
});

type ToolCallOutcome = {
  isError: boolean;
  text: string;
  parsed: Record<string, unknown> | null;
  calls: RecordedRequest[];
};

async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
  respond: FetchResponder = () => jsonResponse({ ok: true }),
): Promise<ToolCallOutcome> {
  return withStubbedFetch(respond, async calls => {
    try {
      const raw = await connected.client.callTool({ name, arguments: args });
      const text = readTextContent(raw);
      const isError = Boolean(
        typeof raw === 'object' && raw !== null && 'isError' in raw && raw.isError === true,
      );
      let parsed: Record<string, unknown> | null = null;
      if (!isError && text.length > 0) {
        try {
          const maybeObj: unknown = JSON.parse(text);
          if (isRecord(maybeObj)) {
            parsed = maybeObj;
          }
        } catch {
          parsed = null;
        }
      }
      return { isError, text, parsed, calls };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { isError: true, text: message, parsed: null, calls };
    }
  });
}

function collectAllKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectAllKeys(item, keys);
    return keys;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      keys.add(k);
      collectAllKeys(v, keys);
    }
  }
  return keys;
}

function randomizeCase(input: string, mask: number): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    out += (mask >> (i % 16)) & 1 ? ch.toUpperCase() : ch.toLowerCase();
  }
  return out;
}

// ============================================================================
// 1. Orders Tools (src/tools/orders.ts)
// ============================================================================

test('PBT [8dab388, fba3672, 5255520, e2e2ad6, 1b4ba23] orders.ts: isCheckoutPaymentDue handles mixed-case/whitespace statuses, numeric & currency strings, non-records; order tools strip sensitive keys', async () => {
  const settledStatuses = ['PAID', 'SUCCEEDED', 'PROCESSING', 'REFUNDED', 'CANCELLED', 'CANCELED', 'VOID'] as const;
  const terminalOrderStatuses = [
    'PAID',
    'COMPLETED',
    'CANCELLED',
    'CANCELED',
    'REFUNDED',
    'VOID',
    'EXPIRED',
    'FAILED',
  ] as const;
  const openStatuses = ['NOT_STARTED', 'PENDING', 'REQUIRES_PAYMENT_METHOD', 'UNPAID', 'OPEN', 'FAILED', 'EXPIRED', ''] as const;

  // Non-records ALWAYS return false
  fc.assert(
    fc.property(
      fc.oneof(
        fc.constant(null),
        fc.constant(undefined),
        fc.string(),
        fc.integer(),
        fc.boolean(),
        fc.array(fc.jsonValue(), { maxLength: 3 }),
      ),
      nonRecord => {
        assert.equal(isCheckoutPaymentDue(nonRecord), false);
      },
    ),
    { numRuns: 100 },
  );

  // Settled payment statuses in ANY casing & surrounding whitespace ALWAYS return false regardless of total
  fc.assert(
    fc.property(
      fc.constantFrom(...settledStatuses),
      fc.integer({ min: 0, max: 0xffff }),
      fc.string({ unit: fc.constantFrom(' ', '\t', '\n'), maxLength: 3 }),
      fc.string({ unit: fc.constantFrom(' ', '\t', '\n'), maxLength: 3 }),
      fc.oneof(fc.double({ min: 0.01, max: 50_000, noNaN: true }), fc.constant('$150.00'), fc.constant(undefined)),
      (status, mask, padL, padR, total) => {
        const order = {
          status: 'PENDING',
          payment_status: `${padL}${randomizeCase(status, mask)}${padR}`,
          total,
        };
        assert.equal(isCheckoutPaymentDue(order), false);
      },
    ),
    { numRuns: 100 },
  );

  // Terminal order statuses in ANY casing & whitespace ALWAYS return false even for retryable payment statuses
  fc.assert(
    fc.property(
      fc.constantFrom(...terminalOrderStatuses),
      fc.constantFrom(...openStatuses),
      fc.integer({ min: 0, max: 0xffff }),
      fc.string({ unit: fc.constantFrom(' ', '\t', '\n'), maxLength: 3 }),
      fc.string({ unit: fc.constantFrom(' ', '\t', '\n'), maxLength: 3 }),
      (orderStatus, paymentStatus, mask, padL, padR) => {
        const order = {
          status: `${padL}${randomizeCase(orderStatus, mask)}${padR}`,
          payment_status: paymentStatus,
          total: 250,
        };
        assert.equal(isCheckoutPaymentDue(order), false);
      },
    ),
    { numRuns: 100 },
  );

  // Non-settled statuses with numeric & decimal/currency string totals
  const zeroOrNegTotalArb = fc.oneof(
    fc.double({ min: -10_000, max: 0, noNaN: true, noDefaultInfinity: true }),
    fc.constant(-0),
    fc.constantFrom('0', '0.00', ' 0.000 ', '-0', ' -0.00 ', '-15.50', '$0', '$0.00', ' $ 0.00 ', '-$5.00', '$-5.00', '$ -0.00'),
  );
  const positiveOrUnknownTotalArb = fc.oneof(
    fc.double({ min: 0.01, max: 100_000, noNaN: true, noDefaultInfinity: true }),
    fc.constantFrom('0.01', '103.00', ' $103.00 ', '$ 1.5', 'NaN', '1e-5', 'free', '', Infinity, -Infinity, undefined, null),
  );

  fc.assert(
    fc.property(
      fc.constantFrom(...openStatuses),
      zeroOrNegTotalArb,
      positiveOrUnknownTotalArb,
      (status, zeroOrNeg, posOrUnknown) => {
        assert.equal(isCheckoutPaymentDue({ payment_status: status, total: zeroOrNeg }), false);
        assert.equal(isCheckoutPaymentDue({ payment_status: status, total: posOrUnknown }), true);
      },
    ),
    { numRuns: 100 },
  );

  // Order tool handlers never leak sensitive keys; checkout_link kept/attached ONLY at depth 0 when payment due
  const sensitiveInjectedKeys = [
    'payment_intent_id',
    'paymentIntentId',
    'client_secret',
    'stripe_customer_id',
    'guestEmail',
    'customer_invoice_url',
    'hosted-invoice-url',
    'receipt_url',
    'card_last4',
    'access_token',
  ] as const;

  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('PAID', 'PENDING', 'REFUNDED'),
      fc.constantFrom(0, '0.00', '$0.00', 103, '103.00', '$250.00'),
      async (paymentStatus, total) => {
        const apiPayload: Record<string, unknown> = {
          id: ORDER_ID,
          reference_number: 'ORD99887',
          payment_status: paymentStatus,
          total,
          subtotal: 100,
          processing_fee: 3,
          credits_applied: 0,
          checkout_link: 'https://checkout.presscart.test/pay/123',
          line_items: [
            {
              id: 'li-1',
              checkout_link: 'https://checkout.presscart.test/nested-must-strip',
              stripe_price_id: 'price_hidden',
            },
          ],
        };
        for (const k of sensitiveInjectedKeys) apiPayload[k] = 'SECRET_VAL';

        const createOutcome = await callMcpTool(
          'create_order',
          {
            team_slug: TEAM_SLUG,
            profile_id: PROFILE_ID,
            line_items: [{ product_id: PRODUCT_ID, quantity: 1, is_add_on: false }],
          },
          () => jsonResponse(apiPayload),
        );
        assert.equal(createOutcome.isError, false);
        assert.ok(createOutcome.parsed);
        const createKeys = collectAllKeys(createOutcome.parsed);
        for (const k of [...sensitiveInjectedKeys, 'stripe_price_id']) {
          assert.equal(createKeys.has(k), false, `create_order leaked ${k}`);
        }
        const due = isCheckoutPaymentDue(apiPayload);
        assert.equal(Object.hasOwn(createOutcome.parsed, 'checkout_link'), due);
        const lineItems = createOutcome.parsed.line_items as Array<Record<string, unknown>>;
        assert.equal(Object.hasOwn(lineItems[0] ?? {}, 'checkout_link'), false);

        const { checkout_link: _omittedCheckoutLink, ...getOrderPayload } = apiPayload;
        void _omittedCheckoutLink;
        const getOutcome = await callMcpTool(
          'get_order',
          { team_slug: TEAM_SLUG, order_id: ORDER_ID },
          () => jsonResponse(getOrderPayload),
        );
        assert.equal(getOutcome.isError, false);
        assert.ok(getOutcome.parsed);
        const getKeys = collectAllKeys(getOutcome.parsed);
        for (const k of [...sensitiveInjectedKeys, 'stripe_price_id']) {
          assert.equal(getKeys.has(k), false, `get_order leaked ${k}`);
        }
        const getLineItems = getOutcome.parsed.line_items as Array<Record<string, unknown>>;
        assert.equal(Object.hasOwn(getLineItems[0] ?? {}, 'checkout_link'), false);
        if (due) {
          assert.equal(
            getOutcome.parsed.checkout_link,
            `https://app.presscart.test/orders/checkout/${String(apiPayload.reference_number)}`,
          );
        } else {
          assert.equal('checkout_link' in getOutcome.parsed, false);
          assert.equal(getKeys.has('checkout_link'), false);

          const settledWithLink = await callMcpTool(
            'get_order',
            { team_slug: TEAM_SLUG, order_id: ORDER_ID },
            () => jsonResponse(apiPayload),
          );
          assert.equal(settledWithLink.isError, false);
          assert.ok(settledWithLink.parsed);
          assert.equal('checkout_link' in settledWithLink.parsed, false);
          const settledKeys = collectAllKeys(settledWithLink.parsed);
          assert.equal(settledKeys.has('checkout_link'), false);
          for (const k of [...sensitiveInjectedKeys, 'stripe_price_id']) {
            assert.equal(settledKeys.has(k), false, `get_order leaked ${k}`);
          }
        }
      },
    ),
    { numRuns: 25 },
  );

  // 1b4ba23: create_order rejects empty line_items: [] without calling API
  const emptyOutcome = await callMcpTool('create_order', {
    team_slug: TEAM_SLUG,
    profile_id: PROFILE_ID,
    line_items: [],
  });
  assert.equal(emptyOutcome.isError, true);
  assert.equal(emptyOutcome.calls.length, 0);
});

// ============================================================================
// 2. Campaigns Tools (src/tools/campaigns.ts)
// ============================================================================

test('PBT [767e333, 93ba24f, f91d094, f2af904] campaigns.ts: collectPendingBaseOrderItemIds precedence & dedup, buildCampaignArticlesResult URL stripping & writing add-on next_step, add_order_items_to_campaign contract', async () => {
  const boolOrNullishArb = fc.constantFrom<boolean | null | undefined>(true, false, null, undefined);
  const itemIdArb = fc.oneof(
    fc.constantFrom('item-1', 'item-2', ' item-1 ', '', '   '),
    SAFE_ID_ARB,
    fc.constant(undefined),
    fc.constant(null),
  );
  const campaignIdFieldArb = fc.constantFrom<string | null | undefined>(undefined, null, '', 'camp-existing');

  const orderItemArb = fc.record({
    id: itemIdArb,
    campaign_id: campaignIdFieldArb,
    is_add_on: boolOrNullishArb,
  });
  const lineItemArb = fc.record({
    is_add_on: boolOrNullishArb,
    order_items: fc.oneof(fc.array(orderItemArb, { maxLength: 5 }), fc.constant(null), fc.constant(undefined)),
  });

  // 93ba24f: collectPendingBaseOrderItemIds across all 16 (lineItem.is_add_on, item.is_add_on) combos + whitespace/dup/assigned IDs
  fc.assert(
    fc.property(
      fc.oneof(
        fc.record({
          line_items: fc.oneof(fc.array(lineItemArb, { maxLength: 5 }), fc.constant(null), fc.constant(undefined)),
        }),
        fc.constant(null),
        fc.constant(undefined),
      ),
      order => {
        const actual = collectPendingBaseOrderItemIds(order);
        const expected: string[] = [];
        const seen = new Set<string>();
        for (const li of order?.line_items ?? []) {
          for (const item of li.order_items ?? []) {
            if (typeof item.id !== 'string' || item.campaign_id) continue;
            const trimmed = item.id.trim();
            if (trimmed.length === 0) continue;
            const effectiveIsAddOn = item.is_add_on ?? li.is_add_on;
            if (effectiveIsAddOn === true) continue;
            if (seen.has(trimmed)) continue;
            seen.add(trimmed);
            expected.push(trimmed);
          }
        }
        assert.deepEqual(actual, expected);
        assert.equal(new Set(actual).size, actual.length);
      },
    ),
    { numRuns: 100 },
  );

  // Explicit check of item.is_add_on override in both directions
  assert.deepEqual(
    collectPendingBaseOrderItemIds({
      line_items: [
        {
          is_add_on: true,
          order_items: [{ id: 'base-override', campaign_id: null, is_add_on: false }],
        },
        {
          is_add_on: false,
          order_items: [{ id: 'addon-override', campaign_id: null, is_add_on: true }],
        },
      ],
    }),
    ['base-override'],
  );

  // f91d094 & f2af904: buildCampaignArticlesResult strips internal doc URLs and picks writing add-on next_step
  fc.assert(
    fc.property(
      fc.constantFrom(
        'action-required',
        'brief-ready-for-review',
        'draft-ready-for-review',
        'pending-content-brief',
        'pending-publishing',
        'in-progress',
      ),
      fc.boolean(),
      fc.constantFrom('https://news.example/story', 'javascript:alert(1)', 'https://u:p@evil.test/x', '   ', null),
      (statusPrefix, hasWritingAddon, liveUrl) => {
        const result = buildCampaignArticlesResult(
          {
            records: [
              {
                id: ARTICLE_ID,
                name: 'Launch Story',
                live_url: liveUrl,
                brief_google_doc_url: 'https://docs.google.com/document/d/secret-brief',
                draft_google_doc_url: 'https://docs.google.com/document/d/secret-draft',
                google_doc_url: 'https://docs.google.com/document/d/secret-doc',
                status: [{ name: statusPrefix, prefix: statusPrefix }],
                order_item: {
                  name: 'Feature Article',
                  addons: hasWritingAddon ? [{ name: 'Pro Writing' }] : [],
                },
              },
            ],
            total_records: 1,
          },
          { teamSlug: TEAM_SLUG, profileId: PROFILE_ID, campaignId: CAMPAIGN_ID },
        );

        const rec = result.records?.[0] as Record<string, unknown>;
        assert.equal(Object.hasOwn(rec, 'brief_google_doc_url'), false);
        assert.equal(Object.hasOwn(rec, 'draft_google_doc_url'), false);
        assert.equal(Object.hasOwn(rec, 'google_doc_url'), false);
        assert.equal(
          rec.live_url,
          liveUrl === 'https://news.example/story' ? 'https://news.example/story' : null,
        );

        if (statusPrefix === 'brief-ready-for-review' || statusPrefix === 'draft-ready-for-review') {
          assert.match(result.next_step, /ready for review/i);
        } else if (statusPrefix === 'pending-content-brief') {
          assert.match(result.next_step, /queued for internal writing/i);
        } else if (hasWritingAddon) {
          assert.match(result.next_step, /request_article_writing/);
        }
      },
    ),
    { numRuns: 60 },
  );

  // 767e333: add_order_items_to_campaign rejects both/neither campaign_id & campaign_name, sends groups without profile_id, and guards malformed campaign_ids
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom('valid', 'empty_array', 'two_ids', 'non_uuid', 'missing_field'),
      async (passId, passName, uploadResponseKind) => {
        const args: Record<string, unknown> = {
          team_slug: TEAM_SLUG,
          profile_id: PROFILE_ID,
          order_id: ORDER_ID,
          ...(passId ? { campaign_id: CAMPAIGN_ID } : {}),
          ...(passName ? { campaign_name: 'Q3 Launch' } : {}),
        };

        const outcome = await callMcpTool('add_order_items_to_campaign', args, call => {
          if (call.method === 'GET' && call.url.pathname.endsWith(`/orders/${ORDER_ID}`)) {
            return jsonResponse({
              line_items: [{ is_add_on: false, order_items: [{ id: 'oi-1', campaign_id: null }] }],
            });
          }
          if (call.method === 'POST' && call.url.pathname.endsWith('/campaigns/upload-content')) {
            if (uploadResponseKind === 'valid') return jsonResponse({ campaign_ids: [CAMPAIGN_ID] });
            if (uploadResponseKind === 'empty_array') return jsonResponse({ campaign_ids: [] });
            if (uploadResponseKind === 'two_ids') return jsonResponse({ campaign_ids: [CAMPAIGN_ID, ORDER_ID] });
            if (uploadResponseKind === 'non_uuid') return jsonResponse({ campaign_ids: ['not-a-uuid'] });
            return jsonResponse({ ok: true });
          }
          return jsonResponse({ records: [], total_records: 0 });
        });

        if (passId === passName) {
          assert.equal(outcome.isError, true);
          assert.equal(outcome.calls.length, 0);
          return;
        }

        const postCall = outcome.calls.find(c => c.method === 'POST');
        assert.ok(postCall);
        const sentBody = JSON.parse(String(postCall.body)) as Record<string, unknown>;
        assert.equal(Object.hasOwn(sentBody, 'profile_id'), false);
        assert.equal(sentBody.order_id, ORDER_ID);
        assert.ok(Array.isArray(sentBody.groups));

        if (uploadResponseKind === 'valid') {
          assert.equal(outcome.isError, false);
        } else {
          assert.equal(outcome.isError, true);
          assert.match(outcome.text, /before retrying/i);
        }
      },
    ),
    { numRuns: 25 },
  );

  // Partial subsets of pending base placements must always be rejected locally before POSTing
  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(fc.uuid(), { minLength: 2, maxLength: 5 }),
      fc.boolean(),
      async (pendingUuids, useGroups) => {
        const subset = pendingUuids.slice(0, pendingUuids.length - 1);
        const omittedId = pendingUuids[pendingUuids.length - 1];
        const args: Record<string, unknown> = {
          team_slug: TEAM_SLUG,
          profile_id: PROFILE_ID,
          order_id: ORDER_ID,
          ...(useGroups
            ? { groups: [{ campaign_name: 'Partial Group', order_item_ids: subset }] }
            : { campaign_name: 'Partial Single', order_item_ids: subset }),
        };

        const outcome = await callMcpTool('add_order_items_to_campaign', args, call => {
          if (call.method === 'GET' && call.url.pathname.endsWith(`/orders/${ORDER_ID}`)) {
            return jsonResponse({
              line_items: [
                {
                  is_add_on: false,
                  order_items: pendingUuids.map(id => ({ id, campaign_id: null })),
                },
              ],
            });
          }
          return jsonResponse({ campaign_ids: [CAMPAIGN_ID] });
        });

        assert.equal(outcome.isError, true);
        assert.equal(outcome.calls.filter(c => c.method === 'POST').length, 0);
        assert.match(outcome.text, new RegExp(omittedId, 'i'));
        assert.match(outcome.text, /assign_order_items_to_campaign/);
      },
    ),
    { numRuns: 20 },
  );
});

// ============================================================================
// 3. Agreements Tool (src/tools/agreements.ts)
// ============================================================================

test('PBT [c5f11a5] agreements.ts: click-through 1-call fast path, valid ISO date vs non-date agreement_signed_at, PresscartApiError -> incomplete, zero signer PII leak', async () => {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const validPostgresTimestamptzArb = fc
    .tuple(
      fc.integer({ min: 1_577_836_800_000, max: 1_893_456_000_000 }),
      fc.constantFrom(' ', 'T'),
      fc.option(fc.integer({ min: 0, max: 999_999 }).map(n => `.${String(n).padStart(6, '0')}`), {
        nil: '',
      }),
      fc.oneof(
        fc
          .tuple(fc.constantFrom('+', '-'), fc.integer({ min: 0, max: 23 }))
          .map(([sign, hh]) => `${sign}${pad2(hh)}`),
        fc
          .tuple(
            fc.constantFrom('+', '-'),
            fc.integer({ min: 0, max: 23 }),
            fc.constantFrom(':', ''),
            fc.integer({ min: 0, max: 59 }),
          )
          .map(([sign, hh, colon, mm]) => `${sign}${pad2(hh)}${colon}${pad2(mm)}`),
      ),
    )
    .map(([ms, sep, frac, offset]) => {
      const iso = new Date(ms).toISOString();
      return `${iso.slice(0, 10)}${sep}${iso.slice(11, 19)}${frac}${offset}`;
    });
  const validIsoDateArb = fc.oneof(
    fc.integer({ min: 1_577_836_800_000, max: 1_893_456_000_000 }).map(ms => new Date(ms).toISOString()),
    validPostgresTimestamptzArb,
  );
  const nonDateSignedAtArb = fc.oneof(
    fc.constantFrom(
      '',
      '   ',
      'false',
      'true',
      '0',
      '1234567890',
      'not-a-date',
      'not signed 1',
      'signed maybe 2026',
      '2026-02-31T00:00:00Z',
      '2025-02-29',
      '2026-02-29',
      '2026-04-31T00:00:00Z',
      '2026-04-15 14:30:00+25',
      '2026-04-15 14:30:00-24',
      '2026-04-15 14:30:00+12:99',
      '2026-04-15 14:30:00+1260',
      null,
      undefined,
    ),
    fc.integer(),
    fc.boolean(),
    fc.constant({}),
  );

  // Fast path when click-through is_accepted === true: exactly 1 API call and zero signer PII
  await fc.assert(
    fc.asyncProperty(
      validIsoDateArb,
      fc.string({ unit: fc.constantFrom(...ALPHA_NUM), minLength: 8, maxLength: 14 }),
      async (acceptedAt, piiCanary) => {
        const outcome = await callMcpTool(
          'get_publisher_agreement_status',
          { team_id: TEAM_ID },
          () =>
            jsonResponse({
              template: { name: 'Publisher Agreement v2', internal_secret: piiCanary },
              is_accepted: true,
              acceptance: {
                accepted_at: acceptedAt,
                ip: `10.0.0.1-${piiCanary}`,
                user_agent: `Mozilla/${piiCanary}`,
                email: `signer-${piiCanary}@example.com`,
              },
            }),
        );
        assert.equal(outcome.isError, false);
        assert.equal(outcome.calls.length, 1, 'must NOT call GET /teams/:teamId when click-through accepted');
        assert.equal(outcome.text.includes(piiCanary), false, 'must not leak signer PII');
        assert.equal(outcome.parsed?.is_accepted, true);
        assert.equal(outcome.parsed?.signed_via, 'in_app');
        assert.equal(outcome.parsed?.signature_check, 'complete');
        assert.equal(outcome.parsed?.next_step, null);
      },
    ),
    { numRuns: 20 },
  );

  // Fallback team lookup: valid ISO date vs non-date vs API error
  await fc.assert(
    fc.asyncProperty(
      fc.oneof(
        validIsoDateArb.map(d => ({ kind: 'valid' as const, value: d })),
        nonDateSignedAtArb.map(v => ({ kind: 'invalid' as const, value: v })),
        fc.integer({ min: 400, max: 599 }).map(status => ({ kind: 'error' as const, status })),
      ),
      fc.string({ unit: fc.constantFrom(...ALPHA_NUM), minLength: 8, maxLength: 14 }),
      async (teamCase, piiCanary) => {
        const outcome = await callMcpTool(
          'get_publisher_agreement_status',
          { team_id: TEAM_ID },
          call => {
            if (call.url.pathname.startsWith('/agreements/')) {
              return jsonResponse({
                template: { name: 'Publisher Agreement' },
                is_accepted: false,
                acceptance: { ip: `IP_${piiCanary}`, user_agent: `UA_${piiCanary}` },
              });
            }
            if (teamCase.kind === 'error') {
              return jsonResponse({ message: `team error ${piiCanary}` }, teamCase.status);
            }
            return jsonResponse({
              id: TEAM_ID,
              agreement_signed_at: teamCase.value,
              billing_email: `bill-${piiCanary}@example.com`,
              ip: `TEAM_IP_${piiCanary}`,
            });
          },
        );

        assert.equal(outcome.isError, false);
        assert.equal(outcome.calls.length, 2);
        assert.equal(outcome.text.includes(piiCanary), false);

        if (teamCase.kind === 'valid') {
          assert.equal(outcome.parsed?.is_accepted, true);
          assert.equal(outcome.parsed?.signed_via, 'recorded_by_presscart');
          assert.equal(outcome.parsed?.signed_at, teamCase.value);
          assert.equal(outcome.parsed?.signature_check, 'complete');
          assert.equal(outcome.parsed?.next_step, null);
        } else if (teamCase.kind === 'invalid') {
          assert.equal(outcome.parsed?.is_accepted, false);
          assert.equal(outcome.parsed?.signed_via, null);
          assert.equal(outcome.parsed?.signature_check, 'complete');
        } else {
          assert.equal(outcome.parsed?.is_accepted, false);
          assert.equal(outcome.parsed?.signature_check, 'incomplete');
          assert.match(String(outcome.parsed?.next_step), /do not tell the publisher the agreement is unsigned/i);
        }
      },
    ),
    { numRuns: 30 },
  );

  // Explicit deterministic checks for impossible calendar dates, invalid offsets, valid leap days, and Postgres timestamptz
  for (const [value, accepted] of [
    ['2026-02-31T00:00:00Z', false],
    ['2025-02-29', false],
    ['2026-02-29', false],
    ['2026-04-15 14:30:00+25', false],
    ['2026-04-15 14:30:00-24', false],
    ['2026-04-15 14:30:00+12:99', false],
    ['2026-04-15 14:30:00+1260', false],
    ['2024-02-29', true],
    ['2024-02-29T00:00:00Z', true],
    ['2026-04-15 14:30:00+00', true],
    ['2026-04-15 14:30:00.123456+00', true],
    ['2026-04-15 14:30:00-05', true],
  ] as const) {
    const outcome = await callMcpTool(
      'get_publisher_agreement_status',
      { team_id: TEAM_ID },
      call =>
        call.url.pathname.startsWith('/agreements/')
          ? jsonResponse({
              template: { name: 'Publisher Agreement' },
              is_accepted: false,
              acceptance: null,
            })
          : jsonResponse({ id: TEAM_ID, agreement_signed_at: value }),
    );
    assert.equal(outcome.isError, false);
    assert.equal(outcome.parsed?.is_accepted, accepted, `agreement_signed_at=${value}`);
    assert.equal(outcome.parsed?.signed_at, accepted ? value : null);
    assert.equal(outcome.parsed?.signature_check, 'complete');
  }

  // Malformed agreement payloads missing boolean is_accepted must NEVER be reported as confirmed unsigned
  const malformedAgreementArb = fc.constantFrom<unknown>(
    null,
    'ok',
    [],
    {},
    { template: { name: 'Publisher Agreement' } },
    { is_accepted: 'false' },
    { is_accepted: 'true' },
    { is_accepted: 0 },
    { is_accepted: 1 },
    { is_accepted: null },
  );

  await fc.assert(
    fc.asyncProperty(malformedAgreementArb, async malformedPayload => {
      const direct = await callMcpTool(
        'get_publisher_agreement_status',
        { team_id: TEAM_ID },
        call =>
          call.url.pathname.startsWith('/agreements/')
            ? jsonResponse(malformedPayload)
            : jsonResponse({ id: TEAM_ID, agreement_signed_at: null }),
      );
      assert.equal(direct.isError, false);
      assert.equal(direct.parsed?.is_accepted, null);
      assert.equal(direct.parsed?.status, 'unknown');
      assert.equal(direct.parsed?.signature_check, 'incomplete');

      const onboarding = await callMcpTool(
        'get_publisher_onboarding_status',
        { team_slug: TEAM_SLUG },
        call => {
          if (call.url.pathname === `/teams/slug/${TEAM_SLUG}`) {
            return jsonResponse({
              id: TEAM_ID,
              slug: TEAM_SLUG,
              name: 'Acme Media',
              is_publisher: true,
              applied_at: null,
              agreement_signed_at: null,
              publisher_pending_outlet_cap: 5,
            });
          }
          if (call.url.pathname.startsWith('/agreements/')) {
            return jsonResponse(malformedPayload);
          }
          return jsonResponse({ total_records: 0, status_counts: { DRAFT: 0 } });
        },
      );
      assert.equal(onboarding.isError, false);
      assert.deepEqual(onboarding.parsed?.incomplete_checks, ['publisher_agreement']);
      const agreement = onboarding.parsed?.agreement as Record<string, unknown>;
      assert.equal(agreement?.is_accepted, null);
      assert.equal(agreement?.status, 'unknown');
      assert.equal(agreement?.signature_check, 'incomplete');
    }),
    { numRuns: 20 },
  );
});

// ============================================================================
// 4. Outlets Tool (src/tools/outlets.ts)
// ============================================================================

test('PBT [70704f1] outlets.ts: get_outlet_authorization maps ONLY exact 404 "Outlet authorization not found." to submitted=false', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(400, 401, 403, 404, 409, 500, 503),
      fc.oneof(
        fc.constant({ message: 'Outlet authorization not found.' }),
        fc.constant({ message: 'Outlet not found.' }),
        fc.constant({ message: 'outlet authorization not found.' }),
        fc.constant({ message: 'Outlet authorization not found. ' }),
        fc.constant(null),
        fc.constant([]),
        fc.string({ maxLength: 30 }).map(m => ({ message: m })),
      ),
      async (status, body) => {
        const outcome = await callMcpTool(
          'get_outlet_authorization',
          { team_slug: TEAM_SLUG, outlet_id: OUTLET_ID },
          () => jsonResponse(body, status),
        );

        const isExactNotSubmitted =
          status === 404 &&
          isRecord(body) &&
          body.message === 'Outlet authorization not found.';

        if (isExactNotSubmitted) {
          assert.equal(outcome.isError, false);
          assert.equal(outcome.parsed?.submitted, false);
          assert.match(String(outcome.parsed?.next_step), /submit_outlet_authorization/);
        } else {
          assert.equal(outcome.isError, true, `expected error for status=${status} body=${JSON.stringify(body)}`);
        }
      },
    ),
    { numRuns: 30 },
  );
});

// ============================================================================
// 5. Products Tools (src/tools/products.ts)
// ============================================================================

test('PBT [70704f1, f41af68] products.ts: create_product always sends min/max_delivery_days (null when omitted), update_product preserves paired/null/omitted delivery bounds and rejects one-sided or inverted numeric bounds, list_publications defaults limit=25 and validates strict filters while buyer publication tools never leak private fields', async () => {
  const deliveryDayArb = fc.oneof(
    fc.constant(undefined),
    fc.constant(null),
    fc.integer({ min: 0, max: 365 }),
  );

  await fc.assert(
    fc.asyncProperty(deliveryDayArb, deliveryDayArb, async (rawMinDays, rawMaxDays) => {
      const [minDays, maxDays] =
        typeof rawMinDays === 'number' && typeof rawMaxDays === 'number' && rawMinDays > rawMaxDays
          ? [rawMaxDays, rawMinDays]
          : [rawMinDays, rawMaxDays];

      const baseInput: Record<string, unknown> = {
        team_slug: TEAM_SLUG,
        name: 'Sponsored Feature',
        type_id: TYPE_ID,
        active: false,
        internal_cost: 250,
        outlet_channel_ids: [CHANNEL_ID],
        ...(minDays === undefined ? {} : { min_delivery_days: minDays }),
        ...(maxDays === undefined ? {} : { max_delivery_days: maxDays }),
      };

      const createRes = await callMcpTool('create_product', baseInput, () =>
        jsonResponse({ id: PRODUCT_ID, prices: [{ unit_amount: 500, currency: 'usd' }] }),
      );
      assert.equal(createRes.isError, false);
      assert.equal(createRes.calls.length, 1);
      const createBody = JSON.parse(String(createRes.calls[0]?.body)) as Record<string, unknown>;
      assert.equal(Object.hasOwn(createBody, 'min_delivery_days'), true);
      assert.equal(Object.hasOwn(createBody, 'max_delivery_days'), true);
      assert.equal(createBody.min_delivery_days, minDays ?? null);
      assert.equal(createBody.max_delivery_days, maxDays ?? null);

      const isOneSidedNumeric =
        (typeof minDays === 'number' && maxDays === undefined) ||
        (typeof maxDays === 'number' && minDays === undefined);

      const updateRes = await callMcpTool(
        'update_product',
        { ...baseInput, product_id: PRODUCT_ID },
        () => jsonResponse({ id: PRODUCT_ID }),
      );
      if (isOneSidedNumeric) {
        assert.equal(updateRes.isError, true);
        assert.equal(updateRes.calls.length, 0);
        assert.match(updateRes.text, /Provide both min_delivery_days and max_delivery_days together/i);
        return;
      }

      assert.equal(updateRes.isError, false);
      assert.equal(updateRes.calls.length, 1);
      assert.equal(updateRes.calls[0]?.method, 'PATCH');
      const updateBody = JSON.parse(String(updateRes.calls[0]?.body)) as Record<string, unknown>;
      if (minDays === undefined) {
        assert.equal(Object.hasOwn(updateBody, 'min_delivery_days'), false);
      } else {
        assert.equal(updateBody.min_delivery_days, minDays);
      }
      if (maxDays === undefined) {
        assert.equal(Object.hasOwn(updateBody, 'max_delivery_days'), false);
      } else {
        assert.equal(updateBody.max_delivery_days, maxDays);
      }
    }),
    { numRuns: 35 },
  );

  // One-sided numeric delivery updates (with or without other fields) must ALWAYS be rejected locally with 0 API calls
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 365 }),
      fc.constantFrom('min_delivery_days', 'max_delivery_days'),
      fc.boolean(),
      async (days, field, includeName) => {
        const oneSidedRes = await callMcpTool(
          'update_product',
          {
            team_slug: TEAM_SLUG,
            product_id: PRODUCT_ID,
            ...(includeName ? { name: 'Renamed Feature' } : {}),
            [field]: days,
          },
          () => jsonResponse({ id: PRODUCT_ID }),
        );
        assert.equal(oneSidedRes.isError, true);
        assert.equal(oneSidedRes.calls.length, 0);
        assert.match(
          oneSidedRes.text,
          /Provide both min_delivery_days and max_delivery_days together/i,
        );
      },
    ),
    { numRuns: 30 },
  );

  // Inverted min_delivery_days > max_delivery_days must be rejected before calling the API
  const invertedDeliveryPairArb = fc
    .integer({ min: 0, max: 364 })
    .chain(maxDays => fc.integer({ min: maxDays + 1, max: 365 }).map(minDays => [minDays, maxDays] as const));

  await fc.assert(
    fc.asyncProperty(invertedDeliveryPairArb, async ([minDays, maxDays]) => {
      const invertedRes = await callMcpTool(
        'update_product',
        {
          team_slug: TEAM_SLUG,
          product_id: PRODUCT_ID,
          min_delivery_days: minDays,
          max_delivery_days: maxDays,
        },
        () => jsonResponse({ id: PRODUCT_ID }),
      );
      assert.equal(invertedRes.isError, true);
      assert.equal(invertedRes.calls.length, 0);
      assert.match(invertedRes.text, /min_delivery_days cannot exceed max_delivery_days/);
    }),
    { numRuns: 25 },
  );

  // list_publications defaults limit to 25 when omitted and hits /outlets/marketplace
  const listRes = await callMcpTool('list_publications', { team_slug: TEAM_SLUG }, () =>
    jsonResponse({ records: [] }),
  );
  assert.equal(listRes.isError, false);
  assert.equal(listRes.calls[0]?.url.pathname, `/teams/${TEAM_SLUG}/outlets/marketplace`);
  assert.equal(listRes.calls[0]?.url.searchParams.get('limit'), '25');

  // Strict filters reject deprecated/unsupported keys such as outlet_list_id locally with 0 API calls
  const unsupportedFilterRes = await callMcpTool(
    'list_publications',
    { team_slug: TEAM_SLUG, filters: { outlet_list_id: OUTLET_ID } },
    () => jsonResponse({ records: [] }),
  );
  assert.equal(unsupportedFilterRes.isError, true);
  assert.equal(unsupportedFilterRes.calls.length, 0);

  // Unknown top-level keys on list_publications and get_publication are rejected locally with 0 API calls
  const listPubAllowedKeys = new Set([
    'team_slug',
    'limit',
    'page',
    'sort_by',
    'order_by',
    'filters',
  ]);
  const getPubAllowedKeys = new Set(['team_slug', 'outlet_id']);
  const unknownTopLevelKeyArb = fc.oneof(
    fc.constantFrom('outlet_list_id', 'min_da', 'search', 'tags', 'include_prices', 'outlet_ids'),
    fc
      .string({ unit: fc.constantFrom(...LOWER_ALPHA_NUM, '_'), minLength: 2, maxLength: 18 })
      .filter(k => !listPubAllowedKeys.has(k) && !getPubAllowedKeys.has(k) && k !== '__proto__'),
  );

  await fc.assert(
    fc.asyncProperty(unknownTopLevelKeyArb, async unknownKey => {
      const listResUnknown = await callMcpTool(
        'list_publications',
        { team_slug: TEAM_SLUG, [unknownKey]: 'unexpected' },
        () => jsonResponse({ records: [] }),
      );
      assert.equal(listResUnknown.isError, true, `list_publications should reject top-level ${unknownKey}`);
      assert.equal(listResUnknown.calls.length, 0);

      const getResUnknown = await callMcpTool(
        'get_publication',
        { team_slug: TEAM_SLUG, outlet_id: OUTLET_ID, [unknownKey]: 'unexpected' },
        () => jsonResponse({ outlet: { outlet_id: OUTLET_ID }, products: [] }),
      );
      assert.equal(getResUnknown.isError, true, `get_publication should reject top-level ${unknownKey}`);
      assert.equal(getResUnknown.calls.length, 0);
    }),
    { numRuns: 25 },
  );

  // Over-limit filter arrays on list_publications are always rejected locally with 0 API calls
  const overLimitArrayFilterArb = fc.oneof(
    fc.integer({ min: 101, max: 120 }).map(n => ({ tags: Array.from({ length: n }, (_, i) => `t${i}`) })),
    fc
      .integer({ min: 101, max: 120 })
      .map(n => ({ audience_tags: Array.from({ length: n }, (_, i) => `a${i}`) })),
    fc
      .integer({ min: 101, max: 120 })
      .map(n => ({ disclaimer_ids: Array.from({ length: n }, () => OUTLET_ID) })),
    fc
      .integer({ min: 101, max: 120 })
      .map(n => ({ product_ids: Array.from({ length: n }, () => PRODUCT_ID) })),
    fc
      .integer({ min: 51, max: 70 })
      .map(n => ({ outlet_ids: Array.from({ length: n }, () => OUTLET_ID) })),
    fc.integer({ min: 11, max: 20 }).map(n => ({ niches: Array.from({ length: n }, () => 'CRYPTO') })),
    fc
      .integer({ min: 10, max: 20 })
      .map(n => ({ channel_types: Array.from({ length: n }, () => 'WEBSITE') })),
    fc
      .integer({ min: 7, max: 15 })
      .map(n => ({ placement_types: Array.from({ length: n }, () => 'FULL_FEATURE') })),
    fc.integer({ min: 5, max: 12 }).map(n => ({ llm_aeo: Array.from({ length: n }, () => 'YES') })),
  );

  await fc.assert(
    fc.asyncProperty(overLimitArrayFilterArb, async filters => {
      const res = await callMcpTool('list_publications', { team_slug: TEAM_SLUG, filters }, () =>
        jsonResponse({ records: [] }),
      );
      assert.equal(res.isError, true);
      assert.equal(res.calls.length, 0);
    }),
    { numRuns: 30 },
  );

  // Page numbers exceeding presscart-app's strictPaginationQuerySchema cap (10_000) are rejected locally with 0 API calls
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 10_001, max: 1_000_000 }), async page => {
      const res = await callMcpTool('list_publications', { team_slug: TEAM_SLUG, page }, () =>
        jsonResponse({ records: [] }),
      );
      assert.equal(res.isError, true, `list_publications should reject page=${page}`);
      assert.equal(res.calls.length, 0);
    }),
    { numRuns: 25 },
  );

  // Inverted numeric filter ranges in list_publications must always be rejected locally with 0 API calls
  const invertedRangeArb = fc.oneof(
    fc
      .integer({ min: 0, max: 9999 })
      .chain(max =>
        fc.integer({ min: max + 1, max: 10_000 }).map(min => ({ min_price: min, max_price: max })),
      ),
    fc
      .integer({ min: 0, max: 99 })
      .chain(max => fc.integer({ min: max + 1, max: 100 }).map(min => ({ min_da: min, max_da: max }))),
    fc
      .integer({ min: 0, max: 99 })
      .chain(max => fc.integer({ min: max + 1, max: 100 }).map(min => ({ min_dr: min, max_dr: max }))),
    fc
      .integer({ min: 0, max: 364 })
      .chain(max =>
        fc.integer({ min: max + 1, max: 365 }).map(min => ({ min_tat: min, max_tat: max })),
      ),
  );

  await fc.assert(
    fc.asyncProperty(invertedRangeArb, async filters => {
      const res = await callMcpTool('list_publications', { team_slug: TEAM_SLUG, filters }, () =>
        jsonResponse({ records: [] }),
      );
      assert.equal(res.isError, true);
      assert.equal(res.calls.length, 0);
    }),
    { numRuns: 30 },
  );

  // Neither list_publications nor get_publication ever leaks marketplace-private keys at any depth
  const privateKeyBaseArb = fc.constantFrom(
    'internal_cost',
    'vendor_cost',
    'commission_amount',
    'reseller_price',
    'pro_price',
    'provider',
    'provider_id',
    'provider_name',
    'provider_team_id',
    'other_provider_name',
    'monthly_visits_source',
    'domain_authority_source',
    'metrics_domain',
    'metrics_override_reason',
    'metrics_override_by',
    'metrics_override_at',
    'metrics_override_domain',
    'reviewed_by',
    'file_key',
    'search_mode',
  );
  const keyVariantArb = fc
    .tuple(privateKeyBaseArb, fc.constantFrom('snake', 'camel', 'kebab'))
    .map(([base, style]) => {
      if (style === 'kebab') return base.replace(/_/g, '-');
      if (style === 'camel') {
        return base.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
      }
      return base;
    });

  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(keyVariantArb, { minLength: 1, maxLength: 6 }),
      fc.string({ minLength: 1, maxLength: 12 }),
      async (leakedKeys, secretVal) => {
        const injected: Record<string, unknown> = {};
        for (const k of leakedKeys) {
          injected[k] = secretVal;
        }

        const listLeakRes = await callMcpTool('list_publications', { team_slug: TEAM_SLUG }, () =>
          jsonResponse({
            ...injected,
            records: [
              {
                outlet_id: OUTLET_ID,
                name: 'Safe Pub',
                ...injected,
                placements: [
                  {
                    product_id: PRODUCT_ID,
                    price: 500,
                    basic_price: 600,
                    ...injected,
                  },
                ],
              },
            ],
            total_records: 1,
          }),
        );
        assert.equal(listLeakRes.isError, false);
        const listKeys = collectAllKeys(listLeakRes.parsed);
        for (const k of leakedKeys) {
          assert.equal(listKeys.has(k), false, `list_publications leaked ${k}`);
        }

        const detailLeakRes = await callMcpTool(
          'get_publication',
          { team_slug: TEAM_SLUG, outlet_id: OUTLET_ID },
          () =>
            jsonResponse({
              outlet: {
                outlet_id: OUTLET_ID,
                name: 'Safe Pub',
                ...injected,
              },
              products: [
                {
                  product_id: PRODUCT_ID,
                  ...injected,
                  prices: [
                    {
                      id: 'price-1',
                      pricing_tier: 'basic',
                      unit_amount: 500,
                      currency: 'usd',
                      ...injected,
                    },
                  ],
                  submission_requirements: {
                    version: 1,
                    content: {
                      images: {
                        allowed_sources: ['Getty'],
                      },
                    },
                  },
                  add_ons: [
                    {
                      id: 'addon-1',
                      ...injected,
                      prices: [{ id: 'ap-1', unit_amount: 100, currency: 'usd', ...injected }],
                    },
                  ],
                },
              ],
            }),
        );
        assert.equal(detailLeakRes.isError, false);
        const detailKeys = collectAllKeys(detailLeakRes.parsed);
        for (const k of leakedKeys) {
          assert.equal(detailKeys.has(k), false, `get_publication leaked ${k}`);
        }
        assert.equal(detailKeys.has('allowed_sources'), true);
      },
    ),
    { numRuns: 30 },
  );
});

// ============================================================================
// 6. Outlet Channels Tools (src/tools/outlet-channels.ts)
// ============================================================================

test('PBT [c5f11a5] outlet-channels.ts: domain_authority and domain_ranking are never forwarded in create/update payloads', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 100 }),
      fc.integer({ min: 0, max: 100 }),
      fc.constantFrom('WEBSITE', 'NEWSLETTER', 'LINKEDIN'),
      async (da, dr, channelType) => {
        const createRes = await callMcpTool(
          'create_outlet_channel',
          {
            team_slug: TEAM_SLUG,
            outlet_id: OUTLET_ID,
            channel_type: channelType,
            domain_authority: da,
            domain_ranking: dr,
          },
          () => jsonResponse({ id: CHANNEL_ID }),
        );
        assert.equal(createRes.isError, false);
        const createBody = JSON.parse(String(createRes.calls[0]?.body)) as Record<string, unknown>;
        assert.equal(Object.hasOwn(createBody, 'domain_authority'), false);
        assert.equal(Object.hasOwn(createBody, 'domain_ranking'), false);

        const updateRes = await callMcpTool(
          'update_outlet_channel',
          {
            team_slug: TEAM_SLUG,
            outlet_id: OUTLET_ID,
            channel_id: CHANNEL_ID,
            channel_type: channelType,
            domain_authority: da,
            domain_ranking: dr,
          },
          () => jsonResponse({ id: CHANNEL_ID }),
        );
        assert.equal(updateRes.isError, false);
        const updateBody = JSON.parse(String(updateRes.calls[0]?.body)) as Record<string, unknown>;
        assert.equal(Object.hasOwn(updateBody, 'domain_authority'), false);
        assert.equal(Object.hasOwn(updateBody, 'domain_ranking'), false);
      },
    ),
    { numRuns: 25 },
  );
});

// ============================================================================
// 7. Comments Tools (src/tools/comments.ts)
// ============================================================================

test('PBT [56571c4] comments.ts: hostile comment_ids are rejected before fetch, and mark_comment_mentions_read enforces strict mode exclusivity', async () => {
  const hostileCommentIdArb = fc.oneof(
    fc.constantFrom(
      '',
      '   ',
      '.',
      '..',
      '...',
      ' .. ',
      '../other',
      'a/b',
      'a\\b',
      'id?admin=1',
      'id#frag',
      'id%2fescape',
      'id with space',
      'id\tbad',
      'id\r\nbad',
      'id\u0000bad',
    ),
    fc
      .tuple(SAFE_ID_ARB, fc.constantFrom('/', '\\', '?', '#', '%', ' ', '\n', '\x00'), SAFE_ID_ARB)
      .map(([a, sep, b]) => `${a}${sep}${b}`),
  );

  await fc.assert(
    fc.asyncProperty(hostileCommentIdArb, async badCommentId => {
      const updateOutcome = await callMcpTool('update_comment', {
        article_id: ARTICLE_ID,
        comment_id: badCommentId,
        comment_text: 'Updated text',
      });
      assert.equal(updateOutcome.isError, true, `update_comment should reject ${JSON.stringify(badCommentId)}`);
      assert.equal(updateOutcome.calls.length, 0);

      const archiveOutcome = await callMcpTool('archive_comment', {
        article_id: ARTICLE_ID,
        comment_id: badCommentId,
      });
      assert.equal(archiveOutcome.isError, true, `archive_comment should reject ${JSON.stringify(badCommentId)}`);
      assert.equal(archiveOutcome.calls.length, 0);
    }),
    { numRuns: 30 },
  );

  // mark_comment_mentions_read: exhaustive 2^3 = 8 combinations of (comment_ids, entity_type, entity_id)
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.uuid(),
      fc.uuid(),
      async (hasCommentIds, hasEntityType, hasEntityId, commentUuid, entityUuid) => {
        const args: Record<string, unknown> = {
          team_slug: TEAM_SLUG,
          ...(hasCommentIds ? { comment_ids: [commentUuid] } : {}),
          ...(hasEntityType ? { entity_type: 'article' } : {}),
          ...(hasEntityId ? { entity_id: entityUuid } : {}),
        };

        const outcome = await callMcpTool('mark_comment_mentions_read', args, () =>
          jsonResponse({ updated: 1 }),
        );

        const validCommentMode = hasCommentIds && !hasEntityType && !hasEntityId;
        const validEntityMode = !hasCommentIds && hasEntityType && hasEntityId;
        const expectedValid = validCommentMode || validEntityMode;

        if (expectedValid) {
          assert.equal(outcome.isError, false);
          assert.equal(outcome.calls.length, 1);
          assert.equal(outcome.calls[0]?.url.pathname, '/comments/mentions/mark-read');
        } else {
          assert.equal(outcome.isError, true);
          assert.equal(outcome.calls.length, 0);
        }
      },
    ),
    { numRuns: 32 },
  );
});
