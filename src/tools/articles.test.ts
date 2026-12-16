import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

import {
  connectInMemoryClient,
  readTextContent,
} from '../directory/mcp-client.fixtures.js';
import {
  getRegisteredTool,
  jsonResponse,
  oauthExtra,
  toolOutput,
  withStubbedFetch,
} from './tool-test.fixtures.js';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';

const { registerArticleTools } = await import('./articles.js');
const { PresscartApiError } = await import('../api.js');
const { createPresscartMcpServer } = await import('../server.js');

const article = { team_slug: 'example-team', article_id: '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7' };
const path = `/teams/example-team/articles/${article.article_id}/compliance-check`;
const docUrl = 'https://docs.google.com/document/d/private-draft/edit';
const extra = oauthExtra();

const getTool = (name: string) => getRegisteredTool(registerArticleTools, name);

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
  assert.match(tool.config.description, /request_compliance_check_review/);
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
    assert.match(tool.config.description, /request_compliance_check_review/);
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
        const result = await tool.handler(tool.config.inputSchema.parse(input), extra);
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
    const schema = getTool(name).config.inputSchema;
    assert.equal(schema.safeParse(article).success, true);
    assert.equal(schema.safeParse({ ...article, article_id: 'invalid' }).success, false);
  }
  const startSchema = getTool('start_article_compliance_check').config.inputSchema;
  assert.equal(startSchema.safeParse({ ...article, reason: 'publish' }).success, false);
});

test('request_compliance_check_review posts default empty issue_ids and note, trims explicit inputs, and sanitizes response', async () => {
  const tool = getTool('request_compliance_check_review');
  assert.equal(tool.config.annotations.readOnlyHint, false);
  assert.equal(tool.config.annotations.destructiveHint, false);
  assert.match(tool.config.description, /get_article_compliance_check first/i);
  assert.match(tool.config.description, /confirm/i);
  assert.match(tool.config.description, /PRESS_RELEASE_CHECK_NOT_REVIEWABLE/);
  assert.match(tool.config.description, /PRESS_RELEASE_REVIEW_ALREADY_WAITING/);
  assert.match(tool.config.description, /UNKNOWN_PRESS_RELEASE_ISSUES/);
  assert.match(tool.config.description, /claims\[\]\.id/);
  assert.match(tool.config.description, /claims\[\]\.issue_id/);
  const issueIdsDescription = tool.config.inputSchema.shape.issue_ids?.description ?? '';
  assert.match(issueIdsDescription, /claims\[\]\.id/);
  assert.match(issueIdsDescription, /claims\[\]\.issue_id/);
  assert.match(issueIdsDescription, /422 UNKNOWN_PRESS_RELEASE_ISSUES/);

  const schema = tool.config.inputSchema;
  const reviewPath = `${path}/review-requests`;
  const cleanView = {
    state: 'failed',
    review_request: {
      status: 'waiting',
      issue_ids: ['issue-1'],
      note: 'Please review claim citation',
    },
    document_source: 'google_doc',
    document_name: null,
  };

  await withStubbedFetch(
    () =>
      jsonResponse({
        ...cleanView,
        document_name: docUrl,
        google_doc_url: docUrl,
        draft_google_doc_url: docUrl,
        contact_email: 'reviewer@example.com',
        stripe_customer_id: 'cus_secret',
      }),
    async calls => {
      const defaultResult = await tool.handler(schema.parse(article), extra);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'POST');
      assert.equal(calls[0]?.url.pathname, reviewPath);
      assert.deepEqual(JSON.parse(String(calls[0]?.body)), { issue_ids: [], note: '' });
      assert.deepEqual(defaultResult.structuredContent, cleanView);
      assert.deepEqual(JSON.parse(defaultResult.content[0].text), cleanView);

      const explicitResult = await tool.handler(
        schema.parse({
          ...article,
          issue_ids: ['  issue-1  ', 'issue-2'],
          note: '  Please review claim citation  ',
        }),
        extra
      );
      assert.equal(calls.length, 2);
      assert.equal(calls[1]?.method, 'POST');
      assert.equal(calls[1]?.url.pathname, reviewPath);
      assert.deepEqual(JSON.parse(String(calls[1]?.body)), {
        issue_ids: ['issue-1', 'issue-2'],
        note: 'Please review claim citation',
      });
      assert.deepEqual(explicitResult.structuredContent, cleanView);
    }
  );
});

test('request_compliance_check_review enforces issue_ids count/length and note length limits', () => {
  const schema = getTool('request_compliance_check_review').config.inputSchema;

  assert.equal(schema.safeParse(article).success, true);
  assert.equal(schema.safeParse({ ...article, issue_ids: [], note: '' }).success, true);
  assert.equal(
    schema.safeParse({
      ...article,
      issue_ids: Array.from({ length: 20 }, (_, index) => `issue-${index + 1}`),
      note: 'a'.repeat(2000),
    }).success,
    true
  );
  assert.equal(
    schema.safeParse({ ...article, issue_ids: ['x'.repeat(64)] }).success,
    true
  );

  // >20 issue_ids
  assert.equal(
    schema.safeParse({
      ...article,
      issue_ids: Array.from({ length: 21 }, (_, index) => `issue-${index + 1}`),
    }).success,
    false
  );
  // issue_id >64 chars
  assert.equal(
    schema.safeParse({ ...article, issue_ids: ['x'.repeat(65)] }).success,
    false
  );
  // empty / whitespace issue_id
  assert.equal(schema.safeParse({ ...article, issue_ids: [''] }).success, false);
  assert.equal(schema.safeParse({ ...article, issue_ids: ['   '] }).success, false);
  // note >2000 chars
  assert.equal(
    schema.safeParse({ ...article, note: 'a'.repeat(2001) }).success,
    false
  );
  // null bytes in note or issue_ids
  assert.equal(schema.safeParse({ ...article, note: '\u0000' }).success, false);
  assert.equal(schema.safeParse({ ...article, note: 'Please review\u0000claim' }).success, false);
  assert.equal(schema.safeParse({ ...article, issue_ids: ['\u0000'] }).success, false);
  assert.equal(schema.safeParse({ ...article, issue_ids: ['issue\u00001'] }).success, false);
  // invalid article_id
  assert.equal(
    schema.safeParse({ ...article, article_id: 'not-a-uuid' }).success,
    false
  );
});

test('compliance check tools redact embedded/percent-encoded Google Docs URLs and strip file objects in both content and structuredContent', async () => {
  const encodedDocUrl = 'https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2Fsecret-encoded%2Fedit';
  const rawPayload = {
    state: 'failed',
    document_source: 'file',
    document_name: `Draft from ${docUrl} and ${encodedDocUrl}`,
    draft_file: { id: 'df-1', file_url: 'https://files.example/draft.docx' },
    brief_file: { id: 'bf-1', file_url: 'https://files.example/brief.pdf' },
    files: [{ id: 'f-1', file_url: 'https://files.example/att.docx' }],
    review_request: {
      status: 'waiting',
      issue_ids: ['issue-1'],
      note: `See ${docUrl} and https://example.com/open?url=${encodedDocUrl}`,
    },
    findings: [
      {
        id: 'issue-1',
        summary: `Source link ${docUrl} failed verification`,
        detail: `Encoded reference https://docs%2Egoogle%2Ecom/document/d/secret-dots`,
      },
    ],
    comment: {
      id: 'comment-1',
      body: `Escalated with ${docUrl}`,
    },
  };

  const expectedSanitized = {
    state: 'failed',
    document_source: 'file',
    document_name: 'Draft from [redacted] and [redacted]',
    review_request: {
      status: 'waiting',
      issue_ids: ['issue-1'],
      note: 'See [redacted] and [redacted]',
    },
    findings: [
      {
        id: 'issue-1',
        summary: 'Source link [redacted] failed verification',
        detail: 'Encoded reference [redacted]',
      },
    ],
    comment: {
      id: 'comment-1',
      body: 'Escalated with [redacted]',
    },
  };

  for (const name of ['request_compliance_check_review', 'get_article_compliance_check'] as const) {
    const tool = getTool(name);
    await withStubbedFetch(
      () => jsonResponse(rawPayload),
      async () => {
        const result = await tool.handler(article, extra);
        const output = toolOutput(result);
        assert.deepEqual(output, expectedSanitized, name);
        assert.deepEqual(JSON.parse(result.content[0]?.text ?? 'null'), expectedSanitized, name);
        assert.deepEqual(result.structuredContent, expectedSanitized, name);

        for (const serialized of [
          (result.content[0]?.text ?? '').toLowerCase(),
          JSON.stringify(result.structuredContent).toLowerCase(),
        ]) {
          assert.equal(serialized.includes('docs.google.com'), false, `${name}: leaked docs.google.com`);
          assert.equal(serialized.includes('docs%2egoogle%2ecom'), false, `${name}: leaked encoded host`);
          assert.equal(serialized.includes('private-draft'), false, `${name}: leaked raw doc id`);
          assert.equal(serialized.includes('secret-encoded'), false, `${name}: leaked encoded doc id`);
          assert.equal(serialized.includes('secret-dots'), false, `${name}: leaked dotted doc id`);
          assert.equal(serialized.includes('draft_file'), false, `${name}: leaked draft_file`);
          assert.equal(serialized.includes('brief_file'), false, `${name}: leaked brief_file`);
          assert.equal(serialized.includes('"files"'), false, `${name}: leaked files`);
        }
      }
    );
  }
});

test('request_compliance_check_review surfaces 422 UNKNOWN_PRESS_RELEASE_ISSUES and 409 review codes cleanly through MCP callTool', async () => {
  const cases = [
    {
      status: 422,
      code: 'UNKNOWN_PRESS_RELEASE_ISSUES',
      hostileMessage: 'SQL error sk_live_secret_422 on table compliance_issues',
      extraMatch: /get_article_compliance_check/,
    },
    {
      status: 409,
      code: 'PRESS_RELEASE_CHECK_NOT_REVIEWABLE',
      hostileMessage: 'Internal state dump sk_live_secret_409_not_reviewable',
    },
    {
      status: 409,
      code: 'PRESS_RELEASE_REVIEW_ALREADY_WAITING',
      hostileMessage: 'Internal state dump sk_live_secret_409_waiting',
    },
  ];

  const server = createPresscartMcpServer({
    getSessionAuthInfo: () => extra.authInfo,
  });
  const { client, close } = await connectInMemoryClient(server);

  try {
    for (const testCase of cases) {
      await withStubbedFetch(
        () =>
          jsonResponse(
            {
              code: testCase.code,
              message: testCase.hostileMessage,
              meta: { internal_secret: 'must_not_leak' },
            },
            testCase.status
          ),
        async calls => {
          const result = await client.callTool({
            name: 'request_compliance_check_review',
            arguments: {
              ...article,
              issue_ids: ['issue-1'],
              note: 'Please review',
            },
          });

          assert.equal(calls.length, 1);
          assert.equal(calls[0]?.method, 'POST');
          assert.equal(calls[0]?.url.pathname, `${path}/review-requests`);
          assert.equal(result.isError, true, testCase.code);

          const text = readTextContent(result);
          assert.match(text, new RegExp(`code ${testCase.code}`), testCase.code);
          if (testCase.extraMatch) {
            assert.match(text, testCase.extraMatch, testCase.code);
          }
          assert.equal(text.includes('sk_live_'), false, `${testCase.code} leaked secret`);
          assert.equal(text.includes('must_not_leak'), false, `${testCase.code} leaked meta`);
          assert.equal(text.includes('Internal state dump'), false, `${testCase.code} leaked upstream message`);
        }
      );
    }
  } finally {
    await close();
  }
});

test('compliance check tools and submit_article describe advisory findings and preserve actual refusals', () => {
  for (const name of ['get_article_compliance_check', 'start_article_compliance_check'] as const) {
    const { description } = getTool(name).config;
    assert.match(description, /advisory/i, name);
    assert.match(description, /do not block submit_article/i, name);
    assert.match(description, /409 COMPLIANCE_CHECK_RUNNING/, name);
    assert.match(description, /409 NO_DRAFT_DOCUMENT/, name);
    assert.match(description, /403 for a Presscart-written draft or insufficient access/, name);
    assert.match(description, /400.*missing title/i, name);
    assert.match(description, /429/, name);
    assert.match(description, /next_allowed_at/, name);
    assert.doesNotMatch(description, /COMPLIANCE_CHECK_NOT_CLIENT_DOCUMENT/, name);
    assert.doesNotMatch(description, /must pass before submit_article/i, name);
  }

  const { description } = getTool('submit_article').config;
  assert.match(description, /confirm/i);
  assert.match(description, /compliance check/i);
  assert.match(description, /get_article_compliance_check/);
  assert.match(description, /needs-compliance-fixes/);
  assert.match(description, /replace_article_file/);
  assert.match(description, /advisory/i);
  assert.match(description, /do not block pending-publishing/i);
  assert.match(description, /409 COMPLIANCE_CHECK_RUNNING/);
  assert.match(description, /403 for a Presscart-written draft or insufficient access/);
  assert.match(description, /429/);
  assert.match(description, /read next_allowed_at with get_article_compliance_check/i);
  assert.doesNotMatch(description, /COMPLIANCE_CHECK_NOT_CLIENT_DOCUMENT/);
  assert.doesNotMatch(
    description,
    /COMPLIANCE_CHECK_REQUIRED|COMPLIANCE_CHECK_FAILED|COMPLIANCE_CHECK_NEEDS_FIXES|PRESS_RELEASE_RECHECK_REQUIRED/
  );
  assert.doesNotMatch(description, /Until a client-written draft passes/i);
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
      const records = toolOutput(result).records as Array<Record<string, unknown>>;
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
      const records = toolOutput(result).records as Array<Record<string, unknown>>;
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

      const data = toolOutput(result);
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
      const data = toolOutput(result);
      assert.equal(data.article_page_url, null);
      assert.equal(data.live_url, null);
      assert.equal(data.campaign_id, CAMPAIGN_ID);
      assert.equal('draft_google_doc_url' in data, false);
      assert.equal('brief_file' in data, false);
      assert.equal('files' in data, false);
      assert.equal('file_attachments' in data, false);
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
        const data = toolOutput(result);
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

test('get_article honors explicit backend audience=publisher and audience=client with zero campaign probes', async () => {
  const tool = getTool('get_article');

  // Explicit audience: 'publisher' short-circuits without probing /campaigns even when campaign_id is present.
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-dual', slug: article.team_slug, is_publisher: true });
      }
      if (call.url.pathname.includes('/campaigns/')) {
        throw new Error(`Unexpected campaign probe: ${call.url.pathname}`);
      }
      return jsonResponse({
        id: article.article_id,
        audience: 'publisher',
        name: 'Explicit Publisher Audience Story',
        campaign_id: CAMPAIGN_ID,
        profile_id: PROFILE_ID,
        brief_file: { id: 'brief-1' },
        files: [{ id: 'file-1' }],
        draft_google_doc_url: docUrl,
        unknown_field: 'secret',
        live_url: 'https://outlet.example/publisher-story',
      });
    },
    async calls => {
      const result = await tool.handler(article, extra);
      assert.equal(calls.length, 2);
      assert.equal(
        calls.some(call => call.url.pathname.includes('/campaigns/')),
        false
      );
      const data = toolOutput(result);
      assert.equal(
        data.article_page_url,
        `https://app.presscart.test/publisher/articles/${article.article_id}`
      );
      assert.equal(data.live_url, 'https://outlet.example/publisher-story');
      assert.equal('campaign_id' in data, false);
      assert.equal('profile_id' in data, false);
      assert.equal('audience' in data, false);
      assert.equal('brief_file' in data, false);
      assert.equal('files' in data, false);
      assert.equal('draft_google_doc_url' in data, false);
      assert.equal('unknown_field' in data, false);
    }
  );

  // Explicit audience: 'client' short-circuits to buyer view with zero campaign probes even on a publisher team.
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-dual', slug: article.team_slug, is_publisher: true });
      }
      if (call.url.pathname.includes('/campaigns/')) {
        throw new Error(`Unexpected campaign probe: ${call.url.pathname}`);
      }
      return jsonResponse({
        id: article.article_id,
        audience: 'client',
        name: 'Explicit Client Audience Story',
        campaign_id: CAMPAIGN_ID,
        profile_id: PROFILE_ID,
        brief_file: { id: 'brief-1' },
        files: [{ id: 'file-1' }],
        draft_google_doc_url: docUrl,
        unknown_field: 'secret',
        live_url: 'https://outlet.example/client-story',
      });
    },
    async calls => {
      const result = await tool.handler(article, extra);
      assert.equal(calls.length, 2);
      assert.equal(
        calls.some(call => call.url.pathname.includes('/campaigns/')),
        false
      );
      const data = toolOutput(result);
      assert.equal(
        data.article_page_url,
        `https://app.presscart.test/${article.team_slug}/profiles/${PROFILE_ID}/campaigns/${CAMPAIGN_ID}/articles/${article.article_id}`
      );
      assert.equal(data.campaign_id, CAMPAIGN_ID);
      assert.equal(data.profile_id, PROFILE_ID);
      assert.equal(data.live_url, 'https://outlet.example/client-story');
      assert.equal('audience' in data, false);
      assert.equal('brief_file' in data, false);
      assert.equal('files' in data, false);
      assert.equal('draft_google_doc_url' in data, false);
      assert.equal('unknown_field' in data, false);
    }
  );
});

// Fallback when backend has not yet returned explicit `audience`: 404 resolves publisher view,
// while 403 from assertTeamProfileAccess (or missing campaigns.read) fails closed to 'ambiguous'
// (article_page_url: null) until the backend returns `audience`.
test('get_article in publisher workspace without audience, publisher_payout, or live_article_check probes campaign ownership and resolves publisher view only on 404 (403 fails closed to ambiguous)', async () => {
  const tool = getTool('get_article');
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-pub', slug: article.team_slug, is_publisher: true });
      }
      if (call.url.pathname === `/teams/${article.team_slug}/campaigns/${CAMPAIGN_ID}`) {
        return jsonResponse({ message: 'Not owned by this team' }, 404);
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
      assert.equal(calls.length, 3);
      assert.equal(
        calls.some(
          call => call.url.pathname === `/teams/${article.team_slug}/campaigns/${CAMPAIGN_ID}`
        ),
        true
      );
      const data = toolOutput(result);
      assert.equal(
        data.article_page_url,
        `https://app.presscart.test/publisher/articles/${article.article_id}`
      );
      assert.equal(data.live_url, null);
      assert.equal(data.name, 'Staff Publisher Workspace Story');
      assert.equal('campaign_id' in data, false);
      assert.equal('profile_id' in data, false);
      assert.equal('brief_file' in data, false);
      assert.equal('files' in data, false);
      assert.equal('file_attachments' in data, false);
      assert.equal('staged_brief_google_doc_url' in data, false);
      assert.equal('staged_draft_google_doc_url' in data, false);
      assert.equal('internal_editorial_blob' in data, false);
      assert.deepEqual(data.order_item, {
        id: 'oi-1',
        document_source: 'google_doc',
        document_name: null,
      });
    }
  );
});

test('get_article fails closed to ambiguous (publisher allowlist and null article_page_url) when campaign ownership probe returns 403 (from assertTeamProfileAccess or missing campaigns.read) until backend returns audience', async () => {
  const tool = getTool('get_article');
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-dual', slug: article.team_slug, is_publisher: true });
      }
      if (call.url.pathname === `/teams/${article.team_slug}/campaigns/${CAMPAIGN_ID}`) {
        return jsonResponse({ message: 'Missing campaigns.read permission' }, 403);
      }
      return jsonResponse({
        id: article.article_id,
        name: 'Buyer Missing Campaigns Read Story',
        campaign_id: CAMPAIGN_ID,
        profile_id: PROFILE_ID,
        brief_file: { id: 'brief-1', file_url: 'https://files.example/brief.pdf' },
        files: [{ id: 'file-1', file_url: 'https://files.example/draft.docx' }],
        file_attachments: [{ id: 'att-1', file_url: 'https://files.example/att.docx' }],
        draft_google_doc_url: docUrl,
        staged_draft_google_doc_url: docUrl,
        unknown_field: 'secret',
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
      const data = toolOutput(result);
      assert.equal(data.article_page_url, null);
      assert.equal(data.live_url, 'https://example.com/article');
      assert.equal('campaign_id' in data, false);
      assert.equal('profile_id' in data, false);
      assert.equal('brief_file' in data, false);
      assert.equal('files' in data, false);
      assert.equal('file_attachments' in data, false);
      assert.equal('draft_google_doc_url' in data, false);
      assert.equal('staged_draft_google_doc_url' in data, false);
      assert.equal('unknown_field' in data, false);
    }
  );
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
      const data = toolOutput(result);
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
      const data = toolOutput(result);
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

test('get_article, list_publisher_articles, and rename_article omit live_article_check.live_url on both failed and passed checks while preserving verified top-level live_url', async () => {
  const failedGoogleDocCheck = {
    status: 'failed',
    live_url: 'https://docs.google.com/document/d/secret-doc-id/edit',
    audience_messages: { publisher: 'Submitted link is not on the outlet domain.' },
    issues: [
      {
        issue_type: 'published_url_outlet_mismatch',
        severity: 'critical',
        title: 'Wrong domain.',
      },
    ],
  };
  const failedSignedDraftCheck = {
    status: 'failed',
    live_url: 'https://d12345.cloudfront.net/drafts/private-draft.docx?Signature=signed-secret&Policy=abc',
    audience_messages: { publisher: 'Submitted link is not on the outlet domain.' },
    issues: [
      {
        issue_type: 'published_url_outlet_mismatch',
        severity: 'critical',
        title: 'Wrong domain.',
      },
    ],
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
        live_article_check: failedGoogleDocCheck,
      });
    },
    async () => {
      const result = await getToolRef.handler(article, extra);
      const liveCheck = toolOutput(result).live_article_check as Record<string, unknown>;
      assert.equal('live_url' in liveCheck, false);
      assert.equal(liveCheck.status, 'failed');
      assert.deepEqual(liveCheck.issues, [
        {
          issue_type: 'published_url_outlet_mismatch',
          severity: 'critical',
          title: 'Wrong domain.',
        },
      ]);
      assert.equal(JSON.stringify(result).includes('secret-doc-id'), false);
    }
  );

  // get_article with failed signed CloudFront/S3 draft URL in live_article_check.live_url
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-pub', slug: article.team_slug, is_publisher: true });
      }
      return jsonResponse({
        id: article.article_id,
        name: 'Failed Signed Draft Check Story',
        live_url: null,
        live_article_check: failedSignedDraftCheck,
      });
    },
    async () => {
      const result = await getToolRef.handler(article, extra);
      const liveCheck = toolOutput(result).live_article_check as Record<string, unknown>;
      assert.equal('live_url' in liveCheck, false);
      assert.equal(JSON.stringify(result).includes('cloudfront.net'), false);
      assert.equal(JSON.stringify(result).includes('signed-secret'), false);
    }
  );

  // get_article with passed check still omits live_article_check.live_url while keeping top-level live_url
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
      const data = toolOutput(result);
      const liveCheck = data.live_article_check as Record<string, unknown>;
      assert.equal('live_url' in liveCheck, false);
      assert.equal(data.live_url, 'https://example.com/article');
    }
  );

  // list_publisher_articles with both failed and passed live_article_check.live_url
  const listTool = getTool('list_publisher_articles');
  await withStubbedFetch(
    () =>
      jsonResponse({
        total_records: 2,
        records: [
          {
            id: article.article_id,
            title: 'Failed Check Row',
            live_article_check: failedSignedDraftCheck,
          },
          {
            id: '7b2f4eb8-46db-4ef2-9c44-46b94a7049c7',
            title: 'Passed Check Row',
            live_url: 'https://example.com/article',
            live_article_check: passedLiveCheck,
          },
        ],
      }),
    async () => {
      const result = await listTool.handler({ team_slug: article.team_slug }, extra);
      const records = toolOutput(result).records as Array<Record<string, unknown>>;
      const failedRowCheck = records[0]?.live_article_check as Record<string, unknown>;
      const passedRowCheck = records[1]?.live_article_check as Record<string, unknown>;
      assert.equal('live_url' in failedRowCheck, false);
      assert.equal('live_url' in passedRowCheck, false);
      assert.equal(records[1]?.live_url, 'https://example.com/article');
      assert.equal(JSON.stringify(result).includes('signed-secret'), false);
    }
  );

  // rename_article omits live_article_check.live_url on both failed and passed checks
  const renameTool = getTool('rename_article');
  await withStubbedFetch(
    () =>
      jsonResponse({
        id: article.article_id,
        name: 'Renamed Failed Check',
        live_article_check: failedSignedDraftCheck,
      }),
    async () => {
      const result = await renameTool.handler({ ...article, name: 'Renamed Failed Check' }, extra);
      const liveCheck = toolOutput(result).live_article_check as Record<string, unknown>;
      assert.equal('live_url' in liveCheck, false);
      assert.equal(JSON.stringify(result).includes('signed-secret'), false);
    }
  );

  await withStubbedFetch(
    () =>
      jsonResponse({
        id: article.article_id,
        name: 'Renamed Passed Check',
        live_url: 'https://example.com/article',
        live_article_check: passedLiveCheck,
      }),
    async () => {
      const result = await renameTool.handler({ ...article, name: 'Renamed Passed Check' }, extra);
      const data = toolOutput(result);
      const liveCheck = data.live_article_check as Record<string, unknown>;
      assert.equal('live_url' in liveCheck, false);
      assert.equal(data.live_url, 'https://example.com/article');
    }
  );
});

test('get_article, list_publisher_articles, and rename_article project live_article_check.issues onto safe fields and scrub Google Docs URLs everywhere in live_article_check', async () => {
  const outletMismatchLiveCheck = {
    id: 'check-1',
    status: 'failed',
    live_url: 'https://docs.google.com/document/d/secret-doc/edit',
    content_source: 'http',
    started_at: '2026-01-01T00:00:00.000Z',
    completed_at: '2026-01-01T00:01:00.000Z',
    error_message: 'Failed fetching https://docs.google.com/document/d/secret-doc/edit',
    initiated_by_id: 'internal-admin-user-1',
    metadata: {
      outlet_website_url: 'https://example.com',
      submitted_url: 'https://docs.google.com/document/d/secret-doc/edit',
    },
    unknown_check_field: 'https://docs.google.com/document/d/secret-doc/edit',
    audience_messages: { publisher: 'Submitted link does not match.' },
    issues: [
      {
        issue_type: 'published_url_outlet_mismatch',
        severity: 'critical',
        title: 'Published URL does not match outlet website',
        description:
          'Submitted https://docs.google.com/document/d/secret-doc/edit instead of outlet domain.',
        location: null,
        suggestion: 'Submit a live URL that starts with https://example.com.',
        original_text: 'https://docs.google.com/document/d/secret-doc/edit',
        char_position: null,
        metadata: {
          outlet_website_url: 'https://example.com',
          live_url: 'https://docs.google.com/document/d/secret-doc/edit',
        },
        unknown_issue_field: 'should-be-dropped',
      },
    ],
  };

  function assertSafeOutletMismatchCheck(result: unknown, liveCheck: Record<string, unknown>, label: string) {
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('docs.google.com'), false, `${label}: must not leak docs.google.com`);
    assert.equal(serialized.includes('secret-doc'), false, `${label}: must not leak secret-doc`);
    assert.equal(liveCheck.id, 'check-1', label);
    assert.equal(liveCheck.status, 'failed', label);
    assert.equal('live_url' in liveCheck, false, `${label}: live_article_check.live_url must be dropped`);
    assert.equal(liveCheck.content_source, 'http', label);
    assert.equal(liveCheck.started_at, '2026-01-01T00:00:00.000Z', label);
    assert.equal(liveCheck.completed_at, '2026-01-01T00:01:00.000Z', label);
    assert.deepEqual(liveCheck.audience_messages, { publisher: 'Submitted link does not match.' }, label);
    assert.equal('metadata' in liveCheck, false, `${label}: live_article_check.metadata must be dropped`);
    assert.equal('error_message' in liveCheck, false, `${label}: error_message must be dropped`);
    assert.equal('initiated_by_id' in liveCheck, false, `${label}: initiated_by_id must be dropped`);
    assert.equal('unknown_check_field' in liveCheck, false, `${label}: unknown check field must be dropped`);

    const issues = liveCheck.issues as Array<Record<string, unknown>>;
    assert.equal(issues.length, 1, label);
    const issue = issues[0];
    assert.ok(issue, label);
    assert.equal(issue.issue_type, 'published_url_outlet_mismatch', label);
    assert.equal(issue.severity, 'critical', label);
    assert.equal(issue.title, 'Published URL does not match outlet website', label);
    assert.equal(issue.description, 'Submitted [redacted] instead of outlet domain.', label);
    assert.equal(issue.location, null, label);
    assert.equal(issue.suggestion, 'Submit a live URL that starts with https://example.com.', label);
    assert.equal('original_text' in issue, false, `${label}: original_text must be dropped`);
    assert.equal('metadata' in issue, false, `${label}: issue.metadata must be dropped`);
    assert.equal('char_position' in issue, false, `${label}: char_position must be dropped`);
    assert.equal('unknown_issue_field' in issue, false, `${label}: unknown issue field must be dropped`);
  }

  // get_article
  const getToolRef = getTool('get_article');
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-pub', slug: article.team_slug, is_publisher: true });
      }
      return jsonResponse({
        id: article.article_id,
        name: 'Outlet Mismatch Story',
        live_url: 'https://docs.google.com/document/d/secret-doc/edit',
        live_article_check: outletMismatchLiveCheck,
      });
    },
    async () => {
      const result = await getToolRef.handler(article, extra);
      const liveCheck = toolOutput(result).live_article_check as Record<string, unknown>;
      assertSafeOutletMismatchCheck(result, liveCheck, 'get_article');
    }
  );

  // list_publisher_articles
  const listTool = getTool('list_publisher_articles');
  await withStubbedFetch(
    () =>
      jsonResponse({
        total_records: 1,
        records: [
          {
            id: article.article_id,
            title: 'Outlet Mismatch Row',
            live_url: 'https://docs.google.com/document/d/secret-doc/edit',
            live_article_check: outletMismatchLiveCheck,
          },
        ],
      }),
    async () => {
      const result = await listTool.handler({ team_slug: article.team_slug }, extra);
      const records = toolOutput(result).records as Array<Record<string, unknown>>;
      const liveCheck = records[0]?.live_article_check as Record<string, unknown>;
      assertSafeOutletMismatchCheck(result, liveCheck, 'list_publisher_articles');
    }
  );

  // rename_article
  const renameTool = getTool('rename_article');
  await withStubbedFetch(
    () =>
      jsonResponse({
        id: article.article_id,
        name: 'Renamed Outlet Mismatch Story',
        live_url: 'https://docs.google.com/document/d/secret-doc/edit',
        live_article_check: outletMismatchLiveCheck,
      }),
    async () => {
      const result = await renameTool.handler(
        { ...article, name: 'Renamed Outlet Mismatch Story' },
        extra
      );
      const liveCheck = toolOutput(result).live_article_check as Record<string, unknown>;
      assertSafeOutletMismatchCheck(result, liveCheck, 'rename_article');
    }
  );

  // Defense-in-depth: scrub docs.google.com across title, description, location, suggestion, and audience_messages
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-pub', slug: article.team_slug, is_publisher: true });
      }
      return jsonResponse({
        id: article.article_id,
        name: 'Nested Google Docs Strings Story',
        live_article_check: {
          id: 'check-2',
          status: 'failed',
          summary: 'Found docs.google.com/document/d/secret-doc/edit in submission',
          audience_messages: {
            publisher: {
              summary: 'Link //sub.docs.google.com:443/document/d/secret-doc/edit is not live.',
              next_step: 'Replace https://docs.google.com/document/d/secret-doc/edit with live URL.',
            },
          },
          issues: [
            {
              id: 'issue-1',
              issue_type: 'published_url_outlet_mismatch',
              severity: 'critical',
              title: 'Rejected https://docs.google.com/document/d/secret-doc/edit',
              description: 'Saw http://docs.google.com/document/d/secret-doc/edit',
              location: 'Header link docs.google.com/document/d/secret-doc/edit',
              suggestion: 'Do not use //docs.google.com/document/d/secret-doc/edit as live URL',
            },
          ],
        },
      });
    },
    async () => {
      const result = await getToolRef.handler(article, extra);
      const serialized = JSON.stringify(result);
      assert.equal(serialized.includes('docs.google.com'), false);
      assert.equal(serialized.includes('secret-doc'), false);
      const liveCheck = toolOutput(result).live_article_check as Record<string, unknown>;
      assert.equal(liveCheck.summary, 'Found [redacted] in submission');
      assert.deepEqual(liveCheck.audience_messages, {
        publisher: {
          summary: 'Link [redacted] is not live.',
          next_step: 'Replace [redacted] with live URL.',
        },
      });
      assert.deepEqual(liveCheck.issues, [
        {
          id: 'issue-1',
          issue_type: 'published_url_outlet_mismatch',
          severity: 'critical',
          title: 'Rejected [redacted]',
          description: 'Saw [redacted]',
          location: 'Header link [redacted]',
          suggestion: 'Do not use [redacted] as live URL',
        },
      ]);
    }
  );
});

test('get_article (publisher, ambiguous, buyer), list_publisher_articles, and rename_article redact Google Docs URLs embedded in description, name, and addon.description', async () => {
  const embeddedPayload = {
    id: article.article_id,
    name: 'Headline with https://docs.google.com/document/d/secret-name-doc/edit inside',
    title: 'Title referencing docs.google.com/document/d/secret-title-doc/view',
    description:
      'Draft notes at https://docs.google.com/document/d/secret-desc-doc/edit and //sub.docs.google.com/document/d/secret-sub-doc/edit for review.',
    addon: {
      id: 'addon-1',
      name: 'Editorial Add-on',
      description: 'Review brief at https://docs.google.com/document/d/secret-addon-doc/edit first.',
    },
    addons: [
      {
        id: 'addon-2',
        description: 'Extra link http://docs.google.com/document/d/secret-addons-doc/edit here.',
      },
    ],
    campaign_id: CAMPAIGN_ID,
    profile_id: PROFILE_ID,
    live_url: 'https://outlet.example/published-story',
  };

  function assertScrubbedArticleFields(
    result: unknown,
    record: Record<string, unknown>,
    label: string
  ) {
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('docs.google.com'), false, `${label}: leaked docs.google.com`);
    assert.equal(serialized.includes('secret-'), false, `${label}: leaked secret doc id`);
    assert.equal(record.name, 'Headline with [redacted] inside', label);
    assert.equal(record.title, 'Title referencing [redacted]', label);
    assert.equal(record.description, 'Draft notes at [redacted] and [redacted] for review.', label);
    assert.deepEqual(
      record.addon,
      {
        id: 'addon-1',
        name: 'Editorial Add-on',
        description: 'Review brief at [redacted] first.',
      },
      label
    );
    assert.deepEqual(
      record.addons,
      [{ id: 'addon-2', description: 'Extra link [redacted] here.' }],
      label
    );
    assert.equal(record.live_url, 'https://outlet.example/published-story', label);
  }

  const getToolRef = getTool('get_article');

  // get_article — publisher view
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-pub', slug: article.team_slug, is_publisher: true });
      }
      return jsonResponse({ ...embeddedPayload, audience: 'publisher' });
    },
    async () => {
      const result = await getToolRef.handler(article, extra);
      const data = toolOutput(result);
      assertScrubbedArticleFields(result, data, 'get_article publisher');
      assert.equal(
        data.article_page_url,
        `https://app.presscart.test/publisher/articles/${article.article_id}`
      );
      assert.equal('campaign_id' in data, false);
      assert.equal('profile_id' in data, false);
    }
  );

  // get_article — ambiguous view (campaign probe returns 403 without explicit audience)
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-dual', slug: article.team_slug, is_publisher: true });
      }
      if (call.url.pathname === `/teams/${article.team_slug}/campaigns/${CAMPAIGN_ID}`) {
        return jsonResponse({ message: 'Forbidden' }, 403);
      }
      return jsonResponse(embeddedPayload);
    },
    async () => {
      const result = await getToolRef.handler(article, extra);
      const data = toolOutput(result);
      assertScrubbedArticleFields(result, data, 'get_article ambiguous');
      assert.equal(data.article_page_url, null);
      assert.equal('campaign_id' in data, false);
      assert.equal('profile_id' in data, false);
    }
  );

  // get_article — buyer view
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-buyer', slug: article.team_slug, is_publisher: false });
      }
      return jsonResponse(embeddedPayload);
    },
    async () => {
      const result = await getToolRef.handler(article, extra);
      const data = toolOutput(result);
      assertScrubbedArticleFields(result, data, 'get_article buyer');
      assert.equal(
        data.article_page_url,
        `https://app.presscart.test/${article.team_slug}/profiles/${PROFILE_ID}/campaigns/${CAMPAIGN_ID}/articles/${article.article_id}`
      );
      assert.equal(data.campaign_id, CAMPAIGN_ID);
      assert.equal(data.profile_id, PROFILE_ID);
    }
  );

  // list_publisher_articles
  const listTool = getTool('list_publisher_articles');
  await withStubbedFetch(
    () => jsonResponse({ total_records: 1, records: [embeddedPayload] }),
    async () => {
      const result = await listTool.handler({ team_slug: article.team_slug }, extra);
      const records = toolOutput(result).records as Array<Record<string, unknown>>;
      const row = records[0];
      assert.ok(row);
      assertScrubbedArticleFields(result, row, 'list_publisher_articles');
      assert.equal(
        row.article_page_url,
        `https://app.presscart.test/publisher/articles/${article.article_id}`
      );
    }
  );

  // rename_article
  const renameTool = getTool('rename_article');
  await withStubbedFetch(
    () => jsonResponse(embeddedPayload),
    async () => {
      const result = await renameTool.handler({ ...article, name: 'Clean Title' }, extra);
      assertScrubbedArticleFields(result, toolOutput(result), 'rename_article');
    }
  );
});

test('get_article (publisher and ambiguous views) redacts percent-encoded Google Docs URLs in description without leaking host or doc id', async () => {
  const getToolRef = getTool('get_article');
  const encodedPayload = {
    id: article.article_id,
    name: 'Encoded Link Story',
    description:
      '100% ready: see https://example.com/open?url=https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2Fsecret-single and https://docs%2Egoogle%2Ecom/document/d/secret-dots (save 50% at https://example.com/sale%20now)',
    campaign_id: CAMPAIGN_ID,
    profile_id: PROFILE_ID,
    live_url: 'https://outlet.example/published-story',
  };
  const expectedDescription =
    '100% ready: see [redacted] and [redacted] (save 50% at https://example.com/sale%20now)';

  // Publisher view (explicit audience: 'publisher')
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-pub', slug: article.team_slug, is_publisher: true });
      }
      return jsonResponse({ ...encodedPayload, audience: 'publisher' });
    },
    async () => {
      const result = await getToolRef.handler(article, extra);
      const serialized = JSON.stringify(result).toLowerCase();
      assert.equal(serialized.includes('docs.google.com'), false);
      assert.equal(serialized.includes('docs%2egoogle%2ecom'), false);
      assert.equal(serialized.includes('secret'), false);
      assert.equal(toolOutput(result).description, expectedDescription);
    }
  );

  // Ambiguous view (campaign ownership probe returns 403 without explicit audience)
  await withStubbedFetch(
    call => {
      if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
        return jsonResponse({ id: 'team-dual', slug: article.team_slug, is_publisher: true });
      }
      if (call.url.pathname === `/teams/${article.team_slug}/campaigns/${CAMPAIGN_ID}`) {
        return jsonResponse({ message: 'Forbidden' }, 403);
      }
      return jsonResponse(encodedPayload);
    },
    async () => {
      const result = await getToolRef.handler(article, extra);
      const serialized = JSON.stringify(result).toLowerCase();
      assert.equal(serialized.includes('docs.google.com'), false);
      assert.equal(serialized.includes('docs%2egoogle%2ecom'), false);
      assert.equal(serialized.includes('secret'), false);
      const data = toolOutput(result);
      assert.equal(data.article_page_url, null);
      assert.equal(data.description, expectedDescription);
    }
  );
});

test('list_publisher_articles preserves effective_at, outlet_logo, includes, and comments while stripping files, Google Docs URLs, and unknown fields', async () => {
  const listTool = getTool('list_publisher_articles');
  await withStubbedFetch(
    () =>
      jsonResponse({
        total_records: 1,
        records: [
          {
            id: article.article_id,
            name: 'Publisher List Story',
            status: 'pending-publishing',
            effective_at: '2026-04-15T12:00:00.000Z',
            updated_at: '2026-04-16T08:30:00.000Z',
            expected_completion_date_title: 'Apr 20, 2026',
            outlet_name: 'Example Times',
            outlet_logo: 'https://cdn.example.com/logos/example-times.png',
            product_name: 'Sponsored Feature',
            includes: ['2 dofollow backlinks', '1 editorial image'],
            comments: [
              {
                id: 'comment-1',
                body: 'Please verify canonical tag.',
                author_email: 'private@example.com',
              },
            ],
            file_attachments: [{ id: 'fa-1', file_url: 'https://files.example/att.docx' }],
            brief_file: { id: 'brief-1', file_url: 'https://files.example/brief.pdf' },
            files: [{ id: 'file-1', file_url: 'https://files.example/draft.docx' }],
            brief_google_doc_url: docUrl,
            draft_google_doc_url: docUrl,
            google_doc_url: docUrl,
            staged_brief_google_doc_url: docUrl,
            staged_draft_google_doc_url: docUrl,
            live_url: 'https://docs.google.com/document/d/secret-doc/edit',
            unknown_extra_field: 'drop-me',
          },
        ],
      }),
    async () => {
      const result = await listTool.handler({ team_slug: article.team_slug }, extra);
      const records = toolOutput(result).records as Array<Record<string, unknown>>;
      const row = records[0];
      assert.ok(row);
      assert.equal(row.effective_at, '2026-04-15T12:00:00.000Z');
      assert.equal(row.outlet_logo, 'https://cdn.example.com/logos/example-times.png');
      assert.deepEqual(row.includes, ['2 dofollow backlinks', '1 editorial image']);
      assert.deepEqual(row.comments, [{ id: 'comment-1', body: 'Please verify canonical tag.' }]);
      assert.equal(row.live_url, null);
      assert.equal(
        row.article_page_url,
        `https://app.presscart.test/publisher/articles/${article.article_id}`
      );
      for (const forbidden of [
        'file_attachments',
        'brief_file',
        'files',
        'brief_google_doc_url',
        'draft_google_doc_url',
        'google_doc_url',
        'staged_brief_google_doc_url',
        'staged_draft_google_doc_url',
        'unknown_extra_field',
      ]) {
        assert.equal(forbidden in row, false, `list_publisher_articles leaked ${forbidden}`);
      }
      const serialized = JSON.stringify(result);
      assert.equal(serialized.includes('docs.google.com'), false);
      assert.equal(serialized.includes('secret-doc'), false);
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
        const data = toolOutput(result);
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
      const records = toolOutput(result).records as Array<Record<string, unknown>>;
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
      const data = toolOutput(result);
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

test('get_article nullifies query-wrapped and percent-encoded Google Docs live_url and strips nested draft/staged file keys', async () => {
  const getToolRef = getTool('get_article');
  for (const wrappedUrl of [
    'https://example.com/open?url=https://docs.google.com/document/d/secret-doc/edit',
    'https://example.com/open?url=https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2Fsecret-doc%2Fedit',
  ]) {
    await withStubbedFetch(
      call => {
        if (call.url.pathname === `/teams/slug/${article.team_slug}`) {
          return jsonResponse({ id: 'team-buyer', slug: article.team_slug, is_publisher: false });
        }
        return jsonResponse({
          id: article.article_id,
          name: 'Wrapped Live URL Story',
          campaign_id: CAMPAIGN_ID,
          profile_id: PROFILE_ID,
          live_url: wrappedUrl,
          order_item: {
            id: 'oi-nested',
            draft_file: { id: 'df-1', file_url: 'https://files.example/draft.docx' },
            staged_brief_file: { id: 'sbf-1', file_url: 'https://files.example/staged-brief.pdf' },
            staged_draft_file: { id: 'sdf-1', file_url: 'https://files.example/staged-draft.docx' },
            draftFile: { id: 'df-2' },
            stagedBriefFile: { id: 'sbf-2' },
            stagedDraftFile: { id: 'sdf-2' },
          },
        });
      },
      async () => {
        const result = await getToolRef.handler(article, extra);
        const data = toolOutput(result);
        assert.equal(data.live_url, null, `should reject wrapped live_url: ${wrappedUrl}`);
        assert.deepEqual(data.order_item, { id: 'oi-nested' });
        assert.equal(JSON.stringify(result).includes('secret-doc'), false);
      }
    );
  }
});

test('get_article_order_line_items fetches order line items, normalizes prices, and strips sensitive, file, and Google Docs fields', async () => {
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
          draft_google_doc_url: docUrl,
          staged_draft_google_doc_url: docUrl,
          draft_file: { id: 'df-1', file_url: 'https://files.example/draft.docx' },
          staged_brief_file: { id: 'sbf-1', file_url: 'https://files.example/staged-brief.pdf' },
          staged_draft_file: { id: 'sdf-1', file_url: 'https://files.example/staged-draft.docx' },
          notes: `Draft is at ${docUrl}`,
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
          brief_google_doc_url: docUrl,
          brief_file: { id: 'bf-1', file_url: 'https://files.example/brief.pdf' },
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

      const data = toolOutput(result);
      const lineItem = data.article_order_line_item as Record<string, unknown>;
      const addOnItem = data.add_on_order_line_item as Record<string, unknown>;
      assert.equal('stripe_price_id' in lineItem, false);
      assert.equal('draft_google_doc_url' in lineItem, false);
      assert.equal('staged_draft_google_doc_url' in lineItem, false);
      assert.equal('draft_file' in lineItem, false);
      assert.equal('staged_brief_file' in lineItem, false);
      assert.equal('staged_draft_file' in lineItem, false);
      assert.equal(lineItem.notes, 'Draft is at [redacted]');
      assert.equal('customer_email' in addOnItem, false);
      assert.equal('brief_google_doc_url' in addOnItem, false);
      assert.equal('brief_file' in addOnItem, false);
      assert.equal(JSON.stringify(result).includes('docs.google.com'), false);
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
  assert.equal('content_status_id' in tool.config.inputSchema.shape, false);
  assert.equal('live_url' in tool.config.inputSchema.shape, false);

  const schema = tool.config.inputSchema;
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

      const data = toolOutput(result);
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
