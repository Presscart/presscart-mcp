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
