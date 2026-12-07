import {
  CONTAINER_PORT,
  getContainerEnvironment,
  getContainerUrl,
  getEnvironmentFingerprint,
  getForwardedHeaders,
} from './forwarding.js';

// Six hours is Cloudflare's maximum inactivity timeout.
const INACTIVITY_TIMEOUT_MILLISECONDS = 6 * 60 * 60 * 1000;
const FINGERPRINT_STORAGE_KEY = 'environment-fingerprint';

/** The parts of a platform container that the readiness helpers use. */
export interface ReadinessContainer {
  readonly running: boolean;
  getTcpPort(port: number): { fetch(input: string, options?: RequestInit): Promise<Response> };
  monitor(): Promise<void>;
  destroy(reason?: unknown): Promise<void>;
}

/** Full container control surface used by McpContainerController. */
export interface ManagedContainer extends ReadinessContainer {
  start(options?: { enableInternet?: boolean; env?: Record<string, string> }): void;
  setInactivityTimeout(durationMs: number): Promise<void>;
  getTcpPort(port: number): {
    fetch(input: Request | string, options?: RequestInit): Promise<Response>;
  };
}

/** Minimal Durable Object storage surface used to track environment fingerprints. */
export interface ContainerStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: string): Promise<void>;
}

/** Minimal Durable Object state surface needed by McpContainerController. */
export interface ContainerHostState {
  readonly container?: ManagedContainer;
  readonly storage: ContainerStorage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

/** Options for McpContainerController, allowing readiness/timeout overrides in tests. */
export interface McpContainerControllerOptions {
  readiness?: WaitForReadyContainerOptions;
  inactivityTimeoutMilliseconds?: number;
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

function getUnavailableResponse(): Response {
  return new Response('Service is unavailable, try again shortly.', {
    status: 503,
    headers: { 'Retry-After': '5', 'Content-Type': 'text/plain' },
  });
}

/** Coordinates container startup, readiness probing, request forwarding, and wedged-container recovery. */
export class McpContainerController {
  private readonly state: ContainerHostState;
  private readonly environment: object;
  private readonly readinessOptions: WaitForReadyContainerOptions | undefined;
  private readonly inactivityTimeoutMilliseconds: number;
  private starting: Promise<void> | undefined;
  private ready = false;
  private containerGeneration = 0;
  private inactivityTimeoutSet = false;

  constructor(
    state: ContainerHostState,
    environment: object,
    options: McpContainerControllerOptions = {}
  ) {
    this.state = state;
    this.environment = environment;
    this.readinessOptions = options.readiness;
    this.inactivityTimeoutMilliseconds =
      options.inactivityTimeoutMilliseconds ?? INACTIVITY_TIMEOUT_MILLISECONDS;

    const container = this.getContainer();
    // A restarted Durable Object loses its exit watcher and inactivity timeout, so a running container gets both again.
    if (container.running) {
      this.watchContainer();
      void state.blockConcurrencyWhile(async () => {
        await container.setInactivityTimeout(this.inactivityTimeoutMilliseconds);
        this.inactivityTimeoutSet = true;
      });
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (!this.ready || !this.getContainer().running) {
      this.starting ??= this.startContainer().finally(() => {
        this.starting = undefined;
      });
      try {
        await this.starting;
      } catch (error) {
        console.error('presscart-mcp container failed to start.', error);
        return getUnavailableResponse();
      }
    }

    const forwarded = new Request(getContainerUrl(request.url), {
      method: request.method,
      headers: getForwardedHeaders(request.url, request.headers),
      body: request.body,
      // Redirects belong to the client, such as the OAuth hand-off to Supabase.
      redirect: 'manual',
    });
    try {
      return await this.getContainer().getTcpPort(CONTAINER_PORT).fetch(forwarded);
    } catch (error) {
      if (!this.getContainer().running) {
        this.ready = false;
        this.inactivityTimeoutSet = false;
      } else if (!request.signal.aborted) {
        // The container is still running, but forwarding failed for a non-abort reason
        // (for example, its HTTP listener stopped accepting connections). Force the next
        // request to re-probe readiness and stop/restart the container if it is wedged.
        this.ready = false;
      }
      console.error('presscart-mcp container request failed.', error);
      return getUnavailableResponse();
    }
  }

  private getContainer(): ManagedContainer {
    const container = this.state.container;
    if (!container) throw new Error('McpContainer is not bound to a container.');
    return container;
  }

  private watchContainer(): void {
    const generation = ++this.containerGeneration;
    // When the container exits for any reason, the next request starts it again.
    // Guarded by containerGeneration so a stale exit monitor from a replaced container
    // can never clear readiness for a newly started container.
    this.getContainer()
      .monitor()
      .catch(() => undefined)
      .then(() => {
        if (this.containerGeneration !== generation) return;
        this.ready = false;
        this.inactivityTimeoutSet = false;
      });
  }

  private async startContainer(): Promise<void> {
    this.ready = false;
    const container = this.getContainer();
    const environment = getContainerEnvironment(this.environment);
    const fingerprint = await getEnvironmentFingerprint(environment);
    const startedWith = await this.state.storage.get<string>(FINGERPRINT_STORAGE_KEY);

    if (container.running && startedWith !== fingerprint) {
      // Settings changed since this container started, so it restarts with the new ones.
      await stopContainer(container, 'settings changed');
      this.inactivityTimeoutSet = false;
    }

    if (!container.running) {
      container.start({ enableInternet: true, env: environment });
      this.watchContainer();
      this.inactivityTimeoutSet = false;
    }

    if (!this.inactivityTimeoutSet) {
      await container.setInactivityTimeout(this.inactivityTimeoutMilliseconds);
      this.inactivityTimeoutSet = true;
    }

    try {
      await waitForReadyContainer(container, this.readinessOptions);
    } catch (error) {
      if (!container.running) {
        this.inactivityTimeoutSet = false;
      }
      throw error;
    }

    if (startedWith !== fingerprint) {
      await this.state.storage.put(FINGERPRINT_STORAGE_KEY, fingerprint);
    }
    this.ready = container.running;
  }
}
