import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  HttpBodyError,
  decodeStrictUtf8,
  readBoundedBytes,
  wrapReadableStreamWithSettlement,
} from './http-body.js';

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

test('wrapReadableStreamWithSettlement streams all chunks and settles once on normal completion', async () => {
  const encoder = new TextEncoder();
  let settledCount = 0;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });

  const wrapped = wrapReadableStreamWithSettlement(body, () => {
    settledCount += 1;
  });

  const reader = wrapped.getReader();
  controller.enqueue(encoder.encode('data: 1\n\n'));
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.equal(decodeStrictUtf8(first.value), 'data: 1\n\n');
  assert.equal(settledCount, 0);

  controller.enqueue(encoder.encode('data: 2\n\n'));
  controller.close();

  const second = await reader.read();
  assert.equal(second.done, false);
  assert.equal(decodeStrictUtf8(second.value), 'data: 2\n\n');

  const third = await reader.read();
  assert.equal(third.done, true);
  assert.equal(settledCount, 1);
});

test('wrapReadableStreamWithSettlement propagates stream errors and settles once', async () => {
  let settledCount = 0;
  const upstreamError = new Error('upstream boom');
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(upstreamError);
    },
  });

  const wrapped = wrapReadableStreamWithSettlement(body, () => {
    settledCount += 1;
  });

  await assert.rejects(() => new Response(wrapped).text(), error => error === upstreamError);
  assert.equal(settledCount, 1);
});

test('wrapReadableStreamWithSettlement waits for gated async cancel cleanup while pull is in flight', async () => {
  const events: string[] = [];
  let cancelReason: unknown;
  let signalPullStarted!: () => void;
  const pullStarted = new Promise<void>(resolve => {
    signalPullStarted = resolve;
  });
  let signalCleanupStarted!: () => void;
  const cleanupStarted = new Promise<void>(resolve => {
    signalCleanupStarted = resolve;
  });
  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => {
    releaseGate = resolve;
  });

  try {
    const body = new ReadableStream<Uint8Array>({
      pull() {
        signalPullStarted();
      },
      async cancel(reason) {
        cancelReason = reason;
        events.push('cleanup started');
        signalCleanupStarted();
        await gate;
        events.push('cleanup completed');
      },
    });

    const wrapped = wrapReadableStreamWithSettlement(body, () => {
      events.push('settled');
    });

    const reader = wrapped.getReader();
    const pendingRead = reader.read();
    await pullStarted;

    const cancellation = reader.cancel('client disconnected');
    await cleanupStarted;
    assert.deepEqual(await pendingRead, { value: undefined, done: true });

    await Promise.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['cleanup started']);

    releaseGate();
    await cancellation;

    assert.equal(cancelReason, 'client disconnected');
    assert.deepEqual(events, ['cleanup started', 'cleanup completed', 'settled']);
  } finally {
    releaseGate();
  }
});

test('wrapReadableStreamWithSettlement settles once after async cancel rejection and handles concurrent pull rejection', async () => {
  // Case 1: underlying cancel() rejects after a gated delay while a pull() is in flight.
  const events: string[] = [];
  let signalPullStarted!: () => void;
  const pullStarted = new Promise<void>(resolve => {
    signalPullStarted = resolve;
  });
  let signalCleanupStarted!: () => void;
  const cleanupStarted = new Promise<void>(resolve => {
    signalCleanupStarted = resolve;
  });
  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => {
    releaseGate = resolve;
  });

  try {
    const body = new ReadableStream<Uint8Array>({
      pull() {
        signalPullStarted();
      },
      async cancel() {
        events.push('cleanup started');
        signalCleanupStarted();
        await gate;
        events.push('cleanup throwing');
        throw new Error('cancel cleanup failed');
      },
    });

    const wrapped = wrapReadableStreamWithSettlement(body, () => {
      events.push('settled');
    });

    const reader = wrapped.getReader();
    const pendingRead = reader.read();
    await pullStarted;

    const cancellation = reader.cancel('abort');
    await cleanupStarted;
    assert.deepEqual(await pendingRead, { value: undefined, done: true });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['cleanup started']);

    releaseGate();
    await cancellation;
    assert.deepEqual(events, ['cleanup started', 'cleanup throwing', 'settled']);
  } finally {
    releaseGate();
  }

  // Case 2: underlying stream errors in the same tick cancel() is called while pull() is awaiting read().
  let innerController!: ReadableStreamDefaultController<Uint8Array>;
  let settledCount = 0;
  let signalRacePull!: () => void;
  const racePull = new Promise<void>(resolve => {
    signalRacePull = resolve;
  });

  const raceBody = new ReadableStream<Uint8Array>({
    start(controller) {
      innerController = controller;
    },
    pull() {
      signalRacePull();
    },
  });

  const wrappedRace = wrapReadableStreamWithSettlement(raceBody, () => {
    settledCount += 1;
  });

  const raceReader = wrappedRace.getReader();
  const racePendingRead = raceReader.read();
  await racePull;

  innerController.error(new Error('late stream failure'));
  const raceCancel = raceReader.cancel('client gone');

  assert.deepEqual(await racePendingRead, { value: undefined, done: true });
  await raceCancel;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(settledCount, 1);
});
