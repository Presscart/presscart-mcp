import assert from 'node:assert/strict';
import test from 'node:test';

import type { RecordedCall } from '../directory/mcp-tool-call.fixtures.js';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';

const { buildAddOrderItemsToCampaignResult, buildCampaignArticlesResult, collectPendingBaseOrderItemIds } =
  await import('./campaigns.js');
const { createPresscartMcpServer } = await import('../server.js');
const { callTool, getJsonBody } = await import('../directory/mcp-tool-call.fixtures.js');
const { connectInMemoryClient, jsonResponse, readTextContent } = await import(
  '../directory/mcp-client.fixtures.js'
);

test('returns app and live article URLs without brief or draft document URLs', () => {
  const result = buildCampaignArticlesResult(
    {
      total_records: 1,
      records: [
        {
          id: 'article-id',
          name: 'UNTITLED for Digital Music News',
          live_url: 'https://publisher.example/live-article',
          brief_google_doc_url: 'https://docs.google.com/document/d/brief',
          draft_google_doc_url: 'https://docs.google.com/document/d/draft',
          google_doc_url: 'https://docs.google.com/document/d/source',
          status: [{ name: 'Published', prefix: 'published' }],
        },
      ],
    },
    {
      teamSlug: 'raintech',
      profileId: 'profile-id',
      campaignId: 'campaign-id',
    }
  );

  const expectedArticlePageUrl =
    'https://app.presscart.test/raintech/profiles/profile-id/campaigns/campaign-id/articles/article-id';
  const article = result.records?.[0];

  assert.ok(article);
  assert.equal(article.article_page_url, expectedArticlePageUrl);
  assert.equal(article.live_url, 'https://publisher.example/live-article');
  assert.equal('brief_google_doc_url' in article, false);
  assert.equal('draft_google_doc_url' in article, false);
  assert.equal('google_doc_url' in article, false);
  assert.equal(result.article_queue[0].article_page_url, expectedArticlePageUrl);
  assert.equal(result.article_queue[0].live_url, 'https://publisher.example/live-article');
});

test('summarizes a single campaign article after adding order items', () => {
  const result = buildAddOrderItemsToCampaignResult(
    { campaign_id: 'campaign-id' },
    {
      available: true,
      total_records: 1,
      records: [
        {
          id: 'article-id',
          name: 'UNTITLED for Digital Music News',
          status: [{ name: 'Action Required', prefix: 'action-required' }],
          order_item: {
            name: 'Digital Music News',
            outlet: { name: 'Digital Music News' },
          },
        },
      ],
    }
  );

  assert.equal(result.campaign_id, 'campaign-id');
  assert.equal(result.recommended_article_id, 'article-id');
  assert.match(result.message, /campaign now has 1 article/);
  assert.match(result.next_step, /Start working on UNTITLED for Digital Music News/);
  assert.deepEqual(result.status_counts, { 'action-required': 1 });
});

test('recommends the first actionable article when campaign has multiple articles', () => {
  const result = buildAddOrderItemsToCampaignResult(
    { campaign_id: 'campaign-id' },
    {
      available: true,
      total_records: 3,
      records: [
        {
          id: 'pending-id',
          name: 'UNTITLED for SPIN',
          status: [{ name: 'Pending Content Brief', prefix: 'pending-content-brief' }],
        },
        {
          id: 'brief-update-id',
          name: 'UNTITLED for Digital Music News',
          status: [{ name: 'Brief Update Requested', prefix: 'brief-update-requested' }],
        },
        {
          id: 'action-id',
          name: 'UNTITLED for Neon Music',
          status: [{ name: 'Action Required', prefix: 'action-required' }],
        },
      ],
    }
  );

  assert.equal(result.recommended_article_id, 'action-id');
  assert.match(result.next_step, /Start with UNTITLED for Neon Music/);
  assert.deepEqual(result.status_counts, {
    'pending-content-brief': 1,
    'brief-update-requested': 1,
    'action-required': 1,
  });
});

test('does not fail the add result when campaign article queue cannot be loaded', () => {
  const result = buildAddOrderItemsToCampaignResult(
    { campaign_id: 'campaign-id' },
    {
      available: false,
      reason: 'Presscart API request failed: 403 Forbidden',
    }
  );

  assert.equal(result.campaign_id, 'campaign-id');
  assert.equal(result.article_queue_available, false);
  assert.match(result.next_step, /Open the campaign article list/);
});

test('points ready-for-review articles back to the application for approval', () => {
  const result = buildAddOrderItemsToCampaignResult(
    { campaign_id: 'campaign-id' },
    {
      available: true,
      total_records: 1,
      records: [
        {
          id: 'article-id',
          name: 'UNTITLED for SPIN',
          status: [{ name: 'Draft Ready for Review', prefix: 'draft-ready-for-review' }],
        },
      ],
    }
  );

  assert.equal(result.recommended_article_id, 'article-id');
  assert.match(result.next_step, /Approve it in the application/);
});

test('explains pending content brief as internal writing work', () => {
  const result = buildAddOrderItemsToCampaignResult(
    { campaign_id: 'campaign-id' },
    {
      available: true,
      total_records: 1,
      records: [
        {
          id: 'article-id',
          name: 'UNTITLED for SPIN',
          status: [{ name: 'Pending Content Brief', prefix: 'pending-content-brief' }],
        },
      ],
    }
  );

  assert.equal(result.recommended_article_id, 'article-id');
  assert.match(result.next_step, /queued for internal writing/);
  assert.match(result.next_step, /does not need to upload their own article/);
});

test('suggests request article writing when an article has add-ons', () => {
  const result = buildAddOrderItemsToCampaignResult(
    { campaign_id: 'campaign-id' },
    {
      available: true,
      total_records: 1,
      records: [
        {
          id: 'article-id',
          name: 'UNTITLED for SPIN',
          status: [{ name: 'Action Required', prefix: 'action-required' }],
          order_item: {
            name: 'SPIN',
            addons: [{ name: 'Writing' }],
            outlet: { name: 'SPIN' },
          },
        },
      ],
    }
  );

  assert.equal(result.recommended_article_id, 'article-id');
  assert.equal(result.article_queue[0].has_addons, true);
  assert.deepEqual(result.article_queue[0].addons, ['Writing']);
  assert.match(result.next_step, /request_article_writing/);
  assert.match(result.next_step, /instead of asking the user to upload their own article/);
});

test('prioritizes user review over pending internal writing', () => {
  const result = buildAddOrderItemsToCampaignResult(
    { campaign_id: 'campaign-id' },
    {
      available: true,
      total_records: 2,
      records: [
        {
          id: 'pending-id',
          name: 'UNTITLED for SPIN',
          status: [{ name: 'Pending Content Brief', prefix: 'pending-content-brief' }],
        },
        {
          id: 'review-id',
          name: 'UNTITLED for Digital Music News',
          status: [{ name: 'Brief Ready for Review', prefix: 'brief-ready-for-review' }],
        },
      ],
    }
  );

  assert.equal(result.recommended_article_id, 'review-id');
  assert.match(result.next_step, /Approve it in the application/);
});

test('describes revision and info statuses as needing user response', () => {
  for (const statusPrefix of [
    'brief-update-requested',
    'draft-update-requested',
    'request-revision',
    'needs-info',
    'rejected',
  ]) {
    const result = buildAddOrderItemsToCampaignResult(
      { campaign_id: 'campaign-id' },
      {
        available: true,
        total_records: 1,
        records: [
          {
            id: `${statusPrefix}-id`,
            name: `UNTITLED ${statusPrefix}`,
            status: [{ name: statusPrefix, prefix: statusPrefix }],
          },
        ],
      }
    );

    assert.equal(result.recommended_article_id, `${statusPrefix}-id`);
    assert.match(result.next_step, /needs a user response/);
  }
});

const TEAM_SLUG = 'acme-media';
const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const ORDER_ID = '22222222-2222-4222-8222-222222222222';
const CAMPAIGN_ID = '33333333-3333-4333-8333-333333333333';
const ADD_ON_ITEM = '24cc149c-ac2c-4559-b80c-8457bb7fe874';
const BASE_ITEM = '81f27c87-7d8f-4237-bb0d-502b24983940';
const BASE_ITEM_2 = '91f27c87-7d8f-4237-bb0d-502b24983941';
const ASSIGNED_ITEM = 'a1f27c87-7d8f-4237-bb0d-502b24983942';
const OTHER_CAMPAIGN_ID = '44444444-4444-4444-8444-444444444444';

const orderResponse = {
  line_items: [
    {
      name: 'Presscart Writing with Interview',
      is_add_on: true,
      order_items: [{ id: ADD_ON_ITEM, campaign_id: null }],
    },
    {
      name: 'Presscart Newswire Press Release',
      is_add_on: false,
      order_items: [
        { id: BASE_ITEM, campaign_id: null },
        { id: ASSIGNED_ITEM, campaign_id: OTHER_CAMPAIGN_ID },
        { id: BASE_ITEM_2 },
      ],
    },
  ],
};

function respondForUpload(call: { method: string; url: URL }, orderBody: unknown = orderResponse) {
  if (call.method === 'GET' && call.url.pathname === `/teams/${TEAM_SLUG}/orders/${ORDER_ID}`) {
    return jsonResponse(orderBody);
  }
  if (call.method === 'POST') {
    return jsonResponse({ campaign_ids: [CAMPAIGN_ID] });
  }
  // Campaign article list after upload; unavailable is fine, the tool tolerates it.
  return jsonResponse({ total_records: 0, records: [] });
}

function postCalls(calls: RecordedCall[]) {
  return calls.filter(call => call.method === 'POST');
}

test('collectPendingBaseOrderItemIds returns unassigned base items and skips add-ons and assigned items', () => {
  assert.deepEqual(collectPendingBaseOrderItemIds(orderResponse), [BASE_ITEM, BASE_ITEM_2]);
});

test('collectPendingBaseOrderItemIds prefers each item is_add_on and falls back to the line item', () => {
  assert.deepEqual(
    collectPendingBaseOrderItemIds({
      line_items: [
        {
          is_add_on: false,
          order_items: [
            { id: 'item-base', campaign_id: null, is_add_on: false },
            { id: 'item-add-on', campaign_id: null, is_add_on: true },
          ],
        },
        {
          is_add_on: true,
          order_items: [{ id: 'line-add-on', campaign_id: null, is_add_on: false }],
        },
        {
          is_add_on: true,
          order_items: [{ id: 'legacy-add-on', campaign_id: null }],
        },
      ],
    }),
    ['item-base', 'line-add-on']
  );
});

test('collectPendingBaseOrderItemIds tolerates missing arrays and junk', () => {
  assert.deepEqual(collectPendingBaseOrderItemIds({}), []);
  assert.deepEqual(collectPendingBaseOrderItemIds({ line_items: [{}, { order_items: null }] }), []);
  assert.deepEqual(
    collectPendingBaseOrderItemIds({ line_items: [{ order_items: [{ campaign_id: null }, {}] }] }),
    []
  );
});

test('collectPendingBaseOrderItemIds returns every item of a quantity > 1 line', () => {
  assert.deepEqual(
    collectPendingBaseOrderItemIds({
      line_items: [{ is_add_on: false, order_items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }],
    }),
    ['a', 'b', 'c']
  );
});

test('add_order_items_to_campaign creates a new campaign with a groups body of pending base items', async () => {
  const { result, calls } = await callTool(
    'add_order_items_to_campaign',
    {
      team_slug: TEAM_SLUG,
      profile_id: PROFILE_ID,
      order_id: ORDER_ID,
      campaign_name: 'Launch',
    },
    call => respondForUpload(call)
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(calls[0]?.url.pathname, `/teams/${TEAM_SLUG}/orders/${ORDER_ID}`);
  assert.equal(calls[0]?.url.search, '');
  const posts = postCalls(calls);
  assert.equal(posts.length, 1);
  assert.equal(posts[0]?.url.pathname, `/teams/${TEAM_SLUG}/campaigns/upload-content`);
  assert.deepEqual(getJsonBody(posts[0]), {
    order_id: ORDER_ID,
    groups: [{ campaign_name: 'Launch', order_item_ids: [BASE_ITEM, BASE_ITEM_2] }],
  });
  assert.equal(result.structuredContent?.campaign_id, CAMPAIGN_ID);
});

test('add_order_items_to_campaign sends campaign_id for an existing campaign', async () => {
  const { result, calls } = await callTool(
    'add_order_items_to_campaign',
    { team_slug: TEAM_SLUG, order_id: ORDER_ID, campaign_id: CAMPAIGN_ID, profile_id: PROFILE_ID },
    call => respondForUpload(call)
  );

  assert.notEqual(result.isError, true);
  const posts = postCalls(calls);
  assert.deepEqual(getJsonBody(posts[0]), {
    order_id: ORDER_ID,
    groups: [{ campaign_id: CAMPAIGN_ID, order_item_ids: [BASE_ITEM, BASE_ITEM_2] }],
  });
});

test('add_order_items_to_campaign errors without calling the API when nothing is pending', async () => {
  const { result, calls } = await callTool(
    'add_order_items_to_campaign',
    { team_slug: TEAM_SLUG, profile_id: PROFILE_ID, order_id: ORDER_ID, campaign_name: 'Launch' },
    call =>
      respondForUpload(call, {
        line_items: [{ is_add_on: false, order_items: [{ id: BASE_ITEM, campaign_id: CAMPAIGN_ID }] }],
      })
  );

  assert.equal(result.isError, true);
  assert.match(readTextContent(result), /no paid placements waiting to be added/);
  assert.equal(postCalls(calls).length, 0);
});

test('add_order_items_to_campaign requires exactly one of campaign_id or campaign_name', async () => {
  for (const extra of [
    {},
    { campaign_id: CAMPAIGN_ID, campaign_name: 'Launch' },
  ]) {
    const { result, calls } = await callTool(
      'add_order_items_to_campaign',
      { team_slug: TEAM_SLUG, profile_id: PROFILE_ID, order_id: ORDER_ID, ...extra },
      call => respondForUpload(call)
    );
    assert.equal(result.isError, true);
    assert.match(readTextContent(result), /exactly one of campaign_id or campaign_name/i);
    assert.equal(calls.length, 0);
  }
});

const NO_CAMPAIGN_ID_ERROR = /did not return a campaign id.*list_campaigns to check whether the items were added before retrying/;

for (const [label, body] of [
  ['null', null],
  ['an empty object', {}],
  ['an empty campaign_ids array', { campaign_ids: [] }],
  ['a non-uuid campaign id', { campaign_ids: ['invalid'] }],
  ['more than one campaign id', { campaign_ids: [CAMPAIGN_ID, OTHER_CAMPAIGN_ID] }],
] as const) {
  test(`add_order_items_to_campaign keeps recovery guidance when the API returns ${label}`, async () => {
    const { result, calls } = await callTool(
      'add_order_items_to_campaign',
      { team_slug: TEAM_SLUG, profile_id: PROFILE_ID, order_id: ORDER_ID, campaign_name: 'Launch' },
      call => (call.method === 'POST' ? jsonResponse(body) : respondForUpload(call))
    );

    assert.equal(result.isError, true);
    assert.match(readTextContent(result), NO_CAMPAIGN_ID_ERROR);
    // The POST is the last request: no campaign-articles lookup follows a malformed response.
    assert.equal(calls.at(-1)?.method, 'POST');
    assert.equal(calls.length, 2);
  });
}

test('add_order_items_to_campaign returns a backend 400 on the upload as a tool error', async () => {
  const { result } = await callTool(
    'add_order_items_to_campaign',
    { team_slug: TEAM_SLUG, profile_id: PROFILE_ID, order_id: ORDER_ID, campaign_name: 'Launch' },
    call =>
      call.method === 'POST'
        ? jsonResponse({ message: 'Order items must be covered exactly once' }, 400)
        : respondForUpload(call)
  );

  assert.equal(result.isError, true);
  assert.match(readTextContent(result), /Presscart API request failed: 400/);
  assert.match(readTextContent(result), /Order items must be covered exactly once/);
});

test('collectPendingBaseOrderItemIds drops blank IDs and deduplicates repeated IDs', () => {
  assert.deepEqual(
    collectPendingBaseOrderItemIds({
      line_items: [
        {
          is_add_on: false,
          order_items: [
            { id: '' },
            { id: '   ' },
            { id: BASE_ITEM },
            { id: ` ${BASE_ITEM} ` },
            { id: BASE_ITEM_2 },
          ],
        },
        {
          is_add_on: false,
          order_items: [{ id: BASE_ITEM }],
        },
      ],
    }),
    [BASE_ITEM, BASE_ITEM_2]
  );
});

test('add_order_items_to_campaign includes article_page_url in article_queue and sanitizes queue errors', async () => {
  const articleId = '55555555-5555-4555-8555-555555555555';
  const { result } = await callTool(
    'add_order_items_to_campaign',
    { team_slug: TEAM_SLUG, profile_id: PROFILE_ID, order_id: ORDER_ID, campaign_name: 'Launch' },
    call => {
      if (call.method === 'GET' && call.url.pathname.endsWith('/articles')) {
        return jsonResponse({
          total_records: 1,
          records: [
            {
              id: articleId,
              name: 'Launch Story',
              status: [{ name: 'Action Required', prefix: 'action-required' }],
            },
          ],
        });
      }
      return respondForUpload(call);
    }
  );

  assert.notEqual(result.isError, true);
  const queue = result.structuredContent?.article_queue as Array<Record<string, unknown>>;
  assert.equal(
    queue[0]?.article_page_url,
    `https://app.presscart.test/${TEAM_SLUG}/profiles/${PROFILE_ID}/campaigns/${CAMPAIGN_ID}/articles/${articleId}`
  );

  // When article queue lookup fails with 500 or 403, formatServerError hides backend details
  const { result: failResult } = await callTool(
    'add_order_items_to_campaign',
    { team_slug: TEAM_SLUG, profile_id: PROFILE_ID, order_id: ORDER_ID, campaign_name: 'Launch' },
    call => {
      if (call.method === 'GET' && call.url.pathname.endsWith('/articles')) {
        return jsonResponse({ message: 'raw-db-secret' }, 500);
      }
      return respondForUpload(call);
    }
  );

  assert.notEqual(failResult.isError, true);
  assert.equal(failResult.structuredContent?.article_queue_available, false);
  assert.equal(failResult.structuredContent?.article_queue_error, 'Presscart API is unavailable');
  assert.doesNotMatch(readTextContent(failResult), /raw-db-secret/);
});

test('add_order_items_to_campaign prefers order.profile_id for article_page_url and falls back to input.profile_id', async () => {
  const articleId = '55555555-5555-4555-8555-555555555555';
  const orderProfileId = '66666666-6666-4666-8666-666666666666';
  const articlesPayload = {
    total_records: 1,
    records: [
      {
        id: articleId,
        name: 'Launch Story',
        status: [{ name: 'Action Required', prefix: 'action-required' }],
      },
    ],
  };

  const { result: fromOrderResult } = await callTool(
    'add_order_items_to_campaign',
    { team_slug: TEAM_SLUG, profile_id: PROFILE_ID, order_id: ORDER_ID, campaign_name: 'Launch' },
    call => {
      if (call.method === 'GET' && call.url.pathname.endsWith('/articles')) {
        return jsonResponse(articlesPayload);
      }
      return respondForUpload(call, { ...orderResponse, profile_id: orderProfileId });
    }
  );

  assert.notEqual(fromOrderResult.isError, true);
  const fromOrderQueue = fromOrderResult.structuredContent?.article_queue as Array<
    Record<string, unknown>
  >;
  assert.equal(
    fromOrderQueue[0]?.article_page_url,
    `https://app.presscart.test/${TEAM_SLUG}/profiles/${orderProfileId}/campaigns/${CAMPAIGN_ID}/articles/${articleId}`
  );

  for (const fallbackOrder of [
    orderResponse,
    { ...orderResponse, profile_id: null },
    { ...orderResponse, profile_id: '   ' },
  ]) {
    const { result: fallbackResult } = await callTool(
      'add_order_items_to_campaign',
      { team_slug: TEAM_SLUG, profile_id: PROFILE_ID, order_id: ORDER_ID, campaign_name: 'Launch' },
      call => {
        if (call.method === 'GET' && call.url.pathname.endsWith('/articles')) {
          return jsonResponse(articlesPayload);
        }
        return respondForUpload(call, fallbackOrder);
      }
    );

    assert.notEqual(fallbackResult.isError, true);
    const fallbackQueue = fallbackResult.structuredContent?.article_queue as Array<
      Record<string, unknown>
    >;
    assert.equal(
      fallbackQueue[0]?.article_page_url,
      `https://app.presscart.test/${TEAM_SLUG}/profiles/${PROFILE_ID}/campaigns/${CAMPAIGN_ID}/articles/${articleId}`
    );
  }
});

test('update_campaign keeps backwards-compatible name-only update and strips sensitive response fields', async () => {
  const { result, calls } = await callTool(
    'update_campaign',
    { team_slug: TEAM_SLUG, campaign_id: CAMPAIGN_ID, name: '  Renamed Launch  ' },
    () =>
      jsonResponse({
        id: CAMPAIGN_ID,
        name: 'Renamed Launch',
        stripe_customer_id: 'cus_secret',
        contact_email: 'hidden@example.com',
      })
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'PUT');
  assert.equal(calls[0]?.url.pathname, `/teams/${TEAM_SLUG}/campaigns/${CAMPAIGN_ID}`);
  assert.deepEqual(getJsonBody(calls[0]), { name: 'Renamed Launch' });
  assert.equal(result.structuredContent?.name, 'Renamed Launch');
  assert.equal('stripe_customer_id' in (result.structuredContent ?? {}), false);
  assert.equal('contact_email' in (result.structuredContent ?? {}), false);
});

test('update_campaign sends all 8 editable fields and preserves explicit nulls while omitting undefined fields', async () => {
  const fullPayload = {
    name: 'Q4 Launch',
    description: 'Product announcement campaign',
    objectives: 'Drive awareness across tier-1 tech press',
    keywords: 'ai, cloud, developer tools',
    target_audience: 'Engineering leaders',
    tone: 'Authoritative and concise',
    writing_samples: 'https://example.com/sample-article',
    file_id: '77777777-7777-4777-8777-777777777777',
  };

  const { result: fullResult, calls: fullCalls } = await callTool(
    'update_campaign',
    { team_slug: TEAM_SLUG, campaign_id: CAMPAIGN_ID, ...fullPayload },
    () => jsonResponse({ id: CAMPAIGN_ID, ...fullPayload })
  );

  assert.notEqual(fullResult.isError, true);
  assert.equal(fullCalls.length, 1);
  assert.deepEqual(getJsonBody(fullCalls[0]), fullPayload);

  const nullableClear = {
    description: null,
    keywords: null,
    target_audience: null,
    tone: null,
    writing_samples: null,
    file_id: null,
  };
  const { result: clearResult, calls: clearCalls } = await callTool(
    'update_campaign',
    { team_slug: TEAM_SLUG, campaign_id: CAMPAIGN_ID, ...nullableClear },
    () => jsonResponse({ id: CAMPAIGN_ID, ...nullableClear })
  );

  assert.notEqual(clearResult.isError, true);
  assert.equal(clearCalls.length, 1);
  assert.deepEqual(getJsonBody(clearCalls[0]), nullableClear);
});

test('update_campaign rejects empty updates and non-nullable objectives=null without calling the API', async () => {
  const { result: emptyResult, calls: emptyCalls } = await callTool('update_campaign', {
    team_slug: TEAM_SLUG,
    campaign_id: CAMPAIGN_ID,
  });

  assert.equal(emptyResult.isError, true);
  assert.match(readTextContent(emptyResult), /at least one/i);
  assert.equal(emptyCalls.length, 0);

  const { result: nullObjectivesResult, calls: nullObjectivesCalls } = await callTool(
    'update_campaign',
    {
      team_slug: TEAM_SLUG,
      campaign_id: CAMPAIGN_ID,
      objectives: null,
    }
  );

  assert.equal(nullObjectivesResult.isError, true);
  assert.equal(nullObjectivesCalls.length, 0);
});

test('add_order_items_to_campaign preserves single-campaign output and includes campaign_ids', async () => {
  const { result, calls } = await callTool(
    'add_order_items_to_campaign',
    {
      team_slug: TEAM_SLUG,
      profile_id: PROFILE_ID,
      order_id: ORDER_ID,
      campaign_name: 'Launch',
      order_item_ids: [BASE_ITEM, BASE_ITEM_2],
    },
    call => respondForUpload(call)
  );

  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent?.campaign_id, CAMPAIGN_ID);
  assert.deepEqual(result.structuredContent?.campaign_ids, [CAMPAIGN_ID]);
  assert.deepEqual(getJsonBody(postCalls(calls)[0]), {
    order_id: ORDER_ID,
    groups: [{ campaign_name: 'Launch', order_item_ids: [BASE_ITEM, BASE_ITEM_2] }],
  });
});

test('add_order_items_to_campaign splits an order across multiple groups and aggregates article_queue with per-campaign URLs', async () => {
  const articleA = '55555555-5555-4555-8555-555555555551';
  const articleB = '55555555-5555-4555-8555-555555555552';

  const { result, calls } = await callTool(
    'add_order_items_to_campaign',
    {
      team_slug: TEAM_SLUG,
      profile_id: PROFILE_ID,
      order_id: ORDER_ID,
      groups: [
        { campaign_id: CAMPAIGN_ID, order_item_ids: [BASE_ITEM] },
        { campaign_name: 'Second Launch', order_item_ids: [BASE_ITEM_2] },
      ],
    },
    call => {
      if (call.method === 'GET' && call.url.pathname === `/teams/${TEAM_SLUG}/orders/${ORDER_ID}`) {
        return jsonResponse(orderResponse);
      }
      if (call.method === 'POST' && call.url.pathname === `/teams/${TEAM_SLUG}/campaigns/upload-content`) {
        return jsonResponse({ campaign_ids: [CAMPAIGN_ID, OTHER_CAMPAIGN_ID] });
      }
      if (call.method === 'GET' && call.url.pathname === `/teams/${TEAM_SLUG}/campaigns/${CAMPAIGN_ID}/articles`) {
        return jsonResponse({
          total_records: 1,
          records: [
            {
              id: articleA,
              name: 'Story A',
              status: [{ name: 'Pending Content Brief', prefix: 'pending-content-brief' }],
            },
          ],
        });
      }
      if (
        call.method === 'GET' &&
        call.url.pathname === `/teams/${TEAM_SLUG}/campaigns/${OTHER_CAMPAIGN_ID}/articles`
      ) {
        return jsonResponse({
          total_records: 1,
          records: [
            {
              id: articleB,
              name: 'Story B',
              status: [{ name: 'Action Required', prefix: 'action-required' }],
            },
          ],
        });
      }
      return jsonResponse({ total_records: 0, records: [] });
    }
  );

  assert.notEqual(result.isError, true);
  assert.deepEqual(getJsonBody(postCalls(calls)[0]), {
    order_id: ORDER_ID,
    groups: [
      { campaign_id: CAMPAIGN_ID, order_item_ids: [BASE_ITEM] },
      { campaign_name: 'Second Launch', order_item_ids: [BASE_ITEM_2] },
    ],
  });
  assert.equal(result.structuredContent?.campaign_id, CAMPAIGN_ID);
  assert.deepEqual(result.structuredContent?.campaign_ids, [CAMPAIGN_ID, OTHER_CAMPAIGN_ID]);
  assert.equal(result.structuredContent?.recommended_article_id, articleB);
  assert.deepEqual(result.structuredContent?.status_counts, {
    'pending-content-brief': 1,
    'action-required': 1,
  });

  const queue = result.structuredContent?.article_queue as Array<Record<string, unknown>>;
  assert.equal(queue.length, 2);
  assert.equal(queue[0]?.campaign_id, CAMPAIGN_ID);
  assert.equal(
    queue[0]?.article_page_url,
    `https://app.presscart.test/${TEAM_SLUG}/profiles/${PROFILE_ID}/campaigns/${CAMPAIGN_ID}/articles/${articleA}`
  );
  assert.equal(queue[1]?.campaign_id, OTHER_CAMPAIGN_ID);
  assert.equal(
    queue[1]?.article_page_url,
    `https://app.presscart.test/${TEAM_SLUG}/profiles/${PROFILE_ID}/campaigns/${OTHER_CAMPAIGN_ID}/articles/${articleB}`
  );
});

test('add_order_items_to_campaign validates multi-group rules before posting', async () => {
  const invalidCases: Array<{
    label: string;
    args: Record<string, unknown>;
    pattern: RegExp;
  }> = [
    {
      label: 'mixing groups with campaign_id',
      args: {
        campaign_id: CAMPAIGN_ID,
        groups: [{ campaign_name: 'A', order_item_ids: [BASE_ITEM] }],
      },
      pattern: /cannot combine groups/i,
    },
    {
      label: 'mixing groups with campaign_name',
      args: {
        campaign_name: 'Top Level',
        groups: [{ campaign_id: CAMPAIGN_ID, order_item_ids: [BASE_ITEM] }],
      },
      pattern: /cannot combine groups/i,
    },
    {
      label: 'mixing groups with top-level order_item_ids',
      args: {
        order_item_ids: [BASE_ITEM],
        groups: [{ campaign_name: 'A', order_item_ids: [BASE_ITEM] }],
      },
      pattern: /cannot combine groups/i,
    },
    {
      label: 'group with neither campaign_id nor campaign_name',
      args: {
        groups: [{ order_item_ids: [BASE_ITEM] }],
      },
      pattern: /exactly one of campaign_id or campaign_name/i,
    },
    {
      label: 'group with both campaign_id and campaign_name',
      args: {
        groups: [{ campaign_id: CAMPAIGN_ID, campaign_name: 'A', order_item_ids: [BASE_ITEM] }],
      },
      pattern: /exactly one of campaign_id or campaign_name/i,
    },
    {
      label: 'duplicate campaign_name across groups (case-insensitive)',
      args: {
        groups: [
          { campaign_name: 'Launch', order_item_ids: [BASE_ITEM] },
          { campaign_name: '  launch  ', order_item_ids: [BASE_ITEM_2] },
        ],
      },
      pattern: /campaign names must be unique/i,
    },
    {
      label: 'duplicate campaign_id across groups',
      args: {
        groups: [
          { campaign_id: CAMPAIGN_ID, order_item_ids: [BASE_ITEM] },
          { campaign_id: CAMPAIGN_ID.toUpperCase(), order_item_ids: [BASE_ITEM_2] },
        ],
      },
      pattern: /campaign ids must be unique/i,
    },
    {
      label: 'duplicate order_item_ids within a group',
      args: {
        groups: [{ campaign_name: 'Launch', order_item_ids: [BASE_ITEM, BASE_ITEM.toUpperCase()] }],
      },
      pattern: /unique within a group/i,
    },
    {
      label: 'duplicate order_item_ids across groups',
      args: {
        groups: [
          { campaign_name: 'Launch A', order_item_ids: [BASE_ITEM] },
          { campaign_name: 'Launch B', order_item_ids: [BASE_ITEM.toUpperCase()] },
        ],
      },
      pattern: /unique across groups/i,
    },
  ];

  for (const testCase of invalidCases) {
    const { result, calls } = await callTool(
      'add_order_items_to_campaign',
      {
        team_slug: TEAM_SLUG,
        profile_id: PROFILE_ID,
        order_id: ORDER_ID,
        ...testCase.args,
      },
      call => respondForUpload(call)
    );
    assert.equal(result.isError, true, testCase.label);
    assert.match(readTextContent(result), testCase.pattern, testCase.label);
    assert.equal(calls.length, 0, testCase.label);
  }
});

test('add_order_items_to_campaign rejects order_item_ids not in the fetched order unassigned items', async () => {
  const unknownItem = 'b1f27c87-7d8f-4237-bb0d-502b24983943';
  for (const badId of [ASSIGNED_ITEM, ADD_ON_ITEM, unknownItem]) {
    const { result, calls } = await callTool(
      'add_order_items_to_campaign',
      {
        team_slug: TEAM_SLUG,
        profile_id: PROFILE_ID,
        order_id: ORDER_ID,
        groups: [
          { campaign_name: 'Launch A', order_item_ids: [BASE_ITEM] },
          { campaign_name: 'Launch B', order_item_ids: [badId] },
        ],
      },
      call => respondForUpload(call)
    );

    assert.equal(result.isError, true);
    assert.match(readTextContent(result), /not unassigned placements/i);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, 'GET');
    assert.equal(postCalls(calls).length, 0);
  }
});

test('assign_order_items_to_campaign posts unique order_item_ids and strips sensitive, file, and internal Google Docs fields', async () => {
  const docUrl = 'https://docs.google.com/document/d/secret-doc/edit';
  const { result, calls } = await callTool(
    'assign_order_items_to_campaign',
    {
      team_slug: TEAM_SLUG,
      campaign_id: CAMPAIGN_ID,
      order_item_ids: [BASE_ITEM, BASE_ITEM_2],
    },
    () =>
      jsonResponse({
        records: [
          {
            createdArticle: {
              id: '55555555-5555-4555-8555-555555555555',
              order_item_id: BASE_ITEM,
              contact_email: 'hidden@example.com',
              brief_google_doc_url: docUrl,
              draft_google_doc_url: docUrl,
              staged_brief_google_doc_url: docUrl,
              staged_draft_google_doc_url: docUrl,
              google_doc_url: docUrl,
              brief_file: { id: 'brief-1', file_url: 'https://files.example/brief.pdf' },
              draft_file: { id: 'draft-1', file_url: 'https://files.example/draft.docx' },
              staged_brief_file: { id: 'sbf-1', file_url: 'https://files.example/staged-brief.pdf' },
              staged_draft_file: { id: 'sdf-1', file_url: 'https://files.example/staged-draft.docx' },
              files: [{ id: 'file-1', file_url: 'https://files.example/file.docx' }],
              file_attachments: [{ id: 'att-1', file_url: 'https://files.example/att.docx' }],
              description: `Draft notes at ${docUrl} and https://docs.google.com\\document\\d\\secret-2`,
              live_url: `https://example.com/open?url=${encodeURIComponent(docUrl)}`,
            },
          },
        ],
        stripe_customer_id: 'cus_secret',
      })
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(calls[0]?.url.pathname, `/teams/${TEAM_SLUG}/campaigns/${CAMPAIGN_ID}/order-items`);
  assert.deepEqual(getJsonBody(calls[0]), { order_item_ids: [BASE_ITEM, BASE_ITEM_2] });
  assert.equal('stripe_customer_id' in (result.structuredContent ?? {}), false);
  const records = result.structuredContent?.records as Array<{ createdArticle: Record<string, unknown> }>;
  const created = records[0]?.createdArticle ?? {};
  assert.equal(created.order_item_id, BASE_ITEM);
  assert.equal('contact_email' in created, false);
  assert.equal('brief_google_doc_url' in created, false);
  assert.equal('draft_google_doc_url' in created, false);
  assert.equal('staged_brief_google_doc_url' in created, false);
  assert.equal('staged_draft_google_doc_url' in created, false);
  assert.equal('google_doc_url' in created, false);
  assert.equal('brief_file' in created, false);
  assert.equal('draft_file' in created, false);
  assert.equal('staged_brief_file' in created, false);
  assert.equal('staged_draft_file' in created, false);
  assert.equal('files' in created, false);
  assert.equal('file_attachments' in created, false);
  assert.equal(created.description, 'Draft notes at [redacted] and [redacted]');
  assert.equal(created.live_url, null);
  assert.equal(JSON.stringify(result).includes('docs.google.com'), false);
  assert.equal(JSON.stringify(result).includes('secret-doc'), false);
  assert.equal(JSON.stringify(result).includes('files.example'), false);
});

test('assign_order_items_to_campaign rejects empty and duplicate order_item_ids without calling the API', async () => {
  for (const order_item_ids of [
    [],
    [BASE_ITEM, BASE_ITEM],
    [BASE_ITEM, BASE_ITEM.toUpperCase()],
  ]) {
    const { result, calls } = await callTool('assign_order_items_to_campaign', {
      team_slug: TEAM_SLUG,
      campaign_id: CAMPAIGN_ID,
      order_item_ids,
    });
    assert.equal(result.isError, true);
    assert.equal(calls.length, 0);
  }
});

test('move_order_items_to_campaign patches unique order_item_ids and strips sensitive response fields', async () => {
  const { result, calls } = await callTool(
    'move_order_items_to_campaign',
    {
      team_slug: TEAM_SLUG,
      campaign_id: CAMPAIGN_ID,
      order_item_ids: [BASE_ITEM, BASE_ITEM_2],
    },
    () =>
      jsonResponse({
        records: [
          {
            article_id: '55555555-5555-4555-8555-555555555555',
            order_item_id: BASE_ITEM,
            campaign_id: CAMPAIGN_ID,
          },
        ],
        metadata: { internal: true },
      })
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'PATCH');
  assert.equal(calls[0]?.url.pathname, `/teams/${TEAM_SLUG}/campaigns/${CAMPAIGN_ID}/order-items`);
  assert.deepEqual(getJsonBody(calls[0]), { order_item_ids: [BASE_ITEM, BASE_ITEM_2] });
  assert.equal('metadata' in (result.structuredContent ?? {}), false);
  assert.deepEqual(result.structuredContent?.records, [
    {
      article_id: '55555555-5555-4555-8555-555555555555',
      order_item_id: BASE_ITEM,
      campaign_id: CAMPAIGN_ID,
    },
  ]);
});

test('move_order_items_to_campaign enforces min(1), max(50), and case-insensitive uniqueness without calling the API', async () => {
  const fiftyOneIds = Array.from(
    { length: 51 },
    (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
  );
  for (const order_item_ids of [
    [],
    fiftyOneIds,
    [BASE_ITEM, BASE_ITEM],
    [BASE_ITEM, BASE_ITEM.toUpperCase()],
  ]) {
    const { result, calls } = await callTool('move_order_items_to_campaign', {
      team_slug: TEAM_SLUG,
      campaign_id: CAMPAIGN_ID,
      order_item_ids,
    });
    assert.equal(result.isError, true);
    assert.equal(calls.length, 0);
  }
});

test('add_order_items_to_campaign tolerates partial queue failure in multi-group mode and guards response length mismatch', async () => {
  const articleA = '55555555-5555-4555-8555-555555555551';
  const { result: partialResult } = await callTool(
    'add_order_items_to_campaign',
    {
      team_slug: TEAM_SLUG,
      profile_id: PROFILE_ID,
      order_id: ORDER_ID,
      groups: [
        { campaign_id: CAMPAIGN_ID, order_item_ids: [BASE_ITEM] },
        { campaign_name: 'Second Launch', order_item_ids: [BASE_ITEM_2] },
      ],
    },
    call => {
      if (call.method === 'GET' && call.url.pathname === `/teams/${TEAM_SLUG}/orders/${ORDER_ID}`) {
        return jsonResponse(orderResponse);
      }
      if (call.method === 'POST') {
        return jsonResponse({ campaign_ids: [CAMPAIGN_ID, OTHER_CAMPAIGN_ID] });
      }
      if (call.url.pathname === `/teams/${TEAM_SLUG}/campaigns/${CAMPAIGN_ID}/articles`) {
        return jsonResponse({
          total_records: 1,
          records: [
            {
              id: articleA,
              name: 'Story A',
              status: [{ name: 'Action Required', prefix: 'action-required' }],
            },
          ],
        });
      }
      return jsonResponse({ message: 'secret-db-crash' }, 500);
    }
  );

  assert.notEqual(partialResult.isError, true);
  assert.equal(partialResult.structuredContent?.campaign_id, CAMPAIGN_ID);
  assert.deepEqual(partialResult.structuredContent?.campaign_ids, [CAMPAIGN_ID, OTHER_CAMPAIGN_ID]);
  assert.equal(partialResult.structuredContent?.article_queue_available, false);
  assert.equal(partialResult.structuredContent?.article_queue_error, 'Presscart API is unavailable');
  assert.doesNotMatch(readTextContent(partialResult), /secret-db-crash/);
  const queue = partialResult.structuredContent?.article_queue as Array<Record<string, unknown>>;
  assert.equal(queue.length, 1);
  assert.equal(queue[0]?.campaign_id, CAMPAIGN_ID);

  // Mismatched campaign_ids count (2 groups sent, 1 returned) triggers recovery guidance without fetching articles.
  const { result: mismatchResult, calls: mismatchCalls } = await callTool(
    'add_order_items_to_campaign',
    {
      team_slug: TEAM_SLUG,
      profile_id: PROFILE_ID,
      order_id: ORDER_ID,
      groups: [
        { campaign_id: CAMPAIGN_ID, order_item_ids: [BASE_ITEM] },
        { campaign_name: 'Second Launch', order_item_ids: [BASE_ITEM_2] },
      ],
    },
    call => (call.method === 'POST' ? jsonResponse({ campaign_ids: [CAMPAIGN_ID] }) : respondForUpload(call))
  );

  assert.equal(mismatchResult.isError, true);
  assert.match(readTextContent(mismatchResult), NO_CAMPAIGN_ID_ERROR);
  assert.equal(mismatchCalls.length, 2);
  assert.equal(mismatchCalls.at(-1)?.method, 'POST');
});

test('add_order_items_to_campaign validates duplicate and invalid top-level order_item_ids', async () => {
  const { result: dupResult, calls: dupCalls } = await callTool(
    'add_order_items_to_campaign',
    {
      team_slug: TEAM_SLUG,
      profile_id: PROFILE_ID,
      order_id: ORDER_ID,
      campaign_name: 'Launch',
      order_item_ids: [BASE_ITEM, BASE_ITEM.toUpperCase()],
    },
    call => respondForUpload(call)
  );
  assert.equal(dupResult.isError, true);
  assert.match(readTextContent(dupResult), /must be unique/i);
  assert.equal(dupCalls.length, 0);

  const { result: badItemResult, calls: badItemCalls } = await callTool(
    'add_order_items_to_campaign',
    {
      team_slug: TEAM_SLUG,
      profile_id: PROFILE_ID,
      order_id: ORDER_ID,
      campaign_name: 'Launch',
      order_item_ids: [ASSIGNED_ITEM],
    },
    call => respondForUpload(call)
  );
  assert.equal(badItemResult.isError, true);
  assert.match(readTextContent(badItemResult), /not unassigned placements/i);
  assert.equal(postCalls(badItemCalls).length, 0);
});

test('add_order_items_to_campaign rejects partial subsets in top-level order_item_ids and groups before POSTing', async () => {
  const BASE_ITEM_3 = 'c1f27c87-7d8f-4237-bb0d-502b24983944';
  const threePendingOrder = {
    line_items: [
      {
        name: 'Presscart Newswire Press Release',
        is_add_on: false,
        order_items: [
          { id: BASE_ITEM, campaign_id: null },
          { id: BASE_ITEM_2, campaign_id: null },
          { id: BASE_ITEM_3, campaign_id: null },
        ],
      },
    ],
  };

  // Single-campaign top-level order_item_ids omitting 1 pending placement
  const singlePartial = await callTool(
    'add_order_items_to_campaign',
    {
      team_slug: TEAM_SLUG,
      profile_id: PROFILE_ID,
      order_id: ORDER_ID,
      campaign_name: 'Launch',
      order_item_ids: [BASE_ITEM],
    },
    call => respondForUpload(call)
  );
  assert.equal(singlePartial.result.isError, true);
  const singleText = readTextContent(singlePartial.result);
  assert.match(singleText, /1 unassigned base placement/i);
  assert.match(singleText, new RegExp(BASE_ITEM_2));
  assert.match(singleText, /assign_order_items_to_campaign/);
  assert.equal(singlePartial.calls.length, 1);
  assert.equal(singlePartial.calls[0]?.method, 'GET');
  assert.equal(postCalls(singlePartial.calls).length, 0);

  // Multi-group omitting 2 pending placements
  const groupsPartial = await callTool(
    'add_order_items_to_campaign',
    {
      team_slug: TEAM_SLUG,
      profile_id: PROFILE_ID,
      order_id: ORDER_ID,
      groups: [{ campaign_id: CAMPAIGN_ID, order_item_ids: [BASE_ITEM] }],
    },
    call => respondForUpload(call, threePendingOrder)
  );
  assert.equal(groupsPartial.result.isError, true);
  const groupsText = readTextContent(groupsPartial.result);
  assert.match(groupsText, /2 unassigned base placements/i);
  assert.match(groupsText, new RegExp(BASE_ITEM_2));
  assert.match(groupsText, new RegExp(BASE_ITEM_3));
  assert.match(groupsText, /assign_order_items_to_campaign/);
  assert.equal(groupsPartial.calls.length, 1);
  assert.equal(groupsPartial.calls[0]?.method, 'GET');
  assert.equal(postCalls(groupsPartial.calls).length, 0);

  // Full coverage with uppercase UUIDs succeeds and sends canonical lowercase IDs
  const fullUpper = await callTool(
    'add_order_items_to_campaign',
    {
      team_slug: TEAM_SLUG,
      profile_id: PROFILE_ID,
      order_id: ORDER_ID,
      campaign_name: 'Launch',
      order_item_ids: [BASE_ITEM.toUpperCase(), BASE_ITEM_2.toUpperCase()],
    },
    call => respondForUpload(call)
  );
  assert.notEqual(fullUpper.result.isError, true);
  assert.deepEqual(getJsonBody(postCalls(fullUpper.calls)[0]), {
    order_id: ORDER_ID,
    groups: [{ campaign_name: 'Launch', order_item_ids: [BASE_ITEM, BASE_ITEM_2] }],
  });
});

test('add_order_items_to_campaign description states complete coverage and directs partial subsets to assign_order_items_to_campaign', async () => {
  const { client, close } = await connectInMemoryClient(createPresscartMcpServer({}));
  try {
    const { tools } = await client.listTools();
    const tool = tools.find(entry => entry.name === 'add_order_items_to_campaign');
    assert.ok(tool);
    assert.match(tool.description ?? '', /all unassigned base placements/i);
    assert.match(tool.description ?? '', /every pending base placement/i);
    assert.match(tool.description ?? '', /assign_order_items_to_campaign/);

    const props = (tool.inputSchema as { properties?: Record<string, { description?: string }> })
      .properties;
    assert.match(props?.order_item_ids?.description ?? '', /every pending base placement/i);
    assert.match(props?.order_item_ids?.description ?? '', /assign_order_items_to_campaign/);
    assert.match(props?.groups?.description ?? '', /every unassigned base placement/i);
    assert.match(props?.groups?.description ?? '', /assign_order_items_to_campaign/);

    const outputProps = (
      tool.outputSchema as { properties?: Record<string, { type?: string; items?: { type?: string } }> } | undefined
    )?.properties;
    assert.equal(outputProps?.campaign_ids?.type, 'array');
    assert.equal(outputProps?.campaign_ids?.items?.type, 'string');
  } finally {
    await close();
  }
});
