import test from 'node:test';
import assert from 'node:assert/strict';

import { CONTAINER_PORT } from './forwarding.js';
import {
  McpContainerController,
  stopContainer,
  waitForReadyContainer,
  type ContainerHostState,
  type ManagedContainer,
  type ReadinessContainer,
} from './readiness.js';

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

test('uses deterministic exponential backoff and caps at retryDelayMilliseconds', async () => {
  const delays: number[] = [];
  const { container, calls } = createFakeContainer(async attempt => {
    if (attempt < 4) throw new Error('connection refused');
    return new Response('ok', { status: 200 });
  });

  await waitForReadyContainer(container, {
    timeoutMilliseconds: 10_000,
    retryDelayMilliseconds: 200,
    requestTimeoutMilliseconds: 50,
    sleep: async ms => {
      delays.push(ms);
    },
  });

  assert.equal(calls.probes.length, 4);
  assert.deepEqual(delays, [20, 40, 80]);

  const cappedDelays: number[] = [];
  const capped = createFakeContainer(async attempt => {
    if (attempt < 7) throw new Error('connection refused');
    return new Response('ok', { status: 200 });
  });

  await waitForReadyContainer(capped.container, {
    timeoutMilliseconds: 10_000,
    retryDelayMilliseconds: 100,
    requestTimeoutMilliseconds: 50,
    sleep: async ms => {
      cappedDelays.push(ms);
    },
  });

  assert.equal(capped.calls.probes.length, 7);
  assert.deepEqual(cappedDelays, [20, 40, 80, 100, 100, 100]);
});

test('stops a previously healthy running container whose HTTP listener wedges', async () => {
  let wedged = false;
  const { container, calls } = createFakeContainer(async () => {
    if (wedged) throw new Error('connection refused');
    return new Response('ok', { status: 200 });
  });

  // Container initially answers readiness cleanly and stays running.
  await waitForReadyContainer(container, fastTiming);
  assert.equal(container.running, true);
  assert.deepEqual(calls.destroyed, []);

  // Later, its HTTP listener stops accepting connections while the container process stays running.
  wedged = true;
  await assert.rejects(waitForReadyContainer(container, fastTiming), /did not answer on port 8080/);

  assert.deepEqual(calls.destroyed, ['did not become ready']);
  assert.equal(container.running, false);
});

function createFakeManagedContainerHost(
  handleFetch: (input: Request | string, generation: number) => Promise<Response>,
) {
  let generation = 0;
  let running = false;
  let exitCurrent: () => void = () => {};
  let exitedPromise = Promise.resolve();
  const storageMap = new Map<string, unknown>();
  const calls = {
    starts: 0,
    healthProbes: 0,
    forwardedUrls: [] as string[],
    destroyed: [] as unknown[],
    inactivityTimeouts: [] as number[],
  };

  const container: ManagedContainer = {
    get running() {
      return running;
    },
    start() {
      calls.starts += 1;
      generation += 1;
      running = true;
      exitedPromise = new Promise<void>(resolve => {
        exitCurrent = resolve;
      });
    },
    async setInactivityTimeout(durationMs) {
      calls.inactivityTimeouts.push(durationMs);
    },
    getTcpPort(port) {
      assert.equal(port, CONTAINER_PORT);
      return {
        fetch(input) {
          if (typeof input === 'string') {
            calls.healthProbes += 1;
          } else {
            calls.forwardedUrls.push(input.url);
          }
          return handleFetch(input, generation);
        },
      };
    },
    monitor: () => exitedPromise,
    async destroy(reason) {
      calls.destroyed.push(reason);
      running = false;
      exitCurrent();
    },
  };

  const state: ContainerHostState = {
    container,
    storage: {
      async get<T>(key: string) {
        return storageMap.get(key) as T | undefined;
      },
      async put(key: string, value: string) {
        storageMap.set(key, value);
      },
    },
    blockConcurrencyWhile: callback => callback(),
  };

  return { container, state, calls };
}

test('McpContainerController recovers from a wedged running container via fetch -> failure -> re-probe -> stop -> restart', async () => {
  let wedged = false;
  const { container, state, calls } = createFakeManagedContainerHost(async (input, generation) => {
    // Only generation 1 wedges; generation 2 is freshly started and healthy.
    if (generation === 1 && wedged) {
      throw new Error('connection refused');
    }
    if (typeof input === 'string') {
      return new Response('ok', { status: 200 });
    }
    return new Response(`ok-gen-${generation}`, { status: 200 });
  });

  const controller = new McpContainerController(
    state,
    { PRESSCART_API_URL: 'https://api.presscart.test' },
    { readiness: fastTiming },
  );

  const originalError = console.error;
  console.error = () => {};
  try {
    // 1. Initial request starts generation 1 and succeeds.
    const first = await controller.fetch(new Request('https://mcp.presscart.test/mcp'));
    assert.equal(first.status, 200);
    assert.equal(await first.text(), 'ok-gen-1');
    assert.equal(calls.starts, 1);
    assert.equal(calls.healthProbes, 1);

    // 2. Generation 1's HTTP listener wedges while the container stays running.
    wedged = true;
    const failedForward = await controller.fetch(new Request('https://mcp.presscart.test/mcp'));
    assert.equal(failedForward.status, 503);
    assert.equal(container.running, true);
    assert.deepEqual(calls.destroyed, []);

    // 3. Next request re-probes readiness because ready was cleared, detects the wedged listener, and stops the container.
    const probesBeforeRecovery = calls.healthProbes;
    const recoveryProbeFailure = await controller.fetch(new Request('https://mcp.presscart.test/mcp'));
    assert.equal(recoveryProbeFailure.status, 503);
    assert.ok(calls.healthProbes > probesBeforeRecovery);
    assert.deepEqual(calls.destroyed, ['did not become ready']);
    assert.equal(container.running, false);

    // 4. Following request starts generation 2 cleanly and succeeds.
    const recovered = await controller.fetch(new Request('https://mcp.presscart.test/mcp'));
    assert.equal(recovered.status, 200);
    assert.equal(await recovered.text(), 'ok-gen-2');
    assert.equal(calls.starts, 2);
    assert.equal(container.running, true);
  } finally {
    console.error = originalError;
  }
});

test('McpContainerController does not clear ready when a forwarded request fails due to client abort', async () => {
  let failNextForward = false;
  const { container, state, calls } = createFakeManagedContainerHost(async input => {
    if (typeof input === 'string') {
      return new Response('ok', { status: 200 });
    }
    if (failNextForward) {
      failNextForward = false;
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    return new Response('ok', { status: 200 });
  });

  const controller = new McpContainerController(
    state,
    { PRESSCART_API_URL: 'https://api.presscart.test' },
    { readiness: fastTiming },
  );

  const originalError = console.error;
  console.error = () => {};
  try {
    const initial = await controller.fetch(new Request('https://mcp.presscart.test/mcp'));
    assert.equal(initial.status, 200);
    assert.equal(calls.starts, 1);
    assert.equal(calls.healthProbes, 1);

    const abortController = new AbortController();
    const abortedRequest = new Request('https://mcp.presscart.test/mcp', {
      signal: abortController.signal,
    });
    abortController.abort();
    failNextForward = true;

    const abortedResponse = await controller.fetch(abortedRequest);
    assert.equal(abortedResponse.status, 503);
    assert.equal(container.running, true);
    assert.deepEqual(calls.destroyed, []);

    // Next request must forward directly without re-probing readiness or restarting the container.
    const followUp = await controller.fetch(new Request('https://mcp.presscart.test/mcp'));
    assert.equal(followUp.status, 200);
    assert.equal(calls.starts, 1);
    assert.equal(calls.healthProbes, 1);
    assert.deepEqual(calls.destroyed, []);
  } finally {
    console.error = originalError;
  }
});
