import assert from 'node:assert/strict';
import test from 'node:test';

import fc from 'fast-check';

// Configure required env vars before dynamically importing app modules that parse src/env.ts.
process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.PRESSCART_APP_URL = 'https://app.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';

const { PresscartApiClient, PresscartApiError } = await import('../api.js');
const { booleanEnvSchema, env, optionalTrimmedEnvSchema } = await import('../env.js');
const { teamSlugSchema } = await import('../tools/schemas.js');
const { fetchAccountName, readAccountNameFromTeams } = await import('../utils/account-name.js');
const {
  buildCampaignArticlePageUrl,
  buildPublisherArticlePageUrl,
  getArticleLiveUrl,
  getPresscartAppUrl,
  omitInternalArticleUrls,
} = await import('../utils/article-urls.js');
const { formatServerError } = await import('../utils/errors.js');
const {
  ACCEPTED_UPLOAD_MIME_TYPES,
  assertGoogleDocUrl,
  assertQuestionnaireFile,
  buildUploadFormData,
} = await import('../utils/file-upload.js');
const { normalizePriceFields } = await import('../utils/price-fields.js');
const { appendQueryFilters } = await import('../utils/query-filters.js');
const { sanitizeSensitiveFields } = await import('../utils/sensitive-fields.js');
const { toTeamDetailsResponse } = await import('../utils/team-details.js');
const { teamBySlugRoute, teamRoute } = await import('../utils/team-routes.js');
const { createPresscartApiClient } = await import('../utils/tool-context.js');
const { toWhoamiResponse } = await import('../utils/whoami.js');

import type { TokenSessionResponse } from '../api.js';
import type { UploadFileInput } from '../utils/file-upload.js';
import type { QueryFilters, QueryParams } from '../utils/query-filters.js';
import type { AuthInfoLike } from '../utils/tool-context.js';

const ALPHA_NUM_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.split('');
const IDENT_CHARS = [...ALPHA_NUM_CHARS, '_'];
const LOWER_ALPHA_NUM = 'abcdefghijklmnopqrstuvwxyz0123456789'.split('');
const UPPER_ALPHA_NUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.split('');
const SAFE_PATH_CHARS = [...LOWER_ALPHA_NUM, '-', '_'];
const SAFE_SEGMENT_ARB = fc.string({
  unit: fc.constantFrom(...SAFE_PATH_CHARS),
  minLength: 1,
  maxLength: 20,
});
const VALID_IDENT_ARB = fc.string({
  unit: fc.constantFrom(...IDENT_CHARS),
  minLength: 1,
  maxLength: 24,
});
const VALID_REF_NUMBER_ARB = fc.string({
  unit: fc.constantFrom(...UPPER_ALPHA_NUM),
  minLength: 8,
  maxLength: 8,
});

const CASE_STYLE_ARB = fc.constantFrom(
  'snake',
  'camel',
  'pascal',
  'kebab',
  'screaming',
  'dot',
  'space',
  'slash',
  'colon',
  'padded',
);

function formatKeyVariant(tokens: readonly string[], style: string): string {
  switch (style) {
    case 'snake':
      return tokens.join('_').toLowerCase();
    case 'camel':
      return tokens
        .map((token, idx) =>
          idx === 0
            ? token.toLowerCase()
            : token.slice(0, 1).toUpperCase() + token.slice(1).toLowerCase(),
        )
        .join('');
    case 'pascal':
      return tokens
        .map(token => token.slice(0, 1).toUpperCase() + token.slice(1).toLowerCase())
        .join('');
    case 'kebab':
      return tokens.join('-').toLowerCase();
    case 'screaming':
      return tokens.join('_').toUpperCase();
    case 'dot':
      return tokens.join('.').toLowerCase();
    case 'space':
      return tokens.join(' ').toLowerCase();
    case 'slash':
      return tokens.join('/').toLowerCase();
    case 'colon':
      return tokens.join(':').toLowerCase();
    case 'padded':
      return `  ${tokens.join('_').toLowerCase()}  `;
    default:
      return tokens.join('_');
  }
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

function collectNestedKeys(value: unknown, depth = 0, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectNestedKeys(item, depth + 1, keys);
    return keys;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (depth > 0) keys.add(k);
      collectNestedKeys(v, depth + 1, keys);
    }
  }
  return keys;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ============================================================================
// 1. API Client (src/api.ts)
// ============================================================================

test('PBT [1b4ba23] api.ts: timeout/abort DOMExceptions always map to PresscartApiError(504, null) across all methods', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('get', 'post', 'put', 'patch', 'delete', 'postForm'),
        fc.array(SAFE_SEGMENT_ARB, { minLength: 1, maxLength: 3 }),
        fc.dictionary(VALID_IDENT_ARB, fc.oneof(fc.string({ maxLength: 12 }), fc.integer(), fc.boolean()), {
          maxKeys: 3,
        }),
        fc.constantFrom('TimeoutError', 'AbortError'),
        fc.constantFrom('fetch', 'text'),
        async (method, segments, query, domErrorName, failStage) => {
          const path = `/${segments.join('/')}`;
          globalThis.fetch = (async () => {
            if (failStage === 'fetch') {
              throw new DOMException('request aborted', domErrorName);
            }
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              text: async () => {
                throw new DOMException('body read timed out', domErrorName);
              },
            } as unknown as Response;
          }) as typeof fetch;

          const client = new PresscartApiClient('https://api.presscart.test', 'tok_test', 250);
          let caught: unknown;
          try {
            if (method === 'get') await client.get(path, query);
            else if (method === 'post') await client.post(path, { a: 1 }, query);
            else if (method === 'put') await client.put(path, { a: 1 }, query);
            else if (method === 'patch') await client.patch(path, { a: 1 }, query);
            else if (method === 'delete') await client.delete(path, query);
            else {
              const form = new FormData();
              form.append('k', 'v');
              await client.postForm(path, form, query);
            }
          } catch (error) {
            caught = error;
          }

          assert.ok(caught instanceof PresscartApiError, `expected PresscartApiError for ${method}`);
          assert.equal(caught.status, 504);
          assert.equal(caught.body, null);
          assert.equal(caught.message, 'Presscart API request timed out');
        },
      ),
      { numRuns: 35 },
    );

    // Non-timeout errors must propagate unchanged (never misclassified as 504).
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.string({ minLength: 1, maxLength: 30 }).map(m => new TypeError(m)),
          fc.string({ minLength: 1, maxLength: 30 }).map(m => new DOMException(m, 'NetworkError')),
        ),
        async nonTimeoutError => {
          globalThis.fetch = (async () => {
            throw nonTimeoutError;
          }) as typeof fetch;
          const client = new PresscartApiClient('https://api.presscart.test', 'tok_test', 250);
          await assert.rejects(() => client.get('/ping'), err => err === nonTimeoutError);
        },
      ),
      { numRuns: 25 },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('PBT [70704f1, 93ba24f] api.ts: HTTP 400 sanitization bounds length, strips whitespace/newlines, caps valid fields at 5, and blocks secret leaks', async () => {
  const originalFetch = globalThis.fetch;
  const fieldPathSegmentArb = fc.oneof(
    VALID_IDENT_ARB,
    fc.integer({ min: 0, max: 99 }),
    fc.integer({ min: -50, max: -1 }),
    fc.double({ min: 0.1, max: 99.9, noNaN: true }).filter(n => !Number.isInteger(n)),
    fc.constantFrom(
      '',
      '../escape',
      'a b',
      'a\nb',
      'a;drop',
      'x'.repeat(65),
      'has-dash',
    ),
  );
  const issueArb = fc.record({
    path: fc.oneof(
      fc.array(fieldPathSegmentArb, { minLength: 0, maxLength: 4 }),
      fc.constant('not-an-array'),
      fc.constant(null),
    ),
    message: fc.string({ maxLength: 40 }),
  });

  const secretPayloadArb = fc.oneof(
    // Minimal 20-char ES256 JWT header eyJhbGciOiJFUzI1NiJ9 + payload + sig
    fc.tuple(
      fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS), minLength: 4, maxLength: 12 }),
      fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS), minLength: 4, maxLength: 12 }),
    ).map(([p, s]) => `eyJhbGciOiJFUzI1NiJ9.${p}.${s}`),
    fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS), minLength: 6, maxLength: 16 }).map(s => `pc_${s}`),
    fc.constantFrom('sk_live_', 'sk_test_', 'rk_live_', 'pk_live_', 'whsec_', 'sb_secret_', 'sbp_')
      .chain(prefix =>
        fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS), minLength: 8, maxLength: 16 }).map(s => `${prefix}${s}`),
      ),
    fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS), minLength: 16, maxLength: 24 }).map(s => `sk-${s}`),
    fc.constantFrom(
      'postgres://',
      'postgresql://',
      'mysql://',
      'mariadb://',
      'mongodb://',
      'mongodb+srv://',
      'redis://',
      'rediss://',
      'amqp://',
      'amqps://',
    ).map(proto => `${proto}admin:supersecret@db.internal:5432/prod`),
    fc.constantFrom(
      'Authorization: SecretToken123',
      'Bearer my.secret.token-99',
      'password=supersecretpass',
      'client_secret: cs_hidden',
      'access_token=at_hidden',
      'refresh_token=rt_hidden',
      'api_key=ak_hidden',
      'x-amz-signature=deadbeef',
      'https://host.test/cb?token=leak123',
      'https://host.test/cb&secret=leak456',
      'https://host.test/cb?api_key=leak789',
      'x-presscart-oauth-grant-id: grant-secret',
    ),
  );

  try {
    // Property A: Structural 400 invariants (length <= 300, no \r/\n/\t, <= 5 unique valid paths)
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.option(fc.string({ maxLength: 80 }), { nil: undefined }),
        fc.option(fc.string({ maxLength: 600 }), { nil: undefined }),
        fc.array(issueArb, { minLength: 0, maxLength: 12 }),
        async (nestedUnderError, code, message, issues) => {
          const payload = nestedUnderError
            ? { error: { code, message, issues } }
            : { code, message, issues };

          globalThis.fetch = (async () =>
            new Response(JSON.stringify(payload), {
              status: 400,
              statusText: 'Bad Request',
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch;

          const client = new PresscartApiClient('https://api.presscart.test', 'tok_test');
          let caught: unknown;
          try {
            await client.post('/items', {});
          } catch (error) {
            caught = error;
          }

          assert.ok(caught instanceof PresscartApiError);
          assert.equal(caught.status, 400);
          const prefix = 'Presscart API request failed: 400 Bad Request';
          assert.ok(caught.message.startsWith(prefix));
          const suffix = caught.message.slice(prefix.length);
          if (suffix.length > 0) {
            assert.ok(suffix.startsWith(': '));
            const reason = suffix.slice(2);
            assert.ok(reason.length <= 300, `reason too long: ${reason.length}`);
            assert.equal(/[\r\n\t]/.test(reason), false, `control whitespace found in: ${reason}`);

            const fieldsMatch = /invalid fields: ([^;]+)$/.exec(reason);
            if (fieldsMatch && !reason.endsWith('...')) {
              const fields = fieldsMatch[1].split(', ');
              assert.ok(fields.length <= 5, `too many fields: ${fields.length}`);
              assert.equal(new Set(fields).size, fields.length, 'duplicate invalid fields');
              for (const field of fields) {
                for (const seg of field.split('.')) {
                  assert.match(seg, /^(?:[A-Za-z0-9_]{1,64}|0|[1-9][0-9]*)$/);
                }
              }
            }
          }
        },
      ),
      { numRuns: 40 },
    );

    // Property B: Zero secret leakage in 400 messages
    await fc.assert(
      fc.asyncProperty(
        secretPayloadArb,
        fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS, ' ', '\n', '\t'), maxLength: 20 }),
        fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS, ' ', '\n', '\t'), maxLength: 20 }),
        fc.boolean(),
        async (secret, beforeText, afterText, uppercaseSecret) => {
          const embedded = uppercaseSecret ? secret.toUpperCase() : secret;
          const body = { message: `${beforeText} ${embedded} ${afterText}` };
          globalThis.fetch = (async () =>
            new Response(JSON.stringify(body), {
              status: 400,
              statusText: 'Bad Request',
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch;

          const client = new PresscartApiClient('https://api.presscart.test', 'tok_test');
          let caught: unknown;
          try {
            await client.get('/check');
          } catch (error) {
            caught = error;
          }
          assert.ok(caught instanceof PresscartApiError);
          assert.equal(caught.message, 'Presscart API request failed: 400 Bad Request');
          assert.equal(caught.message.toLowerCase().includes(secret.toLowerCase()), false);
        },
      ),
      { numRuns: 40 },
    );

    const expectedStaticStatusText = (status: number): string => {
      const map: Record<number, string> = {
        400: 'Bad Request',
        401: 'Unauthorized',
        402: 'Payment Required',
        403: 'Forbidden',
        404: 'Not Found',
        405: 'Method Not Allowed',
        408: 'Request Timeout',
        409: 'Conflict',
        410: 'Gone',
        413: 'Payload Too Large',
        415: 'Unsupported Media Type',
        422: 'Unprocessable Entity',
        429: 'Too Many Requests',
        500: 'Internal Server Error',
        502: 'Bad Gateway',
        503: 'Service Unavailable',
        504: 'Gateway Timeout',
      };
      return map[status] ?? 'Error';
    };

    // Property C: Non-400/409/422 statuses (including non-allowlisted 402/503) leak ZERO body text or upstream statusText
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 401, max: 599 }).filter(s => s !== 409 && s !== 422),
        fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS), minLength: 8, maxLength: 16 }),
        async (status, canary) => {
          const body = {
            code: `ERR_${canary}`,
            message: `Sensitive detail ${canary}`,
            meta: {
              order_id: '11111111-1111-4111-8111-111111111111',
              reference_number: 'ABCD1234',
            },
            issues: [{ path: ['field_name'] }],
          };
          globalThis.fetch = (async () =>
            new Response(JSON.stringify(body), {
              status,
              statusText: `HOSTILE_STATUS_${canary}`,
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch;

          const client = new PresscartApiClient('https://api.presscart.test', 'tok_test');
          let caught: unknown;
          try {
            await client.get('/non-400');
          } catch (error) {
            caught = error;
          }
          assert.ok(caught instanceof PresscartApiError);
          assert.equal(caught.status, status);
          assert.equal(
            caught.message,
            `Presscart API request failed: ${status} ${expectedStaticStatusText(status)}`,
          );
          assert.equal(caught.message.includes(canary), false);
          assert.equal(caught.message.includes('HOSTILE_STATUS_'), false);
          assert.equal(caught.message.includes('invalid fields'), false);
        },
      ),
      { numRuns: 30 },
    );

    // Property D: 402/422/503 allowlisted and disallowed responses NEVER leak secrets, arbitrary 422 text, hostile statusText, extra meta, or issues
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(402, 422, 503),
        fc.boolean(),
        fc.constantFrom('APPROVAL_EMAIL_FAILED', 'APPROVAL_EMAIL_PENDING'),
        secretPayloadArb,
        fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS), minLength: 8, maxLength: 16 }),
        fc.double({ min: 0, max: 100_000, noNaN: true, noDefaultInfinity: true }).map(n => Math.round(n * 100) / 100),
        async (status, useAllowlistedCode, allowlisted503Code, secret, rawCanary, requiredAmount) => {
          const canary = `CANARY_${rawCanary}`;
          const allowlistedCode =
            status === 402
              ? 'INSUFFICIENT_CREDIT_BALANCE'
              : status === 422
                ? 'idempotency_key_reused'
                : allowlisted503Code;
          const code = useAllowlistedCode ? allowlistedCode : `DISALLOWED_${canary}`;
          const body = {
            code,
            message: `Arbitrary detail ${canary} ${secret}`,
            meta: {
              required: requiredAmount,
              available: `BAD_${secret}`,
              shortfall: null,
              extra_secret: `META_${canary}_${secret}`,
            },
            issues: [{ path: ['secret_field'], message: secret }],
          };
          globalThis.fetch = (async () =>
            new Response(JSON.stringify(body), {
              status,
              statusText: `${status} secret=${secret} ${canary}`,
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch;

          const client = new PresscartApiClient('https://api.presscart.test', 'tok_test');
          let caught: unknown;
          try {
            await client.post('/orders/checkout', {});
          } catch (error) {
            caught = error;
          }
          assert.ok(caught instanceof PresscartApiError);
          assert.equal(caught.status, status);
          assert.equal(caught.message.toLowerCase().includes(secret.toLowerCase()), false);
          assert.equal(caught.message.includes(canary), false);
          assert.equal(caught.message.includes('secret_field'), false);
          assert.equal(caught.message.includes('invalid fields'), false);

          const expectedPrefix = `Presscart API request failed: ${status} ${expectedStaticStatusText(status)}`;
          assert.ok(caught.message.startsWith(expectedPrefix));

          if (!useAllowlistedCode) {
            assert.equal(caught.message, expectedPrefix);
          } else {
            assert.ok(caught.message.includes(`code ${allowlistedCode}`));
            if (status === 402) {
              assert.ok(caught.message.includes(`required ${Object.is(requiredAmount, -0) ? 0 : requiredAmount}`));
              assert.equal(caught.message.includes('available'), false);
              assert.equal(caught.message.includes('shortfall'), false);
            }
          }
        },
      ),
      { numRuns: 45 },
    );

    // Property E: Arbitrary clean 422 messages never pass through; only exact allowlisted coupon message passes through
    await fc.assert(
      fc.asyncProperty(
        fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS, ' ', '.'), minLength: 1, maxLength: 60 })
          .filter(s => s.trim() !== 'Discounts are applied with a coupon.'),
        async arbitraryCleanMessage => {
          globalThis.fetch = (async () =>
            new Response(JSON.stringify({ message: arbitraryCleanMessage }), {
              status: 422,
              statusText: '422 secret=sk_live_abc',
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch;
          const client = new PresscartApiClient('https://api.presscart.test', 'tok_test');
          let caught: unknown;
          try {
            await client.post('/orders/checkout', {});
          } catch (error) {
            caught = error;
          }
          assert.ok(caught instanceof PresscartApiError);
          assert.equal(caught.message, 'Presscart API request failed: 422 Unprocessable Entity');
        },
      ),
      { numRuns: 30 },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('PBT [8dab388, fba3672] api.ts: HTTP 409 never leaks message/issues/extra meta and strictly allowlists UUID order_id and 8-char uppercase reference_number', async () => {
  const originalFetch = globalThis.fetch;
  const orderIdArb = fc.oneof(
    fc.uuid(),
    fc.constantFrom('not-a-uuid', '12345', 'sk_test_123456', '', '11111111-1111-1111-1111-11111111111g'),
  );
  const refArb = fc.oneof(
    VALID_REF_NUMBER_ARB,
    fc.constantFrom(
      'sk_test_123456',
      'abcd1234',
      'ABC1234',
      'ABC123456',
      'ABCD_123',
      'ABCD-123',
      '',
    ),
  );
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const refRe = /^[A-Z0-9]{8}$/;

  try {
    await fc.assert(
      fc.asyncProperty(
        orderIdArb,
        refArb,
        fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS), minLength: 8, maxLength: 16 }),
        fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS), minLength: 8, maxLength: 16 }),
        async (orderId, refNumber, msgCanary, extraMetaCanary) => {
          const body = {
            code: 'DUPLICATE_CREDIT_ORDER',
            message: `SHOULD_NOT_LEAK_${msgCanary}`,
            issues: [{ path: ['secret_field'] }],
            meta: {
              order_id: orderId,
              reference_number: refNumber,
              extra_secret: `EXTRA_META_${extraMetaCanary}`,
            },
          };

          globalThis.fetch = (async () =>
            new Response(JSON.stringify(body), {
              status: 409,
              statusText: 'Conflict',
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch;

          const client = new PresscartApiClient('https://api.presscart.test', 'tok_test');
          let caught: unknown;
          try {
            await client.post('/orders/checkout', {});
          } catch (error) {
            caught = error;
          }

          assert.ok(caught instanceof PresscartApiError);
          assert.equal(caught.status, 409);
          assert.equal(caught.message.includes(msgCanary), false);
          assert.equal(caught.message.includes(extraMetaCanary), false);
          assert.equal(caught.message.includes('secret_field'), false);
          assert.equal(caught.message.includes('invalid fields'), false);

          const expectsOrderId = uuidRe.test(orderId);
          const expectsRef = refRe.test(refNumber);
          assert.equal(caught.message.includes(`order_id ${orderId}`), expectsOrderId);
          assert.equal(caught.message.includes(`reference_number ${refNumber}`), expectsRef);

          const prefix = 'Presscart API request failed: 409 Conflict: ';
          assert.ok(caught.message.startsWith(prefix));
          assert.ok(caught.message.slice(prefix.length).length <= 300);
        },
      ),
      { numRuns: 40 },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('PBT [api-ssrf] api.ts: same-origin guard blocks cross-origin paths without calling fetch', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('evil.com', 'api.presscart.test.evil.com', '169.254.169.254', 'localhost:9999'),
        SAFE_SEGMENT_ARB,
        fc.constantFrom('https://', 'http://', '//'),
        async (host, pathSeg, scheme) => {
          let fetchCalls = 0;
          globalThis.fetch = (async () => {
            fetchCalls += 1;
            return new Response('{}', { status: 200 });
          }) as typeof fetch;

          const client = new PresscartApiClient('https://api.presscart.test', 'tok_test');
          await assert.rejects(
            () => client.get(`${scheme}${host}/${pathSeg}`),
            /outside configured base origin/,
          );
          assert.equal(fetchCalls, 0);
        },
      ),
      { numRuns: 30 },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ============================================================================
// 2. Sensitive-Field Sanitizer (src/utils/sensitive-fields.ts)
// ============================================================================

test('PBT [f41af68, 5255520, e2e2ad6] sensitive-fields.ts: strips all sensitive key permutations at any depth, scopes keepCheckoutLink to depth 0, preserves safe keys, and is pure/idempotent/proto-safe', () => {
  const sensitiveTokenLists: ReadonlyArray<readonly string[]> = [
    ['checkout', 'url'],
    ['checkout', 'session', 'id'],
    ['payment', 'link'],
    ['payment', 'intent', 'id'],
    ['setup', 'intent', 'id'],
    ['payment', 'method', 'id'],
    ['stripe', 'customer', 'id'],
    ['stripe', 'price', 'id'],
    ['client', 'secret'],
    ['webhook', 'secret'],
    ['customer', 'invoice', 'url'],
    ['hosted', 'invoice', 'url'],
    ['invoice', 'pdf'],
    ['guest', 'email'],
    ['email', 'address'],
    ['e', 'mail'],
    ['card', 'last4'],
    ['card', 'last', '4'],
    ['bank', 'account'],
    ['iban'],
    ['routing', 'number'],
    ['ssn'],
    ['tax', 'id'],
    ['vat', 'id'],
    ['billing', 'address'],
    ['access', 'token'],
    ['refresh', 'token'],
    ['api', 'key'],
    ['password'],
    ['charge', 'id'],
    ['receipt', 'url'],
    ['metadata'],
    ['posthog', 'distinct', 'id'],
  ];

  const acronymAndNumberedSensitiveKeys = [
    'EMAILs',
    'userEMAILs',
    'SECRETs',
    'INVOICEs',
    'CUSTOMERs',
    'STRIPEs',
    'customers',
    'email2',
    'customer1',
    'invoice3',
    'PaymentIntentID',
    'guestEmailAddress',
    'hosted-invoice-url',
  ];

  const sensitiveKeyArb = fc.oneof(
    fc.tuple(fc.constantFrom(...sensitiveTokenLists), CASE_STYLE_ARB).map(([tokens, style]) =>
      formatKeyVariant(tokens, style),
    ),
    fc.constantFrom(...acronymAndNumberedSensitiveKeys),
  );

  const checkoutLinkVariantArb = CASE_STYLE_ARB.map(style =>
    formatKeyVariant(['checkout', 'link'], style),
  );

  const safeBusinessKeys = [
    'subtotal',
    'discount',
    'processing_fee',
    'credits_applied',
    'total',
    'payment_status',
    'internal_cost',
    'vendor_cost',
    'commission',
    'custom_field',
    'custom_name',
    'customized',
  ] as const;

  fc.assert(
    fc.property(
      fc.array(sensitiveKeyArb, { minLength: 1, maxLength: 6 }),
      checkoutLinkVariantArb,
      fc.boolean(),
      fc.jsonValue(),
      (sensitiveKeys, checkoutKey, keepCheckoutLink, randomLeaf) => {
        const nestedObj: Record<string, unknown> = {
          [checkoutKey]: 'https://pay.presscart.test/nested',
          custom_field: 'keep-me',
        };
        const rootObj: Record<string, unknown> = {
          [checkoutKey]: 'https://pay.presscart.test/root',
          subtotal: 1000,
          discount: 50,
          processing_fee: 30,
          credits_applied: 0,
          total: 980,
          payment_status: 'PENDING',
          internal_cost: 400,
          vendor_cost: 350,
          commission: 50,
          custom_field: 'ok',
          custom_name: 'Northwind',
          customized: true,
          nested: nestedObj,
          items: [{ [checkoutKey]: 'https://pay.presscart.test/item', leaf: randomLeaf }],
        };

        for (const key of sensitiveKeys) {
          rootObj[key] = 'SECRET_VALUE';
          nestedObj[key] = 'NESTED_SECRET_VALUE';
        }

        const beforeSnapshot = JSON.stringify(rootObj);
        const sanitized = sanitizeSensitiveFields(rootObj, { keepCheckoutLink });
        const afterSnapshot = JSON.stringify(rootObj);

        // Non-mutation
        assert.equal(afterSnapshot, beforeSnapshot);
        assert.ok(isPlainRecord(sanitized));

        // No injected sensitive key survives anywhere
        const allKeys = collectAllKeys(sanitized);
        for (const key of sensitiveKeys) {
          assert.equal(allKeys.has(key), false, `sensitive key leaked: ${key}`);
        }

        // keepCheckoutLink applies ONLY at depth 0, NEVER nested
        assert.equal(Object.hasOwn(sanitized, checkoutKey), keepCheckoutLink);
        const nestedKeys = collectNestedKeys(sanitized);
        assert.equal(nestedKeys.has(checkoutKey), false, `nested checkout_link leaked: ${checkoutKey}`);

        // Safe business keys survive untouched
        for (const safeKey of safeBusinessKeys) {
          assert.equal(Object.hasOwn(sanitized, safeKey), true, `safe key dropped: ${safeKey}`);
        }

        // Idempotence
        const sanitizedTwice = sanitizeSensitiveFields(sanitized, { keepCheckoutLink });
        assert.deepEqual(sanitizedTwice, sanitized);
      },
    ),
    { numRuns: 100 },
  );

  // __proto__ safety and circular reference termination
  fc.assert(
    fc.property(fc.string({ maxLength: 20 }), payloadVal => {
      const protoPayload = JSON.parse(
        `{"__proto__":{"polluted":${JSON.stringify(payloadVal)}},"total":42,"client_secret":"s"}`,
      ) as Record<string, unknown>;
      const cleaned = sanitizeSensitiveFields(protoPayload);
      assert.ok(isPlainRecord(cleaned));
      assert.equal(Object.hasOwn(cleaned, '__proto__'), false);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
      assert.equal(cleaned.total, 42);

      const cyclicObj: Record<string, unknown> = { total: 10, client_secret: 'hidden' };
      cyclicObj.self = cyclicObj;
      const cyclicArr: unknown[] = [1];
      cyclicArr.push(cyclicArr);
      cyclicObj.arr = cyclicArr;
      const cleanedCyclic = sanitizeSensitiveFields(cyclicObj);
      assert.ok(isPlainRecord(cleanedCyclic));
      assert.equal(Object.hasOwn(cleanedCyclic, 'client_secret'), false);
      assert.equal(cleanedCyclic.total, 10);
      assert.equal(cleanedCyclic.self, undefined);
    }),
    { numRuns: 50 },
  );
});

// ============================================================================
// 3. Price Normalization (src/utils/price-fields.ts)
// ============================================================================

test('PBT [34e7564, 223b6ca, 3a91294] price-fields.ts: converts unit_amount preserving exact dollars, enforces pro > basic > first precedence, preserves explicit default_price regardless of key order, and handles hostile currencies/cycles', () => {
  const finitePriceArb = fc.oneof(
    fc.integer({ min: -10_000, max: 1_000_000 }),
    fc.double({ min: 0, max: 100_000, noNaN: true, noDefaultInfinity: true }).map(n => Math.round(n * 100) / 100),
    fc.constant(-0),
    fc.integer({ min: 0, max: 100_000 }).map(n => `${n}`),
    fc.tuple(fc.integer({ min: 0, max: 10_000 }), fc.integer({ min: 0, max: 99 })).map(
      ([whole, frac]) => ` ${whole}.${String(frac).padStart(2, '0')} `,
    ),
  );
  const currencyArb = fc.oneof(
    fc.constantFrom('usd', 'USD', 'eur', 'gbp', 'jpy', '  cad  ', '', '   ', 'INVALID', '$$$', '12345'),
    fc.constant(undefined),
  );
  const tierArb = fc.constantFrom('pro', 'basic', 'enterprise', 'starter', undefined, null);

  type PriceRecordInput = {
    id: string;
    unit_amount: string | number;
    currency: string | undefined;
    pricing_tier: string | null | undefined;
  };

  const priceRecordArb = fc.record({
    id: VALID_IDENT_ARB,
    unit_amount: finitePriceArb,
    currency: currencyArb,
    pricing_tier: tierArb,
  });

  function isPriceRecordInput(value: unknown): value is PriceRecordInput {
    return isPlainRecord(value);
  }

  const oracleFormatters = new Map<string, Intl.NumberFormat | null>();
  function formatPriceOracle(price: number, rawCurrency: string | undefined): string {
    const currency =
      typeof rawCurrency === 'string' && rawCurrency.trim().length > 0
        ? rawCurrency.trim().toUpperCase()
        : 'USD';
    let formatter = oracleFormatters.get(currency);
    if (formatter === undefined) {
      try {
        formatter = new Intl.NumberFormat('en-US', { style: 'currency', currency });
      } catch {
        formatter = null;
      }
      oracleFormatters.set(currency, formatter);
    }
    return formatter ? formatter.format(price) : `${price} ${currency}`;
  }

  fc.assert(
    fc.property(
      fc.array(fc.oneof(priceRecordArb, fc.constant(null), fc.string({ maxLength: 8 })), {
        minLength: 1,
        maxLength: 8,
      }),
      fc.boolean(),
      fc.boolean(),
      (rawPricesInput, hasExplicitDefault, defaultBeforePrices) => {
        const pricesInput = rawPricesInput.map((entry, idx) =>
          isPriceRecordInput(entry) ? { ...entry, id: `p_${idx}_${entry.id}` } : entry,
        );
        const product: Record<string, unknown> = {};
        const explicitDefault = { id: 'explicit', price: 999, currency: 'EUR' };

        if (hasExplicitDefault && defaultBeforePrices) {
          product.default_price = explicitDefault;
        }
        product.prices = pricesInput;
        product.unrelated_nested = { unit_amount: 1234 };
        if (hasExplicitDefault && !defaultBeforePrices) {
          product.default_price = explicitDefault;
        }

        const beforeSnapshot = JSON.stringify(product);
        const normalized = normalizePriceFields(product);
        assert.equal(JSON.stringify(product), beforeSnapshot, 'must not mutate input');
        assert.ok(isPlainRecord(normalized));

        // Non-prices unit_amount stays untouched
        assert.deepEqual(normalized.unrelated_nested, { unit_amount: 1234 });

        const outPrices = normalized.prices;
        assert.ok(Array.isArray(outPrices));
        assert.equal(outPrices.length, pricesInput.length);

        const recordInputs: PriceRecordInput[] = [];
        for (const item of pricesInput) {
          if (isPriceRecordInput(item)) recordInputs.push(item);
        }
        if (recordInputs.length > 0) {
          const defaultFlags = outPrices
            .filter(isPlainRecord)
            .map(entry => entry.is_default_price);
          assert.equal(
            defaultFlags.filter(flag => flag === true).length,
            1,
            'exactly one price record must be is_default_price === true',
          );
          assert.ok(isPlainRecord(outPrices[0]));
          assert.equal(outPrices[0].is_default_price, true);

          // Verify pro > basic > first precedence
          const expectedWinner =
            recordInputs.find(p => p.pricing_tier === 'pro') ??
            recordInputs.find(p => p.pricing_tier === 'basic') ??
            recordInputs[0];
          assert.equal(outPrices[0].id, expectedWinner.id);

          // Every price record stripped unit_amount, preserved exact numeric dollar value, valid display_price
          for (const entry of outPrices) {
            if (!isPlainRecord(entry)) continue;
            assert.equal(Object.hasOwn(entry, 'unit_amount'), false);
            assert.equal(typeof entry.price, 'number');
            assert.equal(Number.isFinite(entry.price), true);
            assert.equal(Object.is(entry.price, -0), false);
            assert.equal(typeof entry.display_price, 'string');
            const display = entry.display_price as string;
            assert.ok(display.length > 0);
            assert.equal(display.includes('NaN'), false);
            assert.equal(display.includes('∞'), false);
            assert.equal(display.includes('Infinity'), false);

            const original = recordInputs.find(p => p.id === entry.id);
            if (original) {
              const expectedNumeric = Number(String(original.unit_amount).trim());
              const expectedPrice = expectedNumeric === 0 ? 0 : expectedNumeric;
              assert.equal(entry.price, expectedPrice);
              assert.equal(entry.display_price, formatPriceOracle(expectedPrice, original.currency));
            }
          }

          // Key-order invariance for default_price
          if (hasExplicitDefault) {
            assert.deepEqual(normalized.default_price, explicitDefault);
          } else {
            assert.deepEqual(normalized.default_price, outPrices[0]);
          }
        }

        // Idempotence
        assert.deepEqual(normalizePriceFields(normalized), normalized);
      },
    ),
    { numRuns: 100 },
  );

  // Exact Intl.NumberFormat oracle across valid ISO currencies and fast-path boundaries (0, -0, negatives, decimals, 1e12).
  const validIsoCurrencies = [
    'USD',
    'EUR',
    'GBP',
    'JPY',
    'KRW',
    'KWD',
    'BHD',
    'CAD',
    'AUD',
    'CHF',
    'INR',
    'BRL',
  ] as const;
  const boundaryPrices = [
    0,
    -0,
    -1,
    -1234.56,
    0.01,
    0.5,
    1,
    999,
    1_000,
    1_005,
    1_050,
    999_999,
    1_000_000,
    999_999_999_998,
    999_999_999_999,
    1_000_000_000_000,
    1_000_000_000_001,
    1_234_567_890_123,
  ] as const;

  for (const currency of validIsoCurrencies) {
    const formatter = new Intl.NumberFormat('en-US', { style: 'currency', currency });
    for (const rawPrice of boundaryPrices) {
      const out = normalizePriceFields({
        prices: [{ id: 'p1', unit_amount: rawPrice, currency }],
      });
      assert.ok(isPlainRecord(out) && Array.isArray(out.prices));
      const entry = out.prices[0];
      assert.ok(isPlainRecord(entry));
      const expectedPrice = rawPrice === 0 ? 0 : rawPrice;
      assert.equal(entry.price, expectedPrice);
      assert.equal(Object.is(entry.price, -0), false);
      assert.equal(
        entry.display_price,
        formatter.format(expectedPrice),
        `currency=${currency} price=${String(rawPrice)}`,
      );
    }
  }

  fc.assert(
    fc.property(
      fc.constantFrom(...validIsoCurrencies),
      fc.oneof(
        fc.constantFrom(...boundaryPrices),
        fc.integer({ min: -1_000_000_000, max: 2_000_000_000_000 }),
        fc.double({ min: -1_000_000_000, max: 1_000_000_000, noNaN: true, noDefaultInfinity: true }),
      ),
      (currency, rawPrice) => {
        const out = normalizePriceFields({
          prices: [{ id: 'p1', unit_amount: rawPrice, currency: currency.toLowerCase() }],
        });
        assert.ok(isPlainRecord(out) && Array.isArray(out.prices));
        const entry = out.prices[0];
        assert.ok(isPlainRecord(entry));
        const expectedPrice = rawPrice === 0 ? 0 : rawPrice;
        const expectedDisplay = new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency,
        }).format(expectedPrice);
        assert.equal(entry.currency, currency);
        assert.equal(entry.price, expectedPrice);
        assert.equal(Object.is(entry.price, -0), false);
        assert.equal(entry.display_price, expectedDisplay);
      },
    ),
    { numRuns: 200 },
  );

  // __proto__ and circular safety
  const protoProduct = JSON.parse(
    '{"__proto__":{"pollutedPrice":true},"prices":[{"unit_amount":50,"__proto__":{"pollutedInner":true}}]}',
  ) as Record<string, unknown>;
  const cleaned = normalizePriceFields(protoProduct);
  assert.ok(isPlainRecord(cleaned));
  assert.equal(({} as Record<string, unknown>).pollutedPrice, undefined);
  assert.equal(({} as Record<string, unknown>).pollutedInner, undefined);

  const cyclic: Record<string, unknown> = { prices: [{ unit_amount: 10 }] };
  cyclic.self = cyclic;
  assert.doesNotThrow(() => normalizePriceFields(cyclic));
});

// ============================================================================
// 4. Utils & Env
// ============================================================================

test('PBT [1b4ba23] errors.ts: formatServerError never leaks PresscartApiError.body, raw non-exposed Error.message, or non-Error values', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 100, max: 599 }),
      fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS), minLength: 8, maxLength: 16 }),
      fc.string({ unit: fc.constantFrom(...ALPHA_NUM_CHARS), minLength: 8, maxLength: 16 }),
      fc.boolean(),
      (status, msgCanary, bodyCanary, exposeMessage) => {
        const apiErr = new PresscartApiError(`MSG_${msgCanary}`, status, { secret: `BODY_${bodyCanary}` });
        const formattedApi = formatServerError(apiErr, { exposeMessage });
        assert.equal(formattedApi.includes(`BODY_${bodyCanary}`), false, 'body must never leak');
        if (status === 401 || status === 403) assert.equal(formattedApi, 'Unauthorized');
        else if (status === 404) assert.equal(formattedApi, 'Presscart API resource not found');
        else if (status === 504) assert.equal(formattedApi, 'Presscart API request timed out');
        else if (status >= 500) assert.equal(formattedApi, 'Presscart API is unavailable');
        else if (status >= 400 && status < 500) assert.equal(formattedApi, apiErr.message);
        else {
          assert.equal(formattedApi, 'Internal server error');
          assert.equal(formattedApi.includes(msgCanary), false);
        }

        const plainErr = new Error(`SECRET_ERR_${msgCanary}`);
        const hiddenPlain = formatServerError(plainErr, { exposeMessage: false });
        assert.equal(hiddenPlain, 'Internal server error');
        assert.equal(hiddenPlain.includes(msgCanary), false);
        assert.equal(formatServerError(plainErr), 'Internal server error');
        assert.equal(formatServerError(plainErr, { exposeMessage: true }), plainErr.message);

        for (const nonError of [`STR_${bodyCanary}`, { message: `OBJ_${bodyCanary}` }, 123, null, undefined]) {
          const out = formatServerError(nonError, { exposeMessage });
          assert.equal(out, 'Internal server error');
          assert.equal(out.includes(bodyCanary), false);
        }
      },
    ),
    { numRuns: 100 },
  );
});

test('PBT [f2af904, 09a036a] article-urls.ts: strips internal doc keys and google_doc URL-like document_name, validates live_url, and prevents path traversal in article page URLs', () => {
  const docUrlLikeArb = fc.oneof(
    fc.constantFrom('https://', 'HTTP://', '//', 'docs.google.com/', 'DOCS.GOOGLE.COM?a=1', 'docs.google.com'),
  ).chain(prefix =>
    SAFE_SEGMENT_ARB.map(rest => `${prefix}${rest}`),
  );

  // omitInternalArticleUrls (recursive + staged doc URLs)
  fc.assert(
    fc.property(
      fc.constantFrom('google_doc', 'file_attachment', undefined),
      fc.oneof(docUrlLikeArb, fc.constantFrom('Press Release Draft.docx', 'outline.pdf', '', null, 42)),
      fc.string({ maxLength: 30 }),
      (docSource, docName, extraUrl) => {
        const input: Record<string, unknown> = {
          id: 'art-1',
          brief_google_doc_url: `https://docs.google.com/brief/${extraUrl}`,
          draft_google_doc_url: `https://docs.google.com/draft/${extraUrl}`,
          google_doc_url: `https://docs.google.com/doc/${extraUrl}`,
          staged_brief_google_doc_url: `https://docs.google.com/staged-brief/${extraUrl}`,
          staged_draft_google_doc_url: `https://docs.google.com/staged-draft/${extraUrl}`,
          document_source: docSource,
          document_name: docName,
          nested: {
            draft_google_doc_url: `https://docs.google.com/nested-draft/${extraUrl}`,
            staged_draft_google_doc_url: `https://docs.google.com/nested-staged/${extraUrl}`,
            document_source: docSource,
            document_name: docName,
          },
        };
        const before = JSON.stringify(input);
        const out = omitInternalArticleUrls(input);
        assert.equal(JSON.stringify(input), before, 'must not mutate');
        for (const forbidden of [
          'brief_google_doc_url',
          'draft_google_doc_url',
          'google_doc_url',
          'staged_brief_google_doc_url',
          'staged_draft_google_doc_url',
        ]) {
          assert.equal(Object.hasOwn(out, forbidden), false);
        }
        const nested = out.nested as Record<string, unknown>;
        assert.equal(Object.hasOwn(nested, 'draft_google_doc_url'), false);
        assert.equal(Object.hasOwn(nested, 'staged_draft_google_doc_url'), false);

        const isUrlLike =
          typeof docName === 'string' &&
          /^(?:https?:\/\/|\/\/|docs\.google\.com(?:\/|\?|#|$))/i.test(docName.trim());
        if (docSource === 'google_doc' && isUrlLike) {
          assert.equal(out.document_name, null);
          assert.equal(nested.document_name, null);
        } else {
          assert.equal(out.document_name, docName);
          assert.equal(nested.document_name, docName);
        }
      },
    ),
    { numRuns: 100 },
  );

  // getArticleLiveUrl (rejects hostile URLs, Google Docs hostnames, and embedded/percent-encoded Google Docs URLs)
  const hostileUrlArb = fc.constantFrom(
    'javascript:alert(1)',
    'JAVASCRIPT:void(0)',
    'data:text/html,<h1>x</h1>',
    'file:///etc/passwd',
    'ftp://example.com/a',
    'https://user:pass@example.com/article',
    'https://user@example.com/article',
    'https://example.com/a\r\nb',
    'https://example.com/a\u0000b',
    'https://docs.google.com/document/d/private/edit',
    'http://docs.google.com/document/d/private/edit',
    'https://sub.docs.google.com/document/d/private/edit',
    'https://docs.google.com\\document\\d\\private',
    'https://example.com/open?url=https://docs.google.com/document/d/private/edit',
    'https://example.com/open?url=https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2Fprivate%2Fedit',
    '   ',
    '',
    '/relative/path',
    '//evil.com/path',
  );
  fc.assert(
    fc.property(
      fc.oneof(
        hostileUrlArb,
        fc.constantFrom('http://', 'https://').chain(scheme =>
          SAFE_SEGMENT_ARB.map(seg => `  ${scheme}news.example.com/${seg}  `),
        ),
        fc.constantFrom('http://', 'https://').chain(scheme =>
          SAFE_SEGMENT_ARB.map(seg => `${scheme}docs.google.com/document/d/${seg}/edit`),
        ),
        SAFE_SEGMENT_ARB.map(
          seg => `https://example.com/open?url=https://docs.google.com/document/d/${seg}/edit`,
        ),
        SAFE_SEGMENT_ARB.map(
          seg =>
            `https://example.com/open?url=${encodeURIComponent(`https://docs.google.com/document/d/${seg}/edit`)}`,
        ),
        fc.integer(),
        fc.constant(null),
      ),
      liveUrl => {
        const result = getArticleLiveUrl({ live_url: liveUrl });
        if (result !== null) {
          assert.equal(/[\u0000-\u001f\u007f]/.test(result), false);
          const parsed = new URL(result);
          assert.ok(parsed.protocol === 'http:' || parsed.protocol === 'https:');
          assert.equal(parsed.username, '');
          assert.equal(parsed.password, '');
          const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
          assert.equal(host === 'docs.google.com' || host.endsWith('.docs.google.com'), false);
          assert.equal(result.toLowerCase().includes('docs.google.com'), false);
          let decoded = result;
          try {
            decoded = decodeURIComponent(result);
          } catch {
            // ignore malformed percent sequences
          }
          assert.equal(decoded.toLowerCase().includes('docs.google.com'), false);
        }
      },
    ),
    { numRuns: 100 },
  );
  for (const hostile of [
    'javascript:alert(1)',
    'data:text/html,x',
    'https://u:p@example.com/x',
    'https://example.com/\r\nx',
    'https://docs.google.com/document/d/abc/edit',
    'https://sub.docs.google.com/document/d/abc/edit',
    'https://docs.google.com\\document\\d\\abc',
    'https://example.com/open?url=https://docs.google.com/document/d/abc/edit',
    'https://example.com/open?url=https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2Fabc%2Fedit',
    '   ',
  ]) {
    assert.equal(getArticleLiveUrl({ live_url: hostile }), null);
  }

  // buildPublisherArticlePageUrl & buildCampaignArticlePageUrl origin & traversal safety
  const appOrigin = new URL(getPresscartAppUrl()).origin;
  const validUrlSegmentUnits = [
    ...ALPHA_NUM_CHARS,
    '-',
    '_',
    '.',
    '~',
    ' ',
    '/',
    '?',
    '#',
    '&',
    "'",
    'é',
    'ü',
    '中',
    'あ',
    '𠮷',
    '🚀',
  ];
  const validRawSegmentArb = fc.oneof(
    SAFE_SEGMENT_ARB,
    fc
      .array(fc.constantFrom(...validUrlSegmentUnits), { minLength: 1, maxLength: 20 })
      .map(units => units.join(''))
      .filter(segment => !/^\.+$/.test(segment)),
  );

  // Property A (valid segments): no try/catch — builders must succeed and round-trip every segment safely.
  fc.assert(
    fc.property(
      validRawSegmentArb,
      validRawSegmentArb,
      validRawSegmentArb,
      validRawSegmentArb,
      (teamSlug, profileId, campaignId, articleId) => {
        const pubUrl = new URL(buildPublisherArticlePageUrl(articleId));
        assert.equal(pubUrl.origin, appOrigin);
        assert.equal(pubUrl.search, '');
        assert.equal(pubUrl.hash, '');
        const pubParts = pubUrl.pathname.split('/');
        assert.equal(pubParts.length, 4);
        assert.equal(pubParts[1], 'publisher');
        assert.equal(pubParts[2], 'articles');
        assert.equal(decodeURIComponent(pubParts[3]), articleId);

        const campUrl = new URL(
          buildCampaignArticlePageUrl({ teamSlug, profileId, campaignId, articleId }),
        );
        assert.equal(campUrl.origin, appOrigin);
        assert.equal(campUrl.search, '');
        assert.equal(campUrl.hash, '');
        const campParts = campUrl.pathname.split('/');
        assert.equal(campParts.length, 8);
        assert.equal(campParts[2], 'profiles');
        assert.equal(campParts[4], 'campaigns');
        assert.equal(campParts[6], 'articles');
        assert.equal(decodeURIComponent(campParts[1]), teamSlug);
        assert.equal(decodeURIComponent(campParts[3]), profileId);
        assert.equal(decodeURIComponent(campParts[5]), campaignId);
        assert.equal(decodeURIComponent(campParts[7]), articleId);
      },
    ),
    { numRuns: 100 },
  );

  // Property B (rejected segments): empty, dot-only, and lone surrogates must always throw;
  // percent-encoded dot inputs are safely single-encoded (% -> %25) without path traversal.
  const dotOnlyArb = fc.oneof(
    fc.constant(''),
    fc.integer({ min: 1, max: 6 }).map(count => '.'.repeat(count)),
  );
  const loneSurrogateArb = fc
    .tuple(
      fc.string({ unit: fc.constantFrom(...SAFE_PATH_CHARS), maxLength: 6 }),
      fc.constantFrom('\uD800', '\uDBFF', '\uDC00', '\uDFFF'),
      fc.string({ unit: fc.constantFrom(...SAFE_PATH_CHARS), maxLength: 6 }),
    )
    .map(([prefix, surrogate, suffix]) => `${prefix}${surrogate}${suffix}`);
  const rejectedRawSegmentArb = fc.oneof(dotOnlyArb, loneSurrogateArb);
  const encodedDotSegmentArb = fc
    .array(fc.constantFrom('.', '%2e', '%2E'), { minLength: 1, maxLength: 5 })
    .map(parts => parts.join(''))
    .filter(segment => segment.includes('%'));
  const campaignPositionArb = fc.constantFrom<'teamSlug' | 'profileId' | 'campaignId' | 'articleId'>(
    'teamSlug',
    'profileId',
    'campaignId',
    'articleId',
  );
  const campaignPositionIndex: Record<'teamSlug' | 'profileId' | 'campaignId' | 'articleId', number> = {
    teamSlug: 1,
    profileId: 3,
    campaignId: 5,
    articleId: 7,
  };

  fc.assert(
    fc.property(rejectedRawSegmentArb, campaignPositionArb, (badSegment, position) => {
      assert.throws(() => buildPublisherArticlePageUrl(badSegment));
      assert.throws(() =>
        buildCampaignArticlePageUrl({
          teamSlug: 'acme',
          profileId: 'p1',
          campaignId: 'c1',
          articleId: 'a1',
          [position]: badSegment,
        }),
      );
    }),
    { numRuns: 100 },
  );

  fc.assert(
    fc.property(encodedDotSegmentArb, campaignPositionArb, (encodedDot, position) => {
      const built = new URL(
        buildCampaignArticlePageUrl({
          teamSlug: 'acme',
          profileId: 'p1',
          campaignId: 'c1',
          articleId: 'a1',
          [position]: encodedDot,
        }),
      );
      assert.equal(built.origin, appOrigin);
      assert.equal(built.search, '');
      assert.equal(built.hash, '');
      const parts = built.pathname.split('/');
      assert.equal(parts.length, 8);
      assert.equal(parts.includes('..'), false);
      assert.equal(parts.includes('.'), false);
      const part = parts[campaignPositionIndex[position]];
      assert.equal(part, encodeURIComponent(encodedDot));
      assert.equal(part.includes('%25'), true);
      assert.equal(decodeURIComponent(part), encodedDot);
    }),
    { numRuns: 60 },
  );

  for (const bad of ['', '.', '..', '...', '\uD800']) {
    assert.throws(() => buildPublisherArticlePageUrl(bad));
    assert.throws(() =>
      buildCampaignArticlePageUrl({
        teamSlug: bad,
        profileId: 'p1',
        campaignId: 'c1',
        articleId: 'a1',
      }),
    );
  }
  for (const encodedDot of ['%2e', '%2e%2e', '%2E%2E']) {
    const built = new URL(
      buildCampaignArticlePageUrl({
        teamSlug: 'acme',
        profileId: 'p1',
        campaignId: 'c1',
        articleId: encodedDot,
      }),
    );
    assert.equal(built.origin, appOrigin);
    assert.equal(built.search, '');
    assert.equal(built.hash, '');
    const parts = built.pathname.split('/');
    assert.equal(parts.length, 8);
    assert.equal(parts.includes('..'), false);
    assert.equal(parts.includes('.'), false);
    assert.equal(parts[7], encodeURIComponent(encodedDot));
    assert.equal(parts[7].includes('%25'), true);
    assert.equal(decodeURIComponent(parts[7]), encodedDot);
  }
});

test('PBT [file-upload] file-upload.ts: enforces strict base64, dot extension, MIME↔extension pairing, safe file_name, and strict Google Docs URLs', () => {
  const extToValidMimes: Record<string, ReadonlyArray<UploadFileInput['mime_type']>> = {
    jpg: ['image/jpeg', 'image/jpg'],
    jpeg: ['image/jpeg', 'image/jpg'],
    png: ['image/png'],
    pdf: ['application/pdf'],
    doc: ['application/msword'],
    docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  };
  const allExts = Object.keys(extToValidMimes);

  // MIME <-> extension pairing + valid base64 + optional data URL
  fc.assert(
    fc.property(
      SAFE_SEGMENT_ARB,
      fc.constantFrom(...allExts),
      fc.constantFrom(...ACCEPTED_UPLOAD_MIME_TYPES),
      fc.uint8Array({ minLength: 1, maxLength: 64 }),
      fc.boolean(),
      (baseName, ext, mimeType, bytes, useDataUrl) => {
        const b64 = Buffer.from(bytes).toString('base64');
        const content_base64 = useDataUrl ? `data:${mimeType};base64,${b64}` : b64;
        const file: UploadFileInput = {
          file_name: `${baseName}.${ext}`,
          mime_type: mimeType,
          content_base64,
        };
        const shouldSucceed = extToValidMimes[ext].includes(mimeType);
        if (shouldSucceed) {
          const fd = buildUploadFormData([file]);
          assert.equal(fd.getAll('files').length, 1);
        } else {
          assert.throws(() => buildUploadFormData([file]), /does not match MIME type/);
        }

        const isQuestionnaire = ['doc', 'docx', 'pdf'].includes(ext) && shouldSucceed;
        if (isQuestionnaire) {
          assert.doesNotThrow(() => assertQuestionnaireFile(file.file_name, mimeType));
        } else {
          assert.throws(() => assertQuestionnaireFile(file.file_name, mimeType));
        }
      },
    ),
    { numRuns: 100 },
  );

  // Reject hostile filenames, dotfiles, bad base64
  fc.assert(
    fc.property(
      fc.constantFrom(
        '.pdf',
        '../evil.pdf',
        'dir/file.pdf',
        'dir\\file.pdf',
        'bad\x00.pdf',
        'bad\n.pdf',
        '   ',
        'noext',
        'script.exe',
      ),
      badFileName => {
        assert.throws(() =>
          buildUploadFormData([
            {
              file_name: badFileName,
              mime_type: 'application/pdf',
              content_base64: Buffer.from('ok').toString('base64'),
            },
          ]),
        );
      },
    ),
    { numRuns: 30 },
  );

  fc.assert(
    fc.property(
      fc.constantFrom(
        '',
        '   ',
        'not!valid!base64',
        'abc', // length % 4 !== 0
        'abcde',
        'data:application/pdf,not-base64',
        '====',
      ),
      badB64 => {
        assert.throws(() =>
          buildUploadFormData([
            {
              file_name: 'valid.pdf',
              mime_type: 'application/pdf',
              content_base64: badB64,
            },
          ]),
        );
      },
    ),
    { numRuns: 30 },
  );

  // assertGoogleDocUrl
  fc.assert(
    fc.property(SAFE_SEGMENT_ARB, docId => {
      assert.doesNotThrow(() => assertGoogleDocUrl(`https://docs.google.com/document/d/${docId}/edit`));
    }),
    { numRuns: 50 },
  );
  for (const badDocUrl of [
    'http://docs.google.com/document/d/123',
    'https://drive.google.com/file/d/123',
    'https://docs.google.com.evil.com/document/d/123',
    'https://user:pass@docs.google.com/document/d/123',
    'https://user@docs.google.com/document/d/123',
    'https://docs.google.com:8443/document/d/123',
    'https://docs.google.com/document/d/123\r\n',
    'https://docs.google.com/document/d/123\u0000',
    'javascript:alert(1)',
  ]) {
    assert.throws(() => assertGoogleDocUrl(badDocUrl));
  }
});

test('PBT [team-routes, schemas] teamSlugSchema & teamRoute reject dot-only/hostile slugs and keep valid slugs under /teams/<encoded>/...', () => {
  fc.assert(
    fc.property(fc.string({ minLength: 0, maxLength: 140 }), rawSlug => {
      const parsed = teamSlugSchema.safeParse(rawSlug);
      const trimmed = rawSlug.trim();
      const hasForbidden = /[\s/\\?#%&=\u0000-\u001f\u007f]/.test(trimmed);
      const isAllDots = /^\.+$/.test(trimmed);
      const hasLoneSurrogate =
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(trimmed);
      const expectedValid =
        trimmed.length >= 1 &&
        trimmed.length <= 128 &&
        !hasForbidden &&
        !isAllDots &&
        !hasLoneSurrogate;

      assert.equal(parsed.success, expectedValid, `slug=${JSON.stringify(rawSlug)}`);
      if (parsed.success) {
        const route = teamRoute(parsed.data, '/orders/123');
        const resolved = new URL(route, 'https://api.presscart.test');
        assert.equal(resolved.origin, 'https://api.presscart.test');
        assert.equal(resolved.pathname, `/teams/${encodeURIComponent(parsed.data)}/orders/123`);
        assert.equal(resolved.search, '');
        assert.equal(resolved.hash, '');

        const bySlug = new URL(teamBySlugRoute(parsed.data), 'https://api.presscart.test');
        assert.equal(bySlug.pathname, `/teams/slug/${encodeURIComponent(parsed.data)}`);
      }
    }),
    { numRuns: 100 },
  );

  for (const hostile of ['', '   ', '.', '..', '...', ' .. ', '../admin', 'a/b', 'a?b=1', 'a#c', 'a%2fb', 'a\uD800b']) {
    assert.equal(teamSlugSchema.safeParse(hostile).success, false, `must reject ${JSON.stringify(hostile)}`);
  }
  for (const badRouteSlug of ['', '   ', '.', '..', '...', '\uD800']) {
    assert.throws(() => teamRoute(badRouteSlug, '/orders'));
    assert.throws(() => teamBySlugRoute(badRouteSlug));
  }
});

test('PBT [223b6ca, cd185c6, 99368f3, f41af68] whoami, account-name, team-details: strict key allowlists and total non-throwing parsers', async () => {
  // toWhoamiResponse (api_token vs OAuth)
  fc.assert(
    fc.property(
      fc.uuid(),
      fc.option(fc.string({ minLength: 1, maxLength: 20 }), { nil: null }),
      fc.option(fc.string({ minLength: 1, maxLength: 15 }), { nil: undefined }),
      fc.option(fc.string({ minLength: 1, maxLength: 15 }), { nil: undefined }),
      fc.option(fc.emailAddress(), { nil: undefined }),
      (sub, accountName, firstName, lastName, email) => {
        const tokenSession: TokenSessionResponse = {
          source: 'api_token',
          team_id: 'team-1',
          token_type: 'team',
          scopes: ['orders.read', 'secret.scope'],
          pro_pricing_enabled: true,
        };
        const apiTokenOut = toWhoamiResponse(tokenSession, undefined, accountName);
        assert.deepEqual(Object.keys(apiTokenOut).sort(), ['pro_pricing_enabled', 'team_id', 'token_type']);

        const authInfo: AuthInfoLike = {
          token: 'secret-jwt',
          scopes: ['profile'],
          extra: {
            source: 'mcp',
            sub,
            oauth_grant_id: 'secret-grant-id',
            oauth_client_id: 'secret-client-id',
            permissions: ['all'],
            email,
            first_name: firstName,
            last_name: lastName,
          },
        };
        const oauthOut = toWhoamiResponse(undefined, authInfo, accountName);
        const allowed = new Set(['id', 'name', 'email']);
        for (const [k, v] of Object.entries(oauthOut)) {
          assert.ok(allowed.has(k), `unexpected whoami key: ${k}`);
          assert.notEqual(v, undefined);
        }
        const expectedName = accountName || [firstName, lastName].filter(Boolean).join(' ') || email;
        assert.equal((oauthOut as { name?: string }).name, expectedName);
      },
    ),
    { numRuns: 100 },
  );

  // readAccountNameFromTeams never throws on arbitrary unknown
  fc.assert(
    fc.property(fc.anything(), unknownVal => {
      const result = readAccountNameFromTeams(unknownVal);
      assert.ok(result === null || (typeof result === 'string' && result.length > 0 && result === result.trim()));
    }),
    { numRuns: 100 },
  );

  // fetchAccountName never rejects even when fetch fails
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 400, max: 599 }), async status => {
        globalThis.fetch = (async () =>
          new Response(JSON.stringify({ error: 'boom' }), { status })) as typeof fetch;
        const name = await fetchAccountName(
          { authInfo: { token: 't', extra: { source: 'mcp', oauth_grant_id: 'g1' } } },
          {},
        );
        assert.equal(name, null);
      }),
      { numRuns: 20 },
    );
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  }

  // toTeamDetailsResponse exact 4-key allowlist
  fc.assert(
    fc.property(fc.anything(), teamVal => {
      const details = toTeamDetailsResponse(teamVal);
      assert.deepEqual(
        Object.keys(details).sort(),
        ['billing_email', 'contact_email', 'name', 'type'],
      );
    }),
    { numRuns: 100 },
  );
});

test('PBT [8a5be83, e2e699b] query-filters.ts: appendQueryFilters is pure, omits null/undefined, and expands scalars, arrays, and ranges', () => {
  const scalarArb = fc.oneof(fc.string({ maxLength: 16 }), fc.integer({ min: -1000, max: 1000 }), fc.boolean());
  const rangeArb = fc.record(
    {
      min: fc.option(fc.integer({ min: 0, max: 500 }), { nil: undefined }),
      max: fc.option(fc.integer({ min: 0, max: 500 }), { nil: undefined }),
    },
    { requiredKeys: [] },
  );
  const filterValueArb = fc.oneof(
    scalarArb,
    fc.array(scalarArb, { maxLength: 4 }),
    rangeArb,
    fc.constant(null),
    fc.constant(undefined),
  );

  fc.assert(
    fc.property(
      fc.dictionary(VALID_IDENT_ARB, scalarArb, { maxKeys: 4 }),
      fc.dictionary(VALID_IDENT_ARB, filterValueArb, { maxKeys: 5 }),
      (query, filters) => {
        const beforeSnapshot = JSON.stringify(query);
        const result = appendQueryFilters(query as QueryParams, filters as QueryFilters);
        assert.equal(JSON.stringify(query), beforeSnapshot, 'query must not be mutated');

        for (const [k, v] of Object.entries(query)) {
          if (!Object.hasOwn(result, k) || !k.startsWith('filters[')) {
            assert.equal(result[k], v);
          }
        }

        for (const [k, v] of Object.entries(filters)) {
          if (v === null || v === undefined) {
            assert.equal(Object.hasOwn(result, `filters[${k}]`), false);
          } else if (Array.isArray(v)) {
            v.forEach((item, index) => {
              assert.equal(result[`filters[${k}][${index}]`], item);
            });
          } else if (typeof v === 'object') {
            for (const [subKey, subVal] of Object.entries(v)) {
              if (subVal === null || subVal === undefined) {
                assert.equal(Object.hasOwn(result, `filters[${k}][${subKey}]`), false);
              } else {
                assert.equal(result[`filters[${k}][${subKey}]`], subVal);
              }
            }
          } else {
            assert.equal(result[`filters[${k}]`], v);
          }
        }
      },
    ),
    { numRuns: 100 },
  );
});

test('PBT [7ea98d2, 06c6e9e] env.ts: booleanEnvSchema exact acceptance set and optionalTrimmedEnvSchema blank-to-undefined normalization', () => {
  const acceptedTrue = new Set<unknown>([true, 'true', '1']);
  const acceptedFalse = new Set<unknown>([false, 'false', '0']);

  fc.assert(
    fc.property(
      fc.oneof(
        fc.boolean(),
        fc.string({ maxLength: 16 }),
        fc.constantFrom('true', 'false', '1', '0', 'TRUE', 'FALSE', 'yes', 'no', ' true ', '', '2'),
        fc.integer(),
        fc.constant(null),
        fc.constant(undefined),
      ),
      raw => {
        const parsed = booleanEnvSchema.safeParse(raw);
        if (acceptedTrue.has(raw)) {
          assert.equal(parsed.success, true);
          if (parsed.success) assert.equal(parsed.data, true);
        } else if (acceptedFalse.has(raw)) {
          assert.equal(parsed.success, true);
          if (parsed.success) assert.equal(parsed.data, false);
        } else {
          assert.equal(parsed.success, false, `should reject ${JSON.stringify(raw)}`);
        }
      },
    ),
    { numRuns: 100 },
  );

  fc.assert(
    fc.property(
      fc.oneof(
        fc.string({ maxLength: 32 }),
        fc.string({ unit: fc.constantFrom(' ', '\t', '\n', '\r'), maxLength: 10 }),
        fc.constant(undefined),
        fc.integer(),
        fc.boolean(),
        fc.constant(null),
      ),
      raw => {
        const parsed = optionalTrimmedEnvSchema.safeParse(raw);
        if (raw === undefined) {
          assert.equal(parsed.success, true);
          if (parsed.success) assert.equal(parsed.data, undefined);
        } else if (typeof raw === 'string') {
          assert.equal(parsed.success, true);
          const trimmed = raw.trim();
          if (parsed.success) {
            assert.equal(parsed.data, trimmed.length === 0 ? undefined : trimmed);
          }
        } else {
          assert.equal(parsed.success, false);
        }
      },
    ),
    { numRuns: 100 },
  );
});

test('PBT [3e98bc1] tool-context.ts: missing MCP_INTERNAL_AUTH_TOKEN error never leaks env var name', () => {
  const savedToken = env.MCP_INTERNAL_AUTH_TOKEN;
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    (env as { MCP_INTERNAL_AUTH_TOKEN: string | undefined }).MCP_INTERNAL_AUTH_TOKEN = undefined;

    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 36 }),
        fc.string({ minLength: 1, maxLength: 36 }),
        (token, grantId) => {
          let caught: unknown;
          try {
            createPresscartApiClient(
              { authInfo: { token, extra: { source: 'mcp', oauth_grant_id: grantId } } },
              {},
            );
          } catch (error) {
            caught = error;
          }
          assert.ok(caught instanceof Error);
          assert.equal(
            caught.message,
            'Unable to complete this request right now. Please try again later.',
          );
          assert.equal(caught.message.includes('MCP_INTERNAL_AUTH_TOKEN'), false);
          assert.equal(caught.message.includes('TOKEN'), false);
        },
      ),
      { numRuns: 100 },
    );
  } finally {
    (env as { MCP_INTERNAL_AUTH_TOKEN: string | undefined }).MCP_INTERNAL_AUTH_TOKEN = savedToken;
    console.error = originalConsoleError;
  }
});
