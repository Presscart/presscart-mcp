import test from 'node:test';
import assert from 'node:assert/strict';

import { PresscartApiClient, PresscartApiError } from './api.js';

test('times out stalled upstream API requests', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = ((_input, init) => {
    const signal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      const keepAlive = setTimeout(() => {}, 1_000);
      const rejectWithAbortReason = () => {
        clearTimeout(keepAlive);
        reject(signal?.reason);
      };

      if (signal?.aborted) {
        rejectWithAbortReason();
        return;
      }

      signal?.addEventListener('abort', rejectWithAbortReason, { once: true });
    });
  }) as typeof fetch;

  const client = new PresscartApiClient('https://api.presscart.test', 'token', 5);

  await assert.rejects(
    () => client.get('/slow'),
    error => error instanceof PresscartApiError && error.status === 504
  );
});

test('does not force JSON content type for multipart form requests', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let capturedHeaders: unknown;
  let capturedBody: unknown;

  globalThis.fetch = ((_input, init) => {
    capturedHeaders = init?.headers;
    capturedBody = init?.body;
    return Promise.resolve(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
  }) as typeof fetch;

  const client = new PresscartApiClient('https://api.presscart.test', 'token', 5);
  const formData = new FormData();
  formData.append('files', new File([Buffer.from('pdf')], 'brief.pdf', { type: 'application/pdf' }));

  await client.postForm('/files/upload', formData);

  assert.ok(capturedBody instanceof FormData);
  assert.equal((capturedHeaders as Record<string, string>)['Content-Type'], undefined);
});

test('sends MCP delegated auth with internal bearer token and grant id', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let capturedHeaders: unknown;

  globalThis.fetch = ((_input, init) => {
    capturedHeaders = init?.headers;
    return Promise.resolve(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
  }) as typeof fetch;

  const client = new PresscartApiClient(
    'https://api.presscart.test',
    {
      bearerToken: 'internal-token',
      oauthGrantId: 'grant-1',
    },
    5
  );

  await client.get('/teams');

  assert.equal(
    (capturedHeaders as Record<string, string>).Authorization,
    'Bearer internal-token'
  );
  assert.equal(
    (capturedHeaders as Record<string, string>)['x-presscart-oauth-grant-id'],
    'grant-1'
  );
});

async function rejectedApiError(t: { after: (fn: () => void) => void }, status: number, body: unknown) {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    )) as typeof fetch;

  const client = new PresscartApiClient('https://api.presscart.test', 'token', 1_000);
  const error = await client.post('/teams/acme/products/listings', {}).catch((caught: unknown) => caught);
  assert.ok(error instanceof PresscartApiError);
  return error;
}

test('includes the API 400 message and code so the agent can fix the request', async t => {
  const error = await rejectedApiError(t, 400, {
    name: 'BadRequestError',
    message: 'Order items must be covered exactly once',
    code: 'EXACT_COVER',
  });

  assert.match(error.message, /400/);
  assert.match(error.message, /Order items must be covered exactly once/);
  assert.match(error.message, /code EXACT_COVER/);
});

test('includes a 409 DUPLICATE_CREDIT_ORDER code and meta so the agent can reuse the order', async t => {
  const error = await rejectedApiError(t, 409, {
    name: 'ConflictError',
    message:
      'This cart was already ordered and paid with Team Credits in the last 10 minutes (order PC12345678). Nothing was charged again. Check that order instead of retrying.',
    code: 'DUPLICATE_CREDIT_ORDER',
    meta: {
      order_id: '0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f',
      reference_number: 'NXT0D6VV',
    },
  });

  assert.match(error.message, /409/);
  assert.match(error.message, /code DUPLICATE_CREDIT_ORDER/);
  assert.match(error.message, /order_id 0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f/);
  assert.match(error.message, /reference_number NXT0D6VV/);
  assert.doesNotMatch(error.message, /already ordered and paid with Team Credits/);
});

test('keeps unsafe 409 meta and secrets out of the error message', async t => {
  const error = await rejectedApiError(t, 409, {
    name: 'ConflictError',
    message: 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaabbb.ccc',
    code: 'DUPLICATE_CREDIT_ORDER',
    meta: {
      order_id: 'not-a-uuid',
      reference_number: 'NXT0D6VV',
      token: 'sk_test_leak',
    },
  });

  assert.match(error.message, /409/);
  assert.match(error.message, /code DUPLICATE_CREDIT_ORDER/);
  assert.match(error.message, /reference_number NXT0D6VV/);
  assert.doesNotMatch(error.message, /not-a-uuid/);
  assert.doesNotMatch(error.message, /sk_test_leak/);
  assert.doesNotMatch(error.message, /Bearer/i);
});

test('rejects a Stripe-like reference_number on a 409', async t => {
  const error = await rejectedApiError(t, 409, {
    name: 'ConflictError',
    message: 'Duplicate credit order',
    code: 'DUPLICATE_CREDIT_ORDER',
    meta: {
      order_id: '0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f',
      reference_number: 'sk_test_leakvalue',
    },
  });

  assert.match(error.message, /409/);
  assert.match(error.message, /code DUPLICATE_CREDIT_ORDER/);
  assert.match(error.message, /order_id 0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f/);
  assert.doesNotMatch(error.message, /reference_number/);
  assert.doesNotMatch(error.message, /sk_test_/);
  assert.doesNotMatch(error.message, /leakvalue/);
});

test('keeps a hostile 409 message and invalid fields out of the tool error', async t => {
  const error = await rejectedApiError(t, 409, {
    name: 'ConflictError',
    message:
      "Query failed: SELECT * FROM access.api_keys WHERE token='whsec_live_abc' STACK: at fulfill (/var/app/checkout.ts:104) See http://10.0.0.8:5432/admin ENV DATABASE_URL=postgres-internal",
    code: 'DUPLICATE_CREDIT_ORDER',
    meta: {
      order_id: '0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f',
      reference_number: 'NXT0D6VV',
    },
    issues: [
      { path: ['SELECT * FROM access.api_keys'], message: 'http://10.0.0.8:5432/admin' },
      { path: ['DATABASE_URL'], message: 'postgres-internal' },
    ],
  });

  assert.match(error.message, /409/);
  assert.match(error.message, /code DUPLICATE_CREDIT_ORDER/);
  assert.match(error.message, /order_id 0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f/);
  assert.match(error.message, /reference_number NXT0D6VV/);
  assert.doesNotMatch(error.message, /SELECT/);
  assert.doesNotMatch(error.message, /access\.api_keys/);
  assert.doesNotMatch(error.message, /whsec_live/);
  assert.doesNotMatch(error.message, /\/var\/app\/checkout\.ts/);
  assert.doesNotMatch(error.message, /10\.0\.0\.8/);
  assert.doesNotMatch(error.message, /5432/);
  assert.doesNotMatch(error.message, /DATABASE_URL/);
  assert.doesNotMatch(error.message, /postgres-internal/);
  assert.doesNotMatch(error.message, /invalid fields/);
});

test('reads a 400 message and issues from a nested error object', async t => {
  const error = await rejectedApiError(t, 400, {
    success: false,
    error: {
      message: 'Validation failed',
      issues: [{ path: ['campaign_id'], message: 'Required' }],
    },
  });

  assert.match(error.message, /Validation failed/);
  assert.match(error.message, /invalid fields: campaign_id/);
});

test('keeps secrets and headers out of a 400 error message', async t => {
  const error = await rejectedApiError(t, 400, {
    name: 'BadRequestError',
    message: 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaabbb.ccc',
  });

  assert.match(error.message, /400/);
  assert.doesNotMatch(error.message, /Bearer/i);
  assert.doesNotMatch(error.message, /eyJ/);
});

test('caps a long 400 error message', async t => {
  const error = await rejectedApiError(t, 400, {
    name: 'BadRequestError',
    message: `Please fix this request. ${'x'.repeat(400)}`,
  });

  assert.ok(error.message.length <= 'Presscart API request failed: 400 Bad Request: '.length + 300);
  assert.match(error.message, /Please fix this request/);
  assert.match(error.message, /\.\.\.$/);
});

test('names the invalid fields when the API rejects the request body', async t => {
  const error = await rejectedApiError(t, 400, {
    success: false,
    error: {
      name: 'ZodError',
      issues: [
        { code: 'invalid_type', path: ['min_delivery_days'], message: 'Required' },
        { code: 'invalid_type', path: ['max_delivery_days'], message: 'Required' },
      ],
    },
  });

  assert.match(error.message, /invalid fields: min_delivery_days, max_delivery_days/);
});

test('keeps API server error details out of the error message', async t => {
  const error = await rejectedApiError(t, 500, { name: 'Error', message: 'database password leaked' });

  assert.doesNotMatch(error.message, /database password/);
});

test('keeps authorization failure details out of the error message', async t => {
  const error = await rejectedApiError(t, 403, {
    success: false,
    error: { issues: [{ path: ['secret_sentinel'], message: 'Required' }] },
  });

  assert.doesNotMatch(error.message, /secret_sentinel/);
});

test('skips malformed validation issues and odd field names', async t => {
  const malformed = Array.from({ length: 5 }, () => ({ code: 'custom' }));
  const error = await rejectedApiError(t, 400, {
    success: false,
    error: {
      issues: [
        null,
        'bad',
        ...malformed,
        { path: 'not-a-list' },
        { path: ['<script>value with spaces'] },
        { path: ['example_links', 0, 'url'], message: 'Invalid url' },
      ],
    },
  });

  assert.equal(error.status, 400);
  assert.match(error.message, /invalid fields: example_links\.0\.url$/);
});

test('lists at most five invalid fields once each', async t => {
  const issues = ['a', 'a', 'b', 'c', 'd', 'e', 'f'].map(field => ({ path: [field], message: 'Required' }));
  const error = await rejectedApiError(t, 400, { success: false, error: { issues } });

  assert.match(error.message, /invalid fields: a, b, c, d, e$/);
});

test('refuses requests whose resolved origin escapes the configured base origin', async t => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = (() => {
    fetchCalled = true;
    return Promise.resolve(new Response('{}', { status: 200 }));
  }) as typeof fetch;

  const client = new PresscartApiClient('https://api.presscart.test', 'secret-token', 1_000);

  for (const hostilePath of [
    '//evil.example/steal',
    'https://evil.example/steal',
    'http://api.presscart.test/teams',
  ]) {
    await assert.rejects(
      () => client.get(hostilePath),
      /outside configured base origin/
    );
  }

  assert.equal(fetchCalled, false);
});

test('maps body-read timeouts inside response.text() to 504 PresscartApiError', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = (() =>
    Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    } as unknown as Response)) as typeof fetch;

  const client = new PresscartApiClient('https://api.presscart.test', 'token', 100);
  await assert.rejects(
    () => client.get('/slow-body'),
    error => error instanceof PresscartApiError && error.status === 504
  );
});

test('redacts expanded token, SaaS key, DB URI, and query-secret patterns from 400 errors', async t => {
  const secretMessages = [
    'Invalid token eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'Rejected pc_live_987654 token',
    'Key rk_live_abc123 invalid',
    'Key pk_test_xyz789 invalid',
    'Webhook whsec_abc123 failed',
    'Supabase sb_secret_abc_123 denied',
    'Token sbp_abcdef123456 rejected',
    'Key sk-abcdefghijklmnop1234 invalid',
    'Failed connecting to mysql://user:pass@db.internal/app',
    'Failed connecting to mongodb+srv://user:pass@cluster.internal/app',
    'Failed connecting to redis://:pass@cache.internal:6379',
    'Failed connecting to amqps://user:pass@mq.internal/vhost',
    'Bad client_secret=supersecret',
    'Bad access_token: tok123',
    'Bad refresh_token=rtok123',
    'Bad passwd=hunter2',
    'Signed URL failed X-Amz-Signature=deadbeef',
    'Fetch failed https://s3.example/doc?token=secret123',
    'Fetch failed https://s3.example/doc?a=1&signature=secret123',
    'Fetch failed https://s3.example/doc?refresh_token=rtok123',
    'PostHog key phc_abc123456 rejected',
    'PostHog personal key phx_abc123456 rejected',
    'PostHog secret phs_abc123456 rejected',
    'Authorization: Basic dXNlcjpwYXNz',
    'Upstream Basic dXNlcjpwYXNz== denied',
    'Failed connecting to https://alice:pass123@api.example.com/v1',
    'Failed connecting to http://user:pass@internal.test/health',
    'Missing x-presscart-oauth-grant-id header',
  ];

  for (const message of secretMessages) {
    const error = await rejectedApiError(t, 400, { name: 'BadRequestError', message });
    assert.equal(error.message, 'Presscart API request failed: 400 Bad Request', `leaked: ${message}`);
  }

  for (const safeMessage of [
    'Basic plan is not available for this outlet',
    'Invalid webhook URL https://example.com/hook?status=active',
  ]) {
    const error = await rejectedApiError(t, 400, { name: 'BadRequestError', message: safeMessage });
    assert.equal(error.message, `Presscart API request failed: 400 Bad Request: ${safeMessage}`);
  }
});

for (const status of [307, 308]) {
  test(`does not follow ${status} redirects and does not leak the Location header`, async t => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = originalFetch;
    });

    let capturedRedirect: RequestInit['redirect'];
    let fetchCount = 0;

    globalThis.fetch = ((_input, init) => {
      fetchCount += 1;
      capturedRedirect = init?.redirect;
      return Promise.resolve(
        new Response(null, {
          status,
          headers: {
            Location: 'https://evil.example/steal?token=super_secret_redirect_token',
          },
        })
      );
    }) as typeof fetch;

    const client = new PresscartApiClient('https://api.presscart.test', 'secret-token', 1_000);
    await assert.rejects(
      () => client.get('/teams'),
      (error: unknown) => {
        assert.ok(error instanceof PresscartApiError);
        assert.equal(error.status, status);
        assert.equal(error.body, null);
        assert.equal(error.message, 'Presscart API returned an unexpected redirect');
        assert.equal(error.message.includes('evil.example'), false);
        assert.equal(error.message.includes('super_secret_redirect_token'), false);
        return true;
      }
    );

    assert.equal(fetchCount, 1);
    assert.equal(capturedRedirect, 'manual');
  });
}

test('forwards validated Idempotency-Key header on post without disturbing auth headers', async () => {
  const originalFetch = globalThis.fetch;
  const captured: Array<Record<string, string>> = [];

  globalThis.fetch = ((_input, init) => {
    captured.push((init?.headers ?? {}) as Record<string, string>);
    return Promise.resolve(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
  }) as typeof fetch;

  try {
    const client = new PresscartApiClient(
      'https://api.presscart.test',
      { bearerToken: 'internal-token', oauthGrantId: 'grant-1' },
      1_000
    );

    const maxLenKey = 'k'.repeat(255);
    await client.post('/teams/acme/orders/checkout', { profile_id: 'p1' }, undefined, {
      headers: { 'Idempotency-Key': maxLenKey },
    });
    await client.post('/teams/acme/orders/checkout', { profile_id: 'p1' }, undefined, {
      headers: { 'idempotency-key': '!~azAZ09-_.:/' },
    });
    await client.post('/teams/acme/orders/checkout', { profile_id: 'p1' }, undefined, {
      headers: { 'Idempotency-Key': undefined },
    });

    assert.equal(captured.length, 3);
    assert.equal(captured[0]['Idempotency-Key'], maxLenKey);
    assert.equal(captured[0].Authorization, 'Bearer internal-token');
    assert.equal(captured[0]['x-presscart-oauth-grant-id'], 'grant-1');
    assert.equal(captured[0]['Content-Type'], 'application/json');
    assert.equal(captured[0].Accept, 'application/json');

    assert.equal(captured[1]['Idempotency-Key'], '!~azAZ09-_.:/');
    assert.equal('idempotency-key' in captured[1], false);

    assert.equal('Idempotency-Key' in captured[2], false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('rejects invalid Idempotency-Key values and duplicate casing before calling fetch', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;

  globalThis.fetch = (() => {
    fetchCalled = true;
    return Promise.resolve(new Response('{}', { status: 200 }));
  }) as typeof fetch;

  try {
    const client = new PresscartApiClient('https://api.presscart.test', 'token', 1_000);
    const invalidKeys = [
      '',
      ' ',
      'has space',
      'key\r\nX-Injected: bad',
      'key\nnewline',
      'key\ttab',
      'key\x00null',
      'key\x7fdel',
      'café',
      'a'.repeat(256),
    ];

    for (const badKey of invalidKeys) {
      await assert.rejects(
        () =>
          client.post('/teams/acme/orders/checkout', {}, undefined, {
            headers: { 'Idempotency-Key': badKey },
          }),
        /Invalid Idempotency-Key header/
      );
    }

    await assert.rejects(
      () =>
        client.post('/teams/acme/orders/checkout', {}, undefined, {
          headers: { 'Idempotency-Key': 'key-1', 'idempotency-key': 'key-2' },
        }),
      /Duplicate Idempotency-Key header/
    );

    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('refuses attempts to override auth, content-type, accept, or arbitrary custom headers', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;

  globalThis.fetch = (() => {
    fetchCalled = true;
    return Promise.resolve(new Response('{}', { status: 200 }));
  }) as typeof fetch;

  try {
    const client = new PresscartApiClient(
      'https://api.presscart.test',
      { bearerToken: 'real-token', oauthGrantId: 'real-grant' },
      1_000
    );

    const blockedHeaders: Array<Record<string, string>> = [
      { Authorization: 'Bearer evil' },
      { authorization: 'Bearer evil' },
      { 'X-Presscart-API-Token': 'pc_live_evil' },
      { 'x-presscart-oauth-grant-id': 'grant-evil' },
      { 'Content-Type': 'text/plain' },
      { Accept: 'text/html' },
      { 'X-Custom-Header': 'smuggled' },
      { 'Idempotency-Key': 'valid-key', Authorization: 'Bearer evil' },
    ];

    for (const headers of blockedHeaders) {
      await assert.rejects(
        () => client.post('/teams/acme/orders/checkout', {}, undefined, { headers }),
        /disallowed Presscart API request header/
      );
    }

    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('surfaces 402 INSUFFICIENT_CREDIT_BALANCE with safe finite numeric meta only', async t => {
  const error = await rejectedApiError(t, 402, {
    code: 'INSUFFICIENT_CREDIT_BALANCE',
    message: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig postgres://user:pass@db/app',
    meta: {
      required: 500,
      available: 200.5,
      shortfall: 299.5,
      secret_url: 'https://internal.test/credits?token=supersecret',
      email: 'billing@example.com',
    },
    issues: [{ path: ['secret_field'], message: 'bad' }],
  });

  assert.equal(error.status, 402);
  assert.match(error.message, /code INSUFFICIENT_CREDIT_BALANCE/);
  assert.match(error.message, /required 500, available 200\.5, shortfall 299\.5/);
  assert.doesNotMatch(error.message, /Bearer|eyJ|postgres|supersecret|billing@example\.com|secret_field/);
});

test('strips unsafe or non-finite 402 meta values and ignores non-allowlisted 402 codes', async t => {
  const unsafeMetaError = await rejectedApiError(t, 402, {
    code: 'INSUFFICIENT_CREDIT_BALANCE',
    meta: {
      required: 'https://evil.example/pay?token=secret123',
      available: 'sk_live_secretvalue',
      shortfall: null,
    },
  });

  assert.match(unsafeMetaError.message, /code INSUFFICIENT_CREDIT_BALANCE$/);
  assert.doesNotMatch(unsafeMetaError.message, /evil\.example|secret123|sk_live_/);

  const other402Error = await rejectedApiError(t, 402, {
    code: 'CARD_DECLINED_INTERNAL',
    message: 'Stripe decline detail sk_live_secretvalue',
    meta: { required: 100, available: 0, shortfall: 100 },
  });

  assert.equal(other402Error.message, 'Presscart API request failed: 402 Payment Required');
  assert.doesNotMatch(other402Error.message, /CARD_DECLINED_INTERNAL|Stripe|required/);
});

test('surfaces 409 idempotency_key_in_flight with retry hint and strips raw meta and secrets', async t => {
  const error = await rejectedApiError(t, 409, {
    code: 'idempotency_key_in_flight',
    message: 'SQL error Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.aa.bb',
    meta: {
      order_id: '0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f',
      reference_number: 'NXT0D6VV',
      token: 'sk_test_leak',
    },
    issues: [{ path: ['secret_col'] }],
  });

  assert.equal(error.status, 409);
  assert.match(error.message, /code idempotency_key_in_flight/);
  assert.match(error.message, /retry with the same key/i);
  assert.doesNotMatch(error.message, /0f9f6c55|NXT0D6VV|sk_test_leak|Bearer|SQL|secret_col/);
});

test('surfaces only allowlisted 422 responses and never passes through arbitrary backend 422 messages', async t => {
  const reusedError = await rejectedApiError(t, 422, {
    code: 'idempotency_key_reused',
    message: 'Payload hash mismatch with secret sk_live_abc123',
    meta: { payload_diff: 'secret_value' },
  });

  assert.equal(reusedError.status, 422);
  assert.match(reusedError.message, /^Presscart API request failed: 422 Unprocessable Entity: /);
  assert.match(reusedError.message, /code idempotency_key_reused/);
  assert.match(reusedError.message, /different request payload/i);
  assert.doesNotMatch(reusedError.message, /sk_live_abc123|secret_value|hash mismatch/);

  const exactCouponError = await rejectedApiError(t, 422, {
    code: 'COUPON_REQUIRED',
    message: '  Discounts are applied with a coupon.  ',
    meta: { secret: 'hidden' },
  });

  assert.equal(
    exactCouponError.message,
    'Presscart API request failed: 422 Unprocessable Entity: Discounts are applied with a coupon.'
  );
  assert.doesNotMatch(exactCouponError.message, /COUPON_REQUIRED|hidden/);

  const unknownIssuesError = await rejectedApiError(t, 422, {
    code: 'UNKNOWN_PRESS_RELEASE_ISSUES',
    message: 'SQL detail secret=sk_live_abc123 host=10.0.0.5',
    meta: { issue_ids: ['secret-internal-id'] },
    issues: [{ path: ['internal_col'] }],
  });

  assert.equal(unknownIssuesError.status, 422);
  assert.equal(
    unknownIssuesError.message,
    'Presscart API request failed: 422 Unprocessable Entity: code UNKNOWN_PRESS_RELEASE_ISSUES; One or more issue_ids are not in the current compliance check. Call get_article_compliance_check to read valid issue IDs.'
  );
  assert.doesNotMatch(
    unknownIssuesError.message,
    /SQL|sk_live_abc123|10\.0\.0\.5|secret-internal-id|internal_col/
  );

  const nestedUnknownIssuesError = await rejectedApiError(t, 422, {
    error: {
      code: 'UNKNOWN_PRESS_RELEASE_ISSUES',
      message: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    },
  });
  assert.equal(
    nestedUnknownIssuesError.message,
    'Presscart API request failed: 422 Unprocessable Entity: code UNKNOWN_PRESS_RELEASE_ISSUES; One or more issue_ids are not in the current compliance check. Call get_article_compliance_check to read valid issue IDs.'
  );
  assert.doesNotMatch(nestedUnknownIssuesError.message, /Bearer|eyJ/);

  for (const arbitraryMessage of [
    'Coupon SAVE20 cannot be applied to these line items.',
    'Discounts are applied with a coupon. Extra internal detail.',
    `Discount rejected. ${'y'.repeat(400)}`,
    'Invalid coupon with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
  ]) {
    const arbitrary422Error = await rejectedApiError(t, 422, {
      code: 'ARBITRARY_422',
      message: arbitraryMessage,
      meta: { secret: 'hidden' },
    });
    assert.equal(
      arbitrary422Error.message,
      'Presscart API request failed: 422 Unprocessable Entity',
      `arbitrary 422 message leaked: ${arbitraryMessage}`
    );
  }

  // Case variants of allowlisted 422 codes are not allowlisted.
  const lowercaseCodeError = await rejectedApiError(t, 422, {
    code: 'unknown_press_release_issues',
    message: 'Internal detail',
  });
  assert.equal(lowercaseCodeError.message, 'Presscart API request failed: 422 Unprocessable Entity');
});

test('allowlists only exact 503 APPROVAL_EMAIL_FAILED and APPROVAL_EMAIL_PENDING with static messages', async t => {
  for (const code of ['APPROVAL_EMAIL_FAILED', 'APPROVAL_EMAIL_PENDING'] as const) {
    const error = await rejectedApiError(t, 503, {
      code,
      message: 'SMTP auth failed password=hunter2 host=10.0.0.5',
      meta: { smtp_secret: 'whsec_secret', approver_email: 'owner@example.com' },
      issues: [{ path: ['smtp_pass'] }],
    });

    assert.equal(error.status, 503);
    assert.match(error.message, new RegExp(`^Presscart API request failed: 503 Service Unavailable: code ${code}`));
    assert.match(error.message, /approval notification email/i);
    assert.doesNotMatch(
      error.message,
      /SMTP|hunter2|10\.0\.0\.5|whsec_secret|owner@example\.com|smtp_pass/
    );
  }

  for (const disallowedCode of ['approval_email_failed', 'UPSTREAM_DOWN', 'constructor', undefined]) {
    const error = await rejectedApiError(t, 503, {
      code: disallowedCode,
      message: 'Database pool exhausted postgres://user:pass@db.internal/app',
    });

    assert.equal(error.status, 503);
    assert.equal(error.message, 'Presscart API request failed: 503 Service Unavailable');
    assert.doesNotMatch(error.message, /Database|postgres|UPSTREAM_DOWN|approval_email_failed/);
  }
});

test('ignores hostile upstream statusText and emits static RFC reason phrases', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const cases: Array<{ status: number; expectedPhrase: string }> = [
    { status: 400, expectedPhrase: 'Bad Request' },
    { status: 401, expectedPhrase: 'Unauthorized' },
    { status: 402, expectedPhrase: 'Payment Required' },
    { status: 403, expectedPhrase: 'Forbidden' },
    { status: 404, expectedPhrase: 'Not Found' },
    { status: 409, expectedPhrase: 'Conflict' },
    { status: 422, expectedPhrase: 'Unprocessable Entity' },
    { status: 429, expectedPhrase: 'Too Many Requests' },
    { status: 500, expectedPhrase: 'Internal Server Error' },
    { status: 502, expectedPhrase: 'Bad Gateway' },
    { status: 503, expectedPhrase: 'Service Unavailable' },
    { status: 504, expectedPhrase: 'Gateway Timeout' },
    { status: 418, expectedPhrase: 'Error' },
  ];

  const client = new PresscartApiClient('https://api.presscart.test', 'token', 1_000);
  for (const { status, expectedPhrase } of cases) {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({}), {
          status,
          statusText: `${status} secret=sk_live_abc`,
          headers: { 'Content-Type': 'application/json' },
        })
      )) as typeof fetch;

    const error = await client.post('/teams/acme/orders/checkout', {}).catch((caught: unknown) => caught);
    assert.ok(error instanceof PresscartApiError);
    assert.equal(error.message, `Presscart API request failed: ${status} ${expectedPhrase}`);
    assert.doesNotMatch(error.message, /sk_live_abc|secret=/);
  }
});

test('uses injected fetchImpl when provided and falls back to current globalThis.fetch when omitted', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const globalCalls: string[] = [];
  const injectedCalls: Array<{ url: string; authorization: string | null }> = [];

  globalThis.fetch = (async input => {
    globalCalls.push(input instanceof Request ? input.url : String(input));
    return new Response(JSON.stringify({ source: 'global' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const customFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    injectedCalls.push({
      url: input instanceof Request ? input.url : String(input),
      authorization: headers.get('authorization'),
    });
    return new Response(JSON.stringify({ source: 'injected' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const injectedClient = new PresscartApiClient(
    'https://api.presscart.test',
    'injected-token',
    1_000,
    customFetch,
  );
  const injectedResult = await injectedClient.get<{ source: string }>('/teams');
  assert.deepEqual(injectedResult, { source: 'injected' });
  assert.deepEqual(injectedCalls, [
    { url: 'https://api.presscart.test/teams', authorization: 'Bearer injected-token' },
  ]);
  assert.deepEqual(globalCalls, []);

  const fallbackClient = new PresscartApiClient('https://api.presscart.test', 'fallback-token', 1_000);
  const fallbackResult = await fallbackClient.get<{ source: string }>('/teams');
  assert.deepEqual(fallbackResult, { source: 'global' });
  assert.deepEqual(globalCalls, ['https://api.presscart.test/teams']);
  assert.equal(injectedCalls.length, 1);

  // Verify fallback reads current globalThis.fetch dynamically rather than caching a detached reference.
  const replacedCalls: string[] = [];
  globalThis.fetch = (async input => {
    replacedCalls.push(input instanceof Request ? input.url : String(input));
    return new Response(JSON.stringify({ source: 'replaced-global' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const replacedResult = await fallbackClient.get<{ source: string }>('/profiles');
  assert.deepEqual(replacedResult, { source: 'replaced-global' });
  assert.deepEqual(replacedCalls, ['https://api.presscart.test/profiles']);
});
