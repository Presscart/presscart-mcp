import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

import { jsonResponse, withStubbedFetch } from '../directory/mcp-client.fixtures.js';
import type { jsonResult } from '../utils/tool-result.js';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';

const { registerArticleTools } = await import('./articles.js');
const { PresscartApiError } = await import('../api.js');

const article = { team_slug: 'example-team', article_id: '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7' };
const path = `/teams/example-team/articles/${article.article_id}/compliance-check`;
const docUrl = 'https://docs.google.com/document/d/private-draft/edit';
const extra = {
  authInfo: {
    token: 'access-token-placeholder',
    extra: { source: 'mcp', oauth_grant_id: 'grant-1' },
  },
};

type ToolConfig = {
  description: string;
  annotations: { readOnlyHint: boolean };
  inputSchema: z.ZodRawShape;
};
type RegisteredTool = {
  config: ToolConfig;
  handler: (input: Record<string, unknown>, extra: unknown) => Promise<ReturnType<typeof jsonResult>>;
};

function getTool(name: string) {
  const tools = new Map<string, RegisteredTool>();
  registerArticleTools(
    {
      registerTool(name: string, config: ToolConfig, handler: RegisteredTool['handler']) {
        tools.set(name, { config, handler });
      },
    } as never,
    {}
  );
  const tool = tools.get(name);
  assert.ok(tool, `${name} should be registered`);
  return tool;
}

test('get_article_compliance_check reads the current draft without starting a check', async () => {
  const view = {
    state: 'not_checked',
    document: 'draft',
    document_source: 'google_doc',
    document_name: null,
    check_id: null,
    outcome: null,
    next_allowed_at: null,
  };
  const tool = getTool('get_article_compliance_check');
  assert.equal(tool.config.annotations.readOnlyHint, true);
  await withStubbedFetch(
    () => jsonResponse({ ...view, document_name: docUrl, draft_google_doc_url: docUrl }),
    async calls => {
      const result = await tool.handler(article, extra);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'GET');
      assert.equal(calls[0].url.pathname, path);
      assert.equal(calls[0].body, undefined);
      assert.deepEqual(result.structuredContent, view);
      assert.deepEqual(JSON.parse(result.content[0].text), view);
    }
  );
});

for (const reason of [undefined, 'recheck', 'retry', 'submit']) {
  test(`start_article_compliance_check sends ${reason ?? 'the default reason'} and returns progress`, async () => {
    const tool = getTool('start_article_compliance_check');
    assert.equal(tool.config.annotations.readOnlyHint, false);
    const view = {
      state: 'checking',
      progress: { checked: 1, total: 3 },
      outcome: null,
      document_source: 'file',
      document_name: 'Draft.docx',
    };
    const input = reason === undefined ? article : { ...article, reason };
    await withStubbedFetch(
      () => jsonResponse({ ...view, google_doc_url: docUrl, contact_email: 'author@example.com' }),
      async calls => {
        const result = await tool.handler(z.object(tool.config.inputSchema).parse(input), extra);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].method, 'POST');
        assert.equal(calls[0].url.pathname, path);
        assert.deepEqual(JSON.parse(String(calls[0].body)), { reason: reason ?? 'recheck' });
        assert.deepEqual(result.structuredContent, view);
        assert.deepEqual(JSON.parse(result.content[0].text), view);
      }
    );
  });
}

for (const name of ['get_article_compliance_check', 'start_article_compliance_check']) {
  test(`${name} propagates an upstream permission denial without exposing its body`, async () => {
    const tool = getTool(name);
    const code =
      name === 'start_article_compliance_check' ? 'COMPLIANCE_CHECK_NOT_CLIENT_DOCUMENT' : 'FORBIDDEN';
    await withStubbedFetch(
      () => jsonResponse({ message: 'private backend detail', code }, 403),
      async calls => {
        await assert.rejects(tool.handler(article, extra), (error: unknown) => {
          assert.ok(error instanceof PresscartApiError);
          assert.equal(error.status, 403);
          assert.doesNotMatch(error.message, /private backend detail/);
          assert.equal(error.message.includes(code), false);
          return true;
        });
        assert.equal(calls.length, 1);
      }
    );
  });
}

test('compliance tools require an article UUID and restrict start reasons', () => {
  for (const name of ['get_article_compliance_check', 'start_article_compliance_check']) {
    const schema = z.object(getTool(name).config.inputSchema);
    assert.equal(schema.safeParse(article).success, true);
    assert.equal(schema.safeParse({ ...article, article_id: 'invalid' }).success, false);
  }
  const startSchema = z.object(getTool('start_article_compliance_check').config.inputSchema);
  assert.equal(startSchema.safeParse({ ...article, reason: 'publish' }).success, false);
});

test('submit_article describes the compliance check and how to act on its result', () => {
  const { description } = getTool('submit_article').config;
  assert.match(description, /confirm/i);
  assert.match(description, /compliance check/i);
  assert.match(description, /get_article_compliance_check/);
  assert.match(description, /needs-compliance-fixes/);
  assert.match(description, /replace_article_file/);
});

test('list_publisher_articles sets article_page_url to null for rows with empty or invalid IDs instead of failing the page', async () => {
  const tool = getTool('list_publisher_articles');
  await withStubbedFetch(
    () =>
      jsonResponse({
        records: [
          {
            id: article.article_id,
            title: 'Valid article',
            draft_google_doc_url: docUrl,
            live_url: 'https://outlet.example/valid-article',
          },
          {
            id: '',
            title: 'Empty ID article',
            draft_google_doc_url: docUrl,
            live_url: null,
          },
          {
            id: '..',
            title: 'Traversal ID article',
            draft_google_doc_url: docUrl,
            live_url: null,
          },
        ],
      }),
    async calls => {
      const result = await tool.handler({ team_slug: article.team_slug }, extra);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.url.pathname, `/teams/${article.team_slug}/articles`);
      const records = result.structuredContent.records as Array<Record<string, unknown>>;
      assert.equal(records.length, 3);
      assert.equal(
        records[0]?.article_page_url,
        `https://app.presscart.test/publisher/articles/${article.article_id}`,
      );
      assert.equal(records[0]?.live_url, 'https://outlet.example/valid-article');
      assert.equal('draft_google_doc_url' in (records[0] ?? {}), false);

      assert.equal(records[1]?.id, '');
      assert.equal(records[1]?.article_page_url, null);
      assert.equal('draft_google_doc_url' in (records[1] ?? {}), false);

      assert.equal(records[2]?.id, '..');
      assert.equal(records[2]?.article_page_url, null);
      assert.equal('draft_google_doc_url' in (records[2] ?? {}), false);
    },
  );
});

test('list_publisher_articles strips internal URLs and unsafe live_url even when row id is missing, null, or numeric', async () => {
  const tool = getTool('list_publisher_articles');
  await withStubbedFetch(
    () =>
      jsonResponse({
        records: [
          {
            title: 'Missing ID article',
            google_doc_url: docUrl,
            brief_google_doc_url: docUrl,
            draft_google_doc_url: docUrl,
            live_url: 'javascript:alert(1)',
          },
          {
            id: null,
            title: 'Null ID article',
            google_doc_url: docUrl,
            brief_google_doc_url: docUrl,
            draft_google_doc_url: docUrl,
            live_url: 'javascript:alert(1)',
          },
          {
            id: 42,
            title: 'Numeric ID article',
            google_doc_url: docUrl,
            brief_google_doc_url: docUrl,
            draft_google_doc_url: docUrl,
            live_url: 'javascript:alert(1)',
          },
        ],
      }),
    async calls => {
      const result = await tool.handler({ team_slug: article.team_slug }, extra);
      assert.equal(calls.length, 1);
      const records = result.structuredContent.records as Array<Record<string, unknown>>;
      assert.equal(records.length, 3);

      for (const row of records) {
        assert.equal('google_doc_url' in row, false);
        assert.equal('brief_google_doc_url' in row, false);
        assert.equal('draft_google_doc_url' in row, false);
        assert.equal(row.live_url, null);
        assert.equal(row.article_page_url, null);
      }

      assert.equal(records[0]?.title, 'Missing ID article');
      assert.equal(records[1]?.id, null);
      assert.equal(records[2]?.id, 42);
    },
  );
});

const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const CAMPAIGN_ID = '22222222-2222-4222-8222-222222222222';

test('get_article returns sanitized buyer view with campaign article_page_url and strips files and Google Doc URLs', async () => {
  const tool = getTool('get_article');
  assert.equal(tool.config.annotations.readOnlyHint, true);
  assert.match(tool.config.description, /article_page_url/);
  assert.match(tool.config.description, /Presscart/i);

  const briefFile = { id: 'brief-1', name: 'Brief.pdf', file_url: 'https://files.example/brief.pdf' };
  const draftFiles = [{ id: 'file-1', name: 'Draft.docx', file_url: 'https://files.example/draft.docx' }];

  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-buyer', slug: article.team_slug, is_publisher: false });
      }
      return jsonResponse({
        id: article.article_id,
        name: 'Launch Feature',
        profile_id: PROFILE_ID,
        campaign_id: CAMPAIGN_ID,
        brief_google_doc_url: docUrl,
        draft_google_doc_url: docUrl,
        google_doc_url: docUrl,
        staged_brief_google_doc_url: docUrl,
        staged_draft_google_doc_url: docUrl,
        brief_file: briefFile,
        files: draftFiles,
        file_attachments: draftFiles,
        unknown_internal_doc: 'https://files.example/secret.docx',
        order_item: {
          id: 'order-item-1',
          brief_file: briefFile,
          files: draftFiles,
          file_attachments: draftFiles,
          staged_draft_google_doc_url: docUrl,
        },
        live_url: 'https://outlet.example/launch-feature',
        writer: { id: 'writer-1', first_name: 'Alex', email: 'alex@example.com' },
        stripe_customer_id: 'cus_secret',
        status: { name: 'Draft Ready for Review', prefix: 'draft-ready-for-review' },
      });
    },
    async calls => {
      const result = await tool.handler(article, extra);
      assert.equal(calls.length, 2);
      const paths = calls.map(call => call.url.pathname).sort();
      assert.deepEqual(paths, [
        `/teams/${article.team_slug}/articles/${article.article_id}`,
        `/teams/slug/${article.team_slug}`,
      ]);

      const data = result.structuredContent;
      assert.equal(
        data.article_page_url,
        `https://app.presscart.test/${article.team_slug}/profiles/${PROFILE_ID}/campaigns/${CAMPAIGN_ID}/articles/${article.article_id}`
      );
      assert.equal(data.campaign_id, CAMPAIGN_ID);
      assert.equal(data.profile_id, PROFILE_ID);
      assert.equal(data.live_url, 'https://outlet.example/launch-feature');
      assert.equal('brief_google_doc_url' in data, false);
      assert.equal('draft_google_doc_url' in data, false);
      assert.equal('google_doc_url' in data, false);
      assert.equal('staged_brief_google_doc_url' in data, false);
      assert.equal('staged_draft_google_doc_url' in data, false);
      assert.equal('brief_file' in data, false);
      assert.equal('files' in data, false);
      assert.equal('file_attachments' in data, false);
      assert.equal('unknown_internal_doc' in data, false);
      assert.equal('stripe_customer_id' in data, false);
      assert.deepEqual(data.writer, { id: 'writer-1', first_name: 'Alex' });
      assert.deepEqual(data.order_item, { id: 'order-item-1' });
    }
  );
});

test('get_article buyer view nullifies unsafe or Google Doc live_url, strips files, and omits article_page_url when campaign context is missing', async () => {
  const tool = getTool('get_article');
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-buyer', slug: article.team_slug, is_publisher: false });
      }
      return jsonResponse({
        id: article.article_id,
        name: 'Untitled',
        profile_id: '',
        campaign_id: CAMPAIGN_ID,
        live_url: 'https://docs.google.com/document/d/abc/edit',
        draft_google_doc_url: docUrl,
        live_article_check: {
          status: 'passed',
          audience_messages: {
            client: { title: 'Verified live', body: 'Your article is live.' },
          },
          issues: [],
        },
        brief_file: { id: 'brief-1', file_url: 'https://files.example/brief.pdf' },
        files: [{ id: 'file-1', file_url: 'https://files.example/draft.docx' }],
        file_attachments: [{ id: 'att-1', file_url: 'https://files.example/att.docx' }],
      });
    },
    async () => {
      const result = await tool.handler(article, extra);
      assert.equal(result.structuredContent.article_page_url, null);
      assert.equal(result.structuredContent.live_url, null);
      assert.equal(result.structuredContent.campaign_id, CAMPAIGN_ID);
      assert.equal('draft_google_doc_url' in result.structuredContent, false);
      assert.equal('brief_file' in result.structuredContent, false);
      assert.equal('files' in result.structuredContent, false);
      assert.equal('file_attachments' in result.structuredContent, false);
    }
  );
});

test('get_article strips brief_file, files, campaign/profile IDs, unknown fields, and Google Doc URLs for publisher views detected via payout or live_article_check', async () => {
  const tool = getTool('get_article');
  const publisherResponses = [
    {
      label: 'publisher_payout number',
      payload: {
        id: article.article_id,
        name: 'Publisher Story',
        profile_id: PROFILE_ID,
        campaign_id: CAMPAIGN_ID,
        publisher_payout: 450,
        brief_google_doc_url: docUrl,
        draft_google_doc_url: docUrl,
        google_doc_url: docUrl,
        staged_brief_google_doc_url: docUrl,
        staged_draft_google_doc_url: docUrl,
        brief_file: { id: 'brief-1', file_url: 'https://files.example/brief.pdf' },
        files: [{ id: 'file-1', file_url: 'https://files.example/draft.docx' }],
        file_attachments: [{ id: 'att-1', file_url: 'https://files.example/att.docx' }],
        unknown_future_doc_field: 'https://files.example/future.pdf',
        live_url: 'https://outlet.example/published',
      },
    },
    {
      label: 'publisher_payout null',
      payload: {
        id: article.article_id,
        name: 'Publisher Story Null Payout',
        profile_id: PROFILE_ID,
        campaign_id: CAMPAIGN_ID,
        publisher_payout: null,
        draft_google_doc_url: docUrl,
        brief_file: { id: 'brief-1', file_url: 'https://files.example/brief.pdf' },
        files: [{ id: 'file-1', file_url: 'https://files.example/draft.docx' }],
        unknown_future_doc_field: 'https://files.example/future.pdf',
        live_url: 'javascript:alert(1)',
      },
    },
    {
      label: 'publisher_payout_article_count',
      payload: {
        id: article.article_id,
        name: 'Publisher Payout Count Story',
        profile_id: PROFILE_ID,
        campaign_id: CAMPAIGN_ID,
        publisher_payout_article_count: 3,
        staged_draft_google_doc_url: docUrl,
        brief_file: { id: 'brief-1', file_url: 'https://files.example/brief.pdf' },
        files: [{ id: 'file-1', file_url: 'https://files.example/draft.docx' }],
        unknown_future_doc_field: 'https://files.example/future.pdf',
        live_url: 'https://docs.google.com/document/d/abc/edit',
      },
    },
    {
      label: 'publisher live_article_check audience',
      payload: {
        id: article.article_id,
        name: 'Publisher Live Check Story',
        profile_id: PROFILE_ID,
        campaign_id: CAMPAIGN_ID,
        live_article_check: {
          status: 'needs_review',
          audience_messages: {
            publisher: { title: 'Backlink missing', body: 'Check the published article.' },
          },
          issues: [{ issue_type: 'missing_backlink', severity: 'error', title: 'Missing link' }],
        },
        brief_google_doc_url: docUrl,
        draft_google_doc_url: docUrl,
        google_doc_url: docUrl,
        brief_file: { id: 'brief-1', file_url: 'https://files.example/brief.pdf' },
        files: [{ id: 'file-1', file_url: 'https://files.example/draft.docx' }],
        unknown_future_doc_field: 'https://files.example/future.pdf',
        live_url: 'https://outlet.example/live',
      },
    },
  ];

  for (const testCase of publisherResponses) {
    await withStubbedFetch(
      call => {
        if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
          return jsonResponse({ id: 'team-pub', slug: article.team_slug, is_publisher: true });
        }
        return jsonResponse(testCase.payload);
      },
      async () => {
        const result = await tool.handler(article, extra);
        const data = result.structuredContent;
        assert.equal(
          data.article_page_url,
          `https://app.presscart.test/publisher/articles/${article.article_id}`,
          testCase.label
        );
        assert.equal('brief_google_doc_url' in data, false, testCase.label);
        assert.equal('draft_google_doc_url' in data, false, testCase.label);
        assert.equal('google_doc_url' in data, false, testCase.label);
        assert.equal('staged_brief_google_doc_url' in data, false, testCase.label);
        assert.equal('staged_draft_google_doc_url' in data, false, testCase.label);
        assert.equal('brief_file' in data, false, testCase.label);
        assert.equal('files' in data, false, testCase.label);
        assert.equal('file_attachments' in data, false, testCase.label);
        assert.equal('campaign_id' in data, false, testCase.label);
        assert.equal('profile_id' in data, false, testCase.label);
        assert.equal('unknown_future_doc_field' in data, false, testCase.label);
        assert.equal(
          data.live_url,
          testCase.payload.live_url.startsWith('https://outlet.example/')
            ? testCase.payload.live_url
            : null,
          testCase.label
        );
      }
    );
  }
});

test('get_article in publisher workspace without publisher_payout or live_article_check probes campaign ownership and falls back to publisher view on 403/404', async () => {
  const tool = getTool('get_article');
  for (const probeStatus of [403, 404]) {
    await withStubbedFetch(
      call => {
        if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
          return jsonResponse({ id: 'team-pub', slug: article.team_slug, is_publisher: true });
        }
        if (call.url.pathname === `/teams/${article.team_slug}/campaigns/${CAMPAIGN_ID}`) {
          return jsonResponse({ message: 'Not owned by this team' }, probeStatus);
        }
        return jsonResponse({
          id: article.article_id,
          name: 'Staff Publisher Workspace Story',
          status: { name: 'Pending Publishing', prefix: 'pending-publishing' },
          campaign_id: CAMPAIGN_ID,
          profile_id: PROFILE_ID,
          brief_file: { id: 'brief-1', file_url: 'https://files.example/brief.pdf' },
          files: [{ id: 'file-1', file_url: 'https://files.example/draft.docx' }],
          file_attachments: [{ id: 'att-1', file_url: 'https://files.example/att.docx' }],
          staged_brief_google_doc_url: docUrl,
          staged_draft_google_doc_url: docUrl,
          internal_editorial_blob: 'https://docs.google.com/document/d/leak/edit',
          order_item: {
            id: 'oi-1',
            brief_file: { id: 'nested-brief' },
            files: [{ id: 'nested-file' }],
            draft_google_doc_url: docUrl,
            document_source: 'google_doc',
            document_name: docUrl,
          },
          live_url: 'https://docs.google.com/document/d/abc/edit',
        });
      },
      async calls => {
        const result = await tool.handler(article, extra);
        assert.equal(calls.length, 3, `probeStatus=${probeStatus}`);
        assert.equal(
          calls.some(
            call => call.url.pathname === `/teams/${article.team_slug}/campaigns/${CAMPAIGN_ID}`
          ),
          true,
          `probeStatus=${probeStatus}`
        );
        const data = result.structuredContent;
        assert.equal(
          data.article_page_url,
          `https://app.presscart.test/publisher/articles/${article.article_id}`,
          `probeStatus=${probeStatus}`
        );
        assert.equal(data.live_url, null, `probeStatus=${probeStatus}`);
        assert.equal(data.name, 'Staff Publisher Workspace Story', `probeStatus=${probeStatus}`);
        assert.equal('campaign_id' in data, false, `probeStatus=${probeStatus}`);
        assert.equal('profile_id' in data, false, `probeStatus=${probeStatus}`);
        assert.equal('brief_file' in data, false, `probeStatus=${probeStatus}`);
        assert.equal('files' in data, false, `probeStatus=${probeStatus}`);
        assert.equal('file_attachments' in data, false, `probeStatus=${probeStatus}`);
        assert.equal('staged_brief_google_doc_url' in data, false, `probeStatus=${probeStatus}`);
        assert.equal('staged_draft_google_doc_url' in data, false, `probeStatus=${probeStatus}`);
        assert.equal('internal_editorial_blob' in data, false, `probeStatus=${probeStatus}`);
        assert.deepEqual(data.order_item, {
          id: 'oi-1',
          document_source: 'google_doc',
          document_name: null,
        });
      }
    );
  }
});

test('get_article resolves buyer view for dual-role publisher team that owns the campaign and strips files and Google Docs', async () => {
  const tool = getTool('get_article');
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-dual', slug: article.team_slug, is_publisher: true });
      }
      if (call.url.pathname === `/teams/${article.team_slug}/campaigns/${CAMPAIGN_ID}`) {
        return jsonResponse({ id: CAMPAIGN_ID, name: 'Own Campaign' });
      }
      return jsonResponse({
        id: article.article_id,
        name: 'Dual-Role Buyer Story',
        campaign_id: CAMPAIGN_ID,
        profile_id: PROFILE_ID,
        brief_file: { id: 'brief-1', file_url: 'https://files.example/brief.pdf' },
        files: [{ id: 'file-1', file_url: 'https://files.example/draft.docx' }],
        file_attachments: [{ id: 'att-1', file_url: 'https://files.example/att.docx' }],
        draft_google_doc_url: docUrl,
        staged_draft_google_doc_url: docUrl,
        live_url: 'https://example.com/article',
      });
    },
    async calls => {
      const result = await tool.handler(article, extra);
      assert.equal(calls.length, 3);
      assert.equal(
        calls.some(
          call => call.url.pathname === `/teams/${article.team_slug}/campaigns/${CAMPAIGN_ID}`
        ),
        true
      );
      const data = result.structuredContent;
      assert.equal(
        data.article_page_url,
        `https://app.presscart.test/${article.team_slug}/profiles/${PROFILE_ID}/campaigns/${CAMPAIGN_ID}/articles/${article.article_id}`
      );
      assert.equal(data.campaign_id, CAMPAIGN_ID);
      assert.equal(data.profile_id, PROFILE_ID);
      assert.equal(data.live_url, 'https://example.com/article');
      assert.equal('brief_file' in data, false);
      assert.equal('files' in data, false);
      assert.equal('file_attachments' in data, false);
      assert.equal('draft_google_doc_url' in data, false);
      assert.equal('staged_draft_google_doc_url' in data, false);
    }
  );
});

test('get_article fails closed with publisher allowlist and null article_page_url when campaign ownership probe returns 500', async () => {
  const tool = getTool('get_article');
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-pub', slug: article.team_slug, is_publisher: true });
      }
      if (call.url.pathname === `/teams/${article.team_slug}/campaigns/${CAMPAIGN_ID}`) {
        return jsonResponse({ message: 'internal campaign lookup failure' }, 500);
      }
      return jsonResponse({
        id: article.article_id,
        name: 'Probe Failure Story',
        campaign_id: CAMPAIGN_ID,
        profile_id: PROFILE_ID,
        brief_file: { id: 'brief-1' },
        files: [{ id: 'file-1' }],
        staged_draft_google_doc_url: docUrl,
        unknown_field: 'secret',
        live_url: 'https://example.com/article',
      });
    },
    async calls => {
      const result = await tool.handler(article, extra);
      assert.equal(calls.length, 3);
      const data = result.structuredContent;
      assert.equal(data.article_page_url, null);
      assert.equal(data.live_url, 'https://example.com/article');
      assert.equal('campaign_id' in data, false);
      assert.equal('profile_id' in data, false);
      assert.equal('brief_file' in data, false);
      assert.equal('files' in data, false);
      assert.equal('staged_draft_google_doc_url' in data, false);
      assert.equal('unknown_field' in data, false);
    }
  );
});

test('get_article, list_publisher_articles, and rename_article sanitize nested live_article_check.live_url while preserving legitimate URLs', async () => {
  const failedLiveCheck = {
    status: 'failed',
    live_url: 'https://docs.google.com/document/d/secret-doc-id/edit',
    audience_messages: { publisher: 'Submitted link is not on the outlet domain.' },
    issues: [{ code: 'OUTLET_MISMATCH', message: 'Wrong domain.' }],
  };
  const passedLiveCheck = {
    status: 'passed',
    live_url: 'https://example.com/article',
    audience_messages: { publisher: 'Live link verified.' },
    issues: [],
  };

  // get_article with failed Google Doc live_article_check.live_url
  const getToolRef = getTool('get_article');
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-pub', slug: article.team_slug, is_publisher: true });
      }
      return jsonResponse({
        id: article.article_id,
        name: 'Failed Live Check Story',
        live_url: null,
        live_article_check: failedLiveCheck,
      });
    },
    async () => {
      const result = await getToolRef.handler(article, extra);
      const liveCheck = result.structuredContent.live_article_check as Record<string, unknown>;
      assert.equal(liveCheck.live_url, null);
      assert.equal(liveCheck.status, 'failed');
      assert.deepEqual(liveCheck.issues, [{ code: 'OUTLET_MISMATCH', message: 'Wrong domain.' }]);
    }
  );

  // get_article with legitimate live_article_check.live_url
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-pub', slug: article.team_slug, is_publisher: true });
      }
      return jsonResponse({
        id: article.article_id,
        name: 'Passed Live Check Story',
        live_url: 'https://example.com/article',
        live_article_check: passedLiveCheck,
      });
    },
    async () => {
      const result = await getToolRef.handler(article, extra);
      const liveCheck = result.structuredContent.live_article_check as Record<string, unknown>;
      assert.equal(liveCheck.live_url, 'https://example.com/article');
    }
  );

  // list_publisher_articles with both failed Google Doc and legitimate live_article_check.live_url
  const listTool = getTool('list_publisher_articles');
  await withStubbedFetch(
    () =>
      jsonResponse({
        total_records: 2,
        records: [
          {
            id: article.article_id,
            title: 'Failed Check Row',
            live_article_check: failedLiveCheck,
          },
          {
            id: '7b2f4eb8-46db-4ef2-9c44-46b94a7049c7',
            title: 'Passed Check Row',
            live_article_check: passedLiveCheck,
          },
        ],
      }),
    async () => {
      const result = await listTool.handler({ team_slug: article.team_slug }, extra);
      const records = result.structuredContent.records as Array<Record<string, unknown>>;
      const failedRowCheck = records[0]?.live_article_check as Record<string, unknown>;
      const passedRowCheck = records[1]?.live_article_check as Record<string, unknown>;
      assert.equal(failedRowCheck.live_url, null);
      assert.equal(passedRowCheck.live_url, 'https://example.com/article');
    }
  );

  // rename_article with failed Google Doc live_article_check.live_url and legitimate live_article_check.live_url
  const renameTool = getTool('rename_article');
  await withStubbedFetch(
    () =>
      jsonResponse({
        id: article.article_id,
        name: 'Renamed Failed Check',
        live_article_check: failedLiveCheck,
      }),
    async () => {
      const result = await renameTool.handler({ ...article, name: 'Renamed Failed Check' }, extra);
      const liveCheck = result.structuredContent.live_article_check as Record<string, unknown>;
      assert.equal(liveCheck.live_url, null);
    }
  );

  await withStubbedFetch(
    () =>
      jsonResponse({
        id: article.article_id,
        name: 'Renamed Passed Check',
        live_article_check: passedLiveCheck,
      }),
    async () => {
      const result = await renameTool.handler({ ...article, name: 'Renamed Passed Check' }, extra);
      const liveCheck = result.structuredContent.live_article_check as Record<string, unknown>;
      assert.equal(liveCheck.live_url, 'https://example.com/article');
    }
  );
});

test('get_article fails closed when team lookup fails (403/500) and audience is ambiguous', async () => {
  const tool = getTool('get_article');
  for (const status of [403, 500]) {
    await withStubbedFetch(
      call => {
        if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
          return jsonResponse({ message: 'team lookup denied' }, status);
        }
        return jsonResponse({
          id: article.article_id,
          name: 'Ambiguous Audience Story',
          campaign_id: CAMPAIGN_ID,
          profile_id: PROFILE_ID,
          brief_file: { id: 'brief-1', file_url: 'https://files.example/brief.pdf' },
          files: [{ id: 'file-1', file_url: 'https://files.example/draft.docx' }],
          file_attachments: [{ id: 'att-1', file_url: 'https://files.example/att.docx' }],
          staged_draft_google_doc_url: docUrl,
          unknown_backend_field: 'secret-value',
          live_url: 'https://outlet.example/story',
        });
      },
      async () => {
        const result = await tool.handler(article, extra);
        const data = result.structuredContent;
        assert.equal(data.id, article.article_id);
        assert.equal(data.name, 'Ambiguous Audience Story');
        assert.equal(data.article_page_url, null, `status ${status} should not guess article_page_url`);
        assert.equal(data.live_url, 'https://outlet.example/story');
        assert.equal('campaign_id' in data, false, `status ${status}`);
        assert.equal('profile_id' in data, false, `status ${status}`);
        assert.equal('brief_file' in data, false, `status ${status}`);
        assert.equal('files' in data, false, `status ${status}`);
        assert.equal('file_attachments' in data, false, `status ${status}`);
        assert.equal('staged_draft_google_doc_url' in data, false, `status ${status}`);
        assert.equal('unknown_backend_field' in data, false, `status ${status}`);
      }
    );
  }
});

test('list_publisher_articles and rename_article strip nested doc URLs, brief_file/files/file_attachments, Google Docs live_url, and unknown fields', async () => {
  const listTool = getTool('list_publisher_articles');
  await withStubbedFetch(
    () =>
      jsonResponse({
        total_records: 1,
        records: [
          {
            id: article.article_id,
            title: 'Publisher Row',
            status: 'pending-publishing',
            publisher_payout: 300,
            campaign_id: CAMPAIGN_ID,
            profile_id: PROFILE_ID,
            brief_file: { id: 'b1' },
            files: [{ id: 'f1' }],
            file_attachments: [{ id: 'a1' }],
            staged_brief_google_doc_url: docUrl,
            staged_draft_google_doc_url: docUrl,
            unknown_document_blob: 'https://files.example/secret.pdf',
            order_item: {
              id: 'oi-1',
              draft_google_doc_url: docUrl,
              staged_draft_google_doc_url: docUrl,
              brief_file: { id: 'nested-b' },
              files: [{ id: 'nested-f' }],
              file_attachments: [{ id: 'nested-a' }],
              document_source: 'google_doc',
              document_name: docUrl,
            },
            live_url: 'https://docs.google.com/document/d/abc/edit',
          },
        ],
      }),
    async () => {
      const result = await listTool.handler({ team_slug: article.team_slug }, extra);
      const records = result.structuredContent.records as Array<Record<string, unknown>>;
      const row = records[0];
      assert.ok(row);
      assert.equal(row.id, article.article_id);
      assert.equal(row.title, 'Publisher Row');
      assert.equal(row.publisher_payout, 300);
      assert.equal(row.live_url, null);
      assert.equal(
        row.article_page_url,
        `https://app.presscart.test/publisher/articles/${article.article_id}`
      );
      for (const forbidden of [
        'campaign_id',
        'profile_id',
        'brief_file',
        'files',
        'file_attachments',
        'staged_brief_google_doc_url',
        'staged_draft_google_doc_url',
        'unknown_document_blob',
      ]) {
        assert.equal(forbidden in row, false, `list_publisher_articles leaked ${forbidden}`);
      }
      assert.deepEqual(row.order_item, {
        id: 'oi-1',
        document_source: 'google_doc',
        document_name: null,
      });
    }
  );

  const renameTool = getTool('rename_article');
  await withStubbedFetch(
    () =>
      jsonResponse({
        id: article.article_id,
        name: 'Buyer Renamed Without Payout',
        campaign_id: CAMPAIGN_ID,
        profile_id: PROFILE_ID,
        brief_file: { id: 'b1' },
        files: [{ id: 'f1' }],
        file_attachments: [{ id: 'a1' }],
        staged_brief_google_doc_url: docUrl,
        staged_draft_google_doc_url: docUrl,
        unknown_document_blob: 'https://files.example/secret.pdf',
        order_item: {
          id: 'oi-2',
          draft_google_doc_url: docUrl,
          staged_brief_google_doc_url: docUrl,
          brief_file: { id: 'nested-b' },
          files: [{ id: 'nested-f' }],
          file_attachments: [{ id: 'nested-a' }],
        },
        live_url: 'https://docs.google.com/document/d/abc/edit',
      }),
    async () => {
      const result = await renameTool.handler({ ...article, name: 'Buyer Renamed Without Payout' }, extra);
      const data = result.structuredContent;
      assert.equal(data.id, article.article_id);
      assert.equal(data.name, 'Buyer Renamed Without Payout');
      assert.equal(data.live_url, null);
      for (const forbidden of [
        'campaign_id',
        'profile_id',
        'brief_file',
        'files',
        'file_attachments',
        'staged_brief_google_doc_url',
        'staged_draft_google_doc_url',
        'unknown_document_blob',
      ]) {
        assert.equal(forbidden in data, false, `rename_article leaked ${forbidden}`);
      }
      assert.deepEqual(data.order_item, { id: 'oi-2' });
    }
  );
});

test('get_article_order_line_items fetches order line items, normalizes prices, and strips sensitive fields', async () => {
  const tool = getTool('get_article_order_line_items');
  assert.equal(tool.config.annotations.readOnlyHint, true);

  await withStubbedFetch(
    () =>
      jsonResponse({
        article_order_line_item: {
          id: '33333333-3333-4333-8333-333333333333',
          order_id: '44444444-4444-4444-8444-444444444444',
          product_id: '55555555-5555-4555-8555-555555555555',
          quantity: 1,
          price: 1500,
          is_add_on: false,
          linked_order_line_item_id: null,
          prices: [{ unit_amount: 1500, currency: 'usd', pricing_tier: 'basic' }],
          stripe_price_id: 'price_secret',
        },
        add_on_order_line_item: {
          id: '66666666-6666-4666-8666-666666666666',
          order_id: '44444444-4444-4444-8444-444444444444',
          product_id: '77777777-7777-4777-8777-777777777777',
          quantity: 1,
          price: 250,
          is_add_on: true,
          linked_order_line_item_id: '33333333-3333-4333-8333-333333333333',
          customer_email: 'buyer@example.com',
        },
      }),
    async calls => {
      const result = await tool.handler(article, extra);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(
        calls[0]?.url.pathname,
        `/teams/${article.team_slug}/articles/${article.article_id}/order-line-items`
      );

      const lineItem = result.structuredContent.article_order_line_item as Record<string, unknown>;
      const addOnItem = result.structuredContent.add_on_order_line_item as Record<string, unknown>;
      assert.equal('stripe_price_id' in lineItem, false);
      assert.equal('customer_email' in addOnItem, false);
      assert.deepEqual(lineItem.default_price, {
        price: 1500,
        display_price: '$1,500.00',
        currency: 'USD',
        pricing_tier: 'basic',
        is_default_price: true,
      });
    }
  );
});

test('rename_article sends only { name }, rejects invalid names, and sanitizes the response', async () => {
  const tool = getTool('rename_article');
  assert.equal(tool.config.annotations.readOnlyHint, false);

  // Input schema MUST NOT expose content_status_id or live_url.
  assert.equal('content_status_id' in tool.config.inputSchema, false);
  assert.equal('live_url' in tool.config.inputSchema, false);

  const schema = z.object(tool.config.inputSchema);
  assert.equal(schema.safeParse({ ...article, name: '' }).success, false);
  assert.equal(schema.safeParse({ ...article, name: '   ' }).success, false);
  assert.equal(schema.safeParse({ ...article, name: 'a'.repeat(501) }).success, false);
  assert.equal(schema.safeParse({ ...article, name: 'a'.repeat(500) }).success, true);

  const parsedInput = schema.parse({
    ...article,
    name: '  Updated Headline  ',
    content_status_id: '99999999-9999-4999-8999-999999999999',
    live_url: 'https://evil.example/publish',
  });

  await withStubbedFetch(
    () =>
      jsonResponse({
        id: article.article_id,
        name: 'Updated Headline',
        brief_google_doc_url: docUrl,
        draft_google_doc_url: docUrl,
        google_doc_url: docUrl,
        contact_email: 'editor@example.com',
        publisher_payout: 200,
        brief_file: { id: 'brief-1', file_url: 'https://files.example/brief.pdf' },
        files: [{ id: 'file-1', file_url: 'https://files.example/draft.docx' }],
        live_url: 'javascript:alert(1)',
      }),
    async calls => {
      const result = await tool.handler(parsedInput, extra);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'PUT');
      assert.equal(calls[0]?.url.pathname, `/teams/${article.team_slug}/articles/${article.article_id}`);
      assert.deepEqual(JSON.parse(String(calls[0]?.body)), { name: 'Updated Headline' });

      const data = result.structuredContent;
      assert.equal(data.name, 'Updated Headline');
      assert.equal('brief_google_doc_url' in data, false);
      assert.equal('draft_google_doc_url' in data, false);
      assert.equal('google_doc_url' in data, false);
      assert.equal('contact_email' in data, false);
      assert.equal('brief_file' in data, false);
      assert.equal('files' in data, false);
      assert.equal(data.live_url, null);
    }
  );
});

test('in-app-only article approval and publisher workflow tools are not registered', () => {
  const registeredNames = new Set<string>();
  registerArticleTools(
    {
      registerTool(name: string) {
        registeredNames.add(name);
      },
    } as never,
    {}
  );

  for (const forbidden of [
    'approve_article_brief',
    'approve_article_draft',
    'request_article_update',
    'publish_article',
    'reject_article',
  ]) {
    assert.equal(registeredNames.has(forbidden), false, `${forbidden} must not be registered`);
  }
});
