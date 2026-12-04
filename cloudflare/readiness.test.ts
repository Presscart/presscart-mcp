import test from 'node:test';
import assert from 'node:assert/strict';

import { CONTAINER_PORT } from './forwarding.js';
import { stopContainer, waitForReadyContainer, type ReadinessContainer } from './readiness.js';

const fastTiming = { timeoutMilliseconds: 200, retryDelayMilliseconds: 5, requestTimeoutMilliseconds: 50 };

function createFakeContainer(answer: (attempt: number) => Promise<Response>) {
  const calls = { probes: [] as string[], ports: [] as number[], destroyed: [] as unknown[] };
  let exit: () => void = () => {};
  const exited = new Promise<void>(resolve => {
    exit = resolve;
  });
  const container: ReadinessContainer & { running: boolean } = {
    running: true,
    getTcpPort(port) {
      calls.ports.push(port);
      return {
        fetch(input) {
          calls.probes.push(input);
          return answer(calls.probes.length);
        },
      };
    },
    monitor: () => exited,
    async destroy(reason) {
      calls.destroyed.push(reason);
      container.running = false;
      exit();
    },
  };
  return { container, calls };
}

test('resolves once the container answers on its port, even with a non-2xx status', async () => {
  const { container, calls } = createFakeContainer(async attempt => {
    if (attempt < 3) throw new Error('connection refused');
    return new Response('forbidden', { status: 403 });
  });

  await waitForReadyContainer(container, fastTiming);

  assert.deepEqual(calls.ports, [CONTAINER_PORT]);
  assert.equal(calls.probes.length, 3);
  assert.equal(calls.probes[0], 'http://container/health');
  assert.deepEqual(calls.destroyed, []);
});

test('stops a running container that never answers and rejects', async () => {
  const { container, calls } = createFakeContainer(async () => {
    throw new Error('connection refused');
  });

  await assert.rejects(waitForReadyContainer(container, fastTiming), /did not answer on port 8080/);

  assert.deepEqual(calls.destroyed, ['did not become ready']);
  assert.equal(container.running, false);
});

test('rejects early without stopping when the container has already exited', async () => {
  const { container, calls } = createFakeContainer(async () => {
    container.running = false;
    throw new Error('connection refused');
  });

  await assert.rejects(waitForReadyContainer(container, fastTiming), /exited before it answered/);

  assert.equal(calls.probes.length, 1);
  assert.deepEqual(calls.destroyed, []);
});

test('stopContainer destroys the container and waits for it to exit', async () => {
  const { container, calls } = createFakeContainer(async () => new Response('ok'));

  await stopContainer(container, 'settings changed');

  assert.deepEqual(calls.destroyed, ['settings changed']);
  assert.equal(container.running, false);
});

test('retries HTTP 5xx readiness probes until a non-5xx response arrives', async () => {
  const statuses = [503, 500, 403];
  const { container, calls } = createFakeContainer(async attempt => {
    const status = statuses[attempt - 1] ?? 503;
    return new Response('probe', { status });
  });

  await waitForReadyContainer(container, fastTiming);

  assert.equal(calls.probes.length, 3);
  assert.deepEqual(calls.destroyed, []);
});

test('stops the container and rejects when readiness only receives HTTP 5xx responses', async () => {
  const { container, calls } = createFakeContainer(async () => new Response('starting', { status: 503 }));

  await assert.rejects(waitForReadyContainer(container, fastTiming), /did not answer on port 8080/);

  assert.deepEqual(calls.destroyed, ['did not become ready']);
  assert.equal(container.running, false);
});

test('uses fast exponential backoff before reaching max retryDelayMilliseconds', async () => {
  const { container, calls } = createFakeContainer(async attempt => {
    if (attempt < 4) throw new Error('connection refused');
    return new Response('ok', { status: 200 });
  });

  const startedAt = Date.now();
  await waitForReadyContainer(container, {
    timeoutMilliseconds: 1_000,
    retryDelayMilliseconds: 200,
    requestTimeoutMilliseconds: 50,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(calls.probes.length, 4);
  // 3 retries with 20ms + 40ms + 80ms = 140ms, far below 3 * 200ms = 600ms fixed delay.
  assert.ok(elapsedMs < 400, `expected exponential backoff < 400ms, got ${elapsedMs}ms`);
});
