import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HttpBodyError, decodeStrictUtf8, readBoundedBytes } from './http-body.js';

function streamFromChunks(chunks: ReadonlyArray<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

test('readBoundedBytes reads multi-chunk Web streams up to the exact byte limit', async () => {
  const encoder = new TextEncoder();
  const message = new Response(
    streamFromChunks([encoder.encode('hello '), encoder.encode('world')]),
  );

  const bytes = await readBoundedBytes(message, { maxBytes: 11 });
  assert.equal(decodeStrictUtf8(bytes), 'hello world');
});

test('readBoundedBytes returns empty Uint8Array when body is null and Content-Length is within limit', async () => {
  const request = new Request('https://mcp.presscart.test/mcp', { method: 'GET' });
  const bytes = await readBoundedBytes(request, { maxBytes: 16 });
  assert.equal(bytes.byteLength, 0);
});

test('readBoundedBytes rejects early via Content-Length pre-check before reading the stream', async () => {
  let readAttempted = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        readAttempted = true;
      },
    },
    { highWaterMark: 0 },
  );
  const response = new Response(body, {
    headers: { 'content-length': '65' },
  });

  await assert.rejects(
    () => readBoundedBytes(response, { maxBytes: 64 }),
    (error: unknown) => error instanceof HttpBodyError && error.code === 'too_large',
  );
  assert.equal(readAttempted, false);
  assert.equal(response.bodyUsed, false);
});

test('readBoundedBytes enforces strictContentLength when enabled and ignores non-numeric Content-Length otherwise', async () => {
  const invalidHeaderResponse = new Response('ok', {
    headers: { 'content-length': 'not-a-number' },
  });
  await assert.rejects(
    () => readBoundedBytes(invalidHeaderResponse, { maxBytes: 64, strictContentLength: true }),
    (error: unknown) => error instanceof HttpBodyError && error.code === 'invalid_content_length',
  );

  const negativeHeaderResponse = new Response('ok', {
    headers: { 'content-length': '-1' },
  });
  await assert.rejects(
    () => readBoundedBytes(negativeHeaderResponse, { maxBytes: 64, strictContentLength: true }),
    (error: unknown) => error instanceof HttpBodyError && error.code === 'invalid_content_length',
  );

  const nonStrictResponse = new Response('ok', {
    headers: { 'content-length': 'invalid' },
  });
  const bytes = await readBoundedBytes(nonStrictResponse, { maxBytes: 64 });
  assert.equal(decodeStrictUtf8(bytes), 'ok');
});

test('readBoundedBytes enforces streaming byte cap and cancels the stream when exceeded', async () => {
  let cancelled = false;
  let count = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      count += 1;
      controller.enqueue(new Uint8Array(10));
      if (count >= 5) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(body);

  await assert.rejects(
    () => readBoundedBytes(response, { maxBytes: 15 }),
    (error: unknown) => error instanceof HttpBodyError && error.code === 'too_large',
  );
  assert.equal(cancelled, true);
  assert.equal(count, 2);
});

test('readBoundedBytes wraps stream failures as stream_error while preserving cause', async () => {
  const timeoutError = new DOMException('timed out', 'TimeoutError');
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(timeoutError);
    },
  });
  const response = new Response(body);

  await assert.rejects(
    () => readBoundedBytes(response, { maxBytes: 1024 }),
    (error: unknown) =>
      error instanceof HttpBodyError &&
      error.code === 'stream_error' &&
      error.cause === timeoutError,
  );
});

test('decodeStrictUtf8 decodes valid UTF-8 and rejects invalid byte sequences', () => {
  const valid = new TextEncoder().encode('Presscart MCP ✓');
  assert.equal(decodeStrictUtf8(valid), 'Presscart MCP ✓');

  const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
  assert.throws(
    () => decodeStrictUtf8(invalidUtf8),
    (error: unknown) => error instanceof HttpBodyError && error.code === 'invalid_utf8',
  );
});
