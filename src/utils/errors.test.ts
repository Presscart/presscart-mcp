import test from 'node:test';
import assert from 'node:assert/strict';

import { PresscartApiError } from '../api.js';
import { formatServerError } from './errors.js';

test('formats unauthorized upstream API errors as fail-safe client messages', () => {
  const error = new PresscartApiError('Presscart API request failed: 401 Unauthorized', 401, {
    detail: 'internal upstream body',
  });

  assert.equal(formatServerError(error), 'Unauthorized');
});

test('does not expose unexpected error details by default', () => {
  assert.equal(formatServerError(new Error('database password leaked')), 'Internal server error');
});

test('can expose intentionally public HTTP error messages', () => {
  assert.equal(
    formatServerError(new Error('Bad Request: Mcp-Session-Id header is required'), {
      exposeMessage: true,
    }),
    'Bad Request: Mcp-Session-Id header is required'
  );
});

test('fails closed on non-4xx PresscartApiError statuses such as 3xx redirects', () => {
  const redirectError = new PresscartApiError(
    'Presscart API request failed: 302 upstream-secret-detail',
    302,
    null
  );

  assert.equal(formatServerError(redirectError), 'Internal server error');
});

test('preserves sanitized 4xx PresscartApiError messages outside 401/403/404', () => {
  const validationError = new PresscartApiError(
    'Presscart API request failed: 400 Bad Request: invalid fields: name',
    400,
    null
  );

  assert.equal(
    formatServerError(validationError),
    'Presscart API request failed: 400 Bad Request: invalid fields: name'
  );
});
