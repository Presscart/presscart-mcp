import { CONTAINER_PORT } from './forwarding.js';

/** The parts of a platform container that the readiness helpers use. */
export interface ReadinessContainer {
  readonly running: boolean;
  getTcpPort(port: number): { fetch(input: string, options?: RequestInit): Promise<Response> };
  monitor(): Promise<void>;
  destroy(reason?: unknown): Promise<void>;
}

/** How long readiness keeps probing the port, how long it waits between probes, and how long each probe may take. */
export interface ReadinessTiming {
  timeoutMilliseconds: number;
  retryDelayMilliseconds: number;
  requestTimeoutMilliseconds: number;
}

/** Options for waiting on container readiness, including timing overrides and an optional sleeper for tests. */
export interface WaitForReadyContainerOptions extends Partial<ReadinessTiming> {
  sleep?: (ms: number) => Promise<void>;
}

/** Probes for up to one minute with exponential backoff capped at 200 milliseconds; each probe is allowed one second. */
const INITIAL_RETRY_DELAY_MILLISECONDS = 20;
const DEFAULT_READINESS_TIMING: ReadinessTiming = {
  timeoutMilliseconds: 60_000,
  retryDelayMilliseconds: 200,
  requestTimeoutMilliseconds: 1000,
};

/** Resolves once the container answers HTTP (<500) on its port before the deadline, and rejects early if the container exits. */
async function waitForPort(
  container: ReadinessContainer,
  timing: ReadinessTiming,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  const port = container.getTcpPort(CONTAINER_PORT);
  const deadline = Date.now() + timing.timeoutMilliseconds;
  const maxRetryDelay = Math.max(0, timing.retryDelayMilliseconds);
  let retryDelay = Math.min(INITIAL_RETRY_DELAY_MILLISECONDS, maxRetryDelay);
  let lastError: unknown;

  // The Workers clock advances only across I/O, which every probe and wait performs.
  while (Date.now() < deadline) {
    // A container that has exited will never answer, so probing stops here.
    if (!container.running) {
      throw new Error(`presscart-mcp exited before it answered on port ${CONTAINER_PORT}.`, { cause: lastError });
    }
    try {
      // Any non-5xx HTTP answer means Express is listening, because its host check answers 403 here.
      const response = await port.fetch('http://container/health', {
        signal: AbortSignal.timeout(timing.requestTimeoutMilliseconds),
      });
      await response.body?.cancel();
      if (response.status < 500) return;
      lastError = new Error(`presscart-mcp readiness probe returned HTTP ${response.status}.`);
    } catch (error) {
      lastError = error;
    }

    if (!container.running) {
      throw new Error(`presscart-mcp exited before it answered on port ${CONTAINER_PORT}.`, { cause: lastError });
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(retryDelay, remaining));
    retryDelay = Math.min(retryDelay * 2, maxRetryDelay);
  }

  throw new Error(`presscart-mcp did not answer on port ${CONTAINER_PORT}.`, { cause: lastError });
}

/** Stops the container and resolves once it has exited. */
export async function stopContainer(container: ReadinessContainer, reason: string): Promise<void> {
  const exited = container.monitor().catch(() => undefined);
  await container.destroy(reason);
  await exited;
}

/** Resolves once the container is ready, and stops a container that is still running when it never became ready. */
export async function waitForReadyContainer(
  container: ReadinessContainer,
  options: WaitForReadyContainerOptions = {}
): Promise<void> {
  const timing: ReadinessTiming = {
    timeoutMilliseconds: options.timeoutMilliseconds ?? DEFAULT_READINESS_TIMING.timeoutMilliseconds,
    retryDelayMilliseconds:
      options.retryDelayMilliseconds ?? DEFAULT_READINESS_TIMING.retryDelayMilliseconds,
    requestTimeoutMilliseconds:
      options.requestTimeoutMilliseconds ?? DEFAULT_READINESS_TIMING.requestTimeoutMilliseconds,
  };
  const sleep = options.sleep ?? wait;

  try {
    await waitForPort(container, timing, sleep);
  } catch (error) {
    // The next request would otherwise reuse a container that never answered.
    if (container.running) {
      // A failed stop is only logged, so the caller still sees why readiness failed.
      await stopContainer(container, 'did not become ready').catch(stopError => {
        console.error('presscart-mcp container could not be stopped.', stopError);
      });
    }
    throw error;
  }
}

function wait(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}
