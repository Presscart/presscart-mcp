import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token';

const { registerCommentTools } = await import('./comments.js');

test('comments tools call the article-scoped comments API', async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const tools = registerTools();

    assert.equal(tools.has('get_comment'), false);
    assert.equal(tools.has('get_comments_count'), false);

    await tools.get('list_comments')?.handler(
      {
        article_id: '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7',
      },
      mcpExtra()
    );

    await tools.get('create_comment')?.handler(
      {
        article_id: '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7',
        comment_text: 'Looks good.',
      },
      mcpExtra()
    );

    await tools.get('archive_comment')?.handler(
      {
        article_id: '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7',
        comment_id: 'abc123',
      },
      mcpExtra()
    );

    assert.equal(calls[0]?.method, 'GET');
    assert.equal(
      new URL(calls[0].url).pathname,
      '/articles/6b2f4eb8-46db-4ef2-9c44-46b94a7049c7/comments'
    );
    assert.equal(new URL(calls[0].url).searchParams.get('slug'), null);
    assert.equal(new URL(calls[0].url).searchParams.get('filters[entity_type]'), null);

    assert.equal(calls[1]?.method, 'POST');
    assert.equal(
      new URL(calls[1].url).pathname,
      '/articles/6b2f4eb8-46db-4ef2-9c44-46b94a7049c7/comments'
    );
    assert.equal(new URL(calls[1].url).searchParams.get('slug'), null);
    assert.match(calls[1].body ?? '', /Looks good/);

    assert.equal(calls[2]?.method, 'DELETE');
    assert.equal(
      new URL(calls[2].url).pathname,
      '/articles/6b2f4eb8-46db-4ef2-9c44-46b94a7049c7/comments/abc123/archive'
    );
    assert.equal(new URL(calls[2].url).searchParams.get('slug'), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

type RegisteredTool = {
  config: { inputSchema: z.ZodRawShape };
  handler: (input: Record<string, unknown>, extra: unknown) => Promise<unknown>;
};

function registerTools() {
  const tools = new Map<string, RegisteredTool>();

  registerCommentTools(
    {
      registerTool(
        name: string,
        config: RegisteredTool['config'],
        handler: RegisteredTool['handler']
      ) {
        tools.set(name, { config, handler });
      },
    } as never,
    {}
  );

  return tools;
}

test('update_comment and archive_comment validate and percent-encode comment_id', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), method: init?.method });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const tools = registerTools();
    const articleId = '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7';

    for (const toolName of ['update_comment', 'archive_comment'] as const) {
      const tool = tools.get(toolName);
      assert.ok(tool);
      const schema = z.object(tool.config.inputSchema);

      for (const badId of ['../other', 'a/b', 'a\\b', 'a?x=1', 'a#h', 'a%2Fb', '..', '.', 'a b', 'a\nb']) {
        const payload =
          toolName === 'update_comment'
            ? { article_id: articleId, comment_id: badId, comment_text: 'hi' }
            : { article_id: articleId, comment_id: badId };
        assert.equal(schema.safeParse(payload).success, false, `${toolName} schema should reject ${JSON.stringify(badId)}`);
        await assert.rejects(() => tool.handler(payload, mcpExtra()), /Invalid comment_id/);
      }

      const loneSurrogatePayload =
        toolName === 'update_comment'
          ? { article_id: articleId, comment_id: 'bad\uD800id', comment_text: 'hi' }
          : { article_id: articleId, comment_id: 'bad\uD800id' };
      await assert.rejects(() => tool.handler(loneSurrogatePayload, mcpExtra()), /Invalid comment_id/);
    }

    assert.equal(calls.length, 0);

    await tools.get('update_comment')?.handler(
      { article_id: articleId, comment_id: '  comment:1  ', comment_text: 'Updated' },
      mcpExtra()
    );
    await tools.get('archive_comment')?.handler(
      { article_id: articleId, comment_id: '  comment:1  ' },
      mcpExtra()
    );

    assert.equal(
      new URL(calls[0].url).pathname,
      `/articles/${articleId}/comments/comment%3A1`
    );
    assert.equal(
      new URL(calls[1].url).pathname,
      `/articles/${articleId}/comments/comment%3A1/archive`
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('mark_comment_mentions_read rejects dangling entity fields alongside comment_ids', async () => {
  const calls: Array<{ url: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async input => {
    calls.push({ url: String(input) });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const tool = registerTools().get('mark_comment_mentions_read');
    assert.ok(tool);
    const id1 = '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7';
    const id2 = '0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f';

    for (const invalidInput of [
      { team_slug: 'acme' },
      { team_slug: 'acme', entity_type: 'article' },
      { team_slug: 'acme', entity_id: id2 },
      { team_slug: 'acme', comment_ids: [id1], entity_type: 'article' },
      { team_slug: 'acme', comment_ids: [id1], entity_id: id2 },
      { team_slug: 'acme', comment_ids: [id1], entity_type: 'article', entity_id: id2 },
    ]) {
      await assert.rejects(
        () => tool.handler(invalidInput, mcpExtra()),
        /Provide either comment_ids, or both entity_type and entity_id/
      );
    }
    assert.equal(calls.length, 0);

    await tool.handler({ team_slug: 'acme', comment_ids: [id1] }, mcpExtra());
    await tool.handler(
      { team_slug: 'acme', entity_type: 'article', entity_id: id2 },
      mcpExtra()
    );
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function mcpExtra() {
  return {
    authInfo: {
      token: 'mcp-access-token',
      extra: {
        source: 'mcp',
        oauth_grant_id: 'grant-1',
      },
    },
  };
}
