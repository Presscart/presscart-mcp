import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';

export type CapturedPostHogEvent = {
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
  options?: Record<string, unknown>;
  timestamp?: string;
  receivedAtMs: number;
};

export type CapturedPostHogRequest = {
  method: string;
  path: string;
  batch: CapturedPostHogEvent[];
};

export type PostHogCaptureServerOptions = {
  statusCode?: number;
  delayMs?: number;
  onRequest?: (request: CapturedPostHogRequest) => void | Promise<void>;
};

export type PostHogCaptureServer = {
  url: string;
  requests: CapturedPostHogRequest[];
  events: CapturedPostHogEvent[];
  waitForEvents: (count: number, timeoutMs?: number) => Promise<CapturedPostHogEvent[]>;
  waitForEvent: (
    predicate: (event: CapturedPostHogEvent) => boolean,
    timeoutMs?: number,
  ) => Promise<CapturedPostHogEvent>;
  close: () => Promise<void>;
};

function isGzipContentEncoding(contentEncoding: string | string[] | undefined): boolean {
  if (typeof contentEncoding === 'string') {
    return contentEncoding.toLowerCase().includes('gzip');
  }
  if (Array.isArray(contentEncoding)) {
    return contentEncoding.some(value => value.toLowerCase().includes('gzip'));
  }
  return false;
}

export function parsePostHogCaptureBody(
  raw: Buffer,
  contentEncoding?: string | string[],
  receivedAtMs = Date.now(),
): CapturedPostHogEvent[] {
  const bodyText = isGzipContentEncoding(contentEncoding)
    ? gunzipSync(raw).toString('utf8')
    : raw.toString('utf8');

  if (bodyText.length === 0) {
    return [];
  }

  const parsed = JSON.parse(bodyText) as {
    batch?: Array<{
      event?: string;
      distinct_id?: string;
      properties?: Record<string, unknown>;
      options?: Record<string, unknown>;
      timestamp?: string;
    }>;
    event?: string;
    distinct_id?: string;
    properties?: Record<string, unknown>;
    options?: Record<string, unknown>;
    timestamp?: string;
  };

  if (Array.isArray(parsed.batch)) {
    return parsed.batch
      .filter((entry): entry is typeof entry & { event: string } => typeof entry?.event === 'string')
      .map(entry => ({
        ...entry,
        distinct_id: entry.distinct_id ?? '',
        properties: entry.properties ?? {},
        receivedAtMs,
      }));
  }

  if (typeof parsed.event === 'string') {
    return [
      {
        event: parsed.event,
        distinct_id: parsed.distinct_id ?? '',
        properties: parsed.properties ?? {},
        ...(parsed.options !== undefined ? { options: parsed.options } : {}),
        ...(parsed.timestamp !== undefined ? { timestamp: parsed.timestamp } : {}),
        receivedAtMs,
      },
    ];
  }

  return [];
}

export async function startPostHogCaptureServer(
  options: PostHogCaptureServerOptions = {},
): Promise<PostHogCaptureServer> {
  const statusCode = options.statusCode ?? 200;
  const requests: CapturedPostHogRequest[] = [];
  const events: CapturedPostHogEvent[] = [];
  const waiters: Array<() => void> = [];

  const notifyWaiters = () => {
    for (const notify of waiters.splice(0, waiters.length)) {
      notify();
    }
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      void (async () => {
        try {
          const receivedAtMs = Date.now();
          const batch = parsePostHogCaptureBody(
            Buffer.concat(chunks),
            req.headers['content-encoding'],
            receivedAtMs,
          );
          const capturedRequest: CapturedPostHogRequest = {
            method: req.method ?? 'POST',
            path: req.url ?? '/',
            batch,
          };
          requests.push(capturedRequest);
          if (batch.length > 0) {
            events.push(...batch);
            notifyWaiters();
          }

          if (options.onRequest) {
            await options.onRequest(capturedRequest);
          }

          if (options.delayMs !== undefined && options.delayMs > 0) {
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, options.delayMs);
              timer.unref();
            });
          }

          res.writeHead(statusCode, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify(
              statusCode >= 200 && statusCode < 300
                ? { status: 1, results: {} }
                : { error: `HTTP ${statusCode}` },
            ),
          );
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      })();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const waitForEvents = async (
    count: number,
    timeoutMs = 5_000,
  ): Promise<CapturedPostHogEvent[]> => {
    const deadline = Date.now() + timeoutMs;
    while (events.length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for ${count} PostHog event(s); captured ${events.length}: ${JSON.stringify(
            events.map(entry => entry.event),
          )}`,
        );
      }
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        timer.unref();
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return events;
  };

  const waitForEvent = async (
    predicate: (event: CapturedPostHogEvent) => boolean,
    timeoutMs = 5_000,
  ): Promise<CapturedPostHogEvent> => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const match = events.find(predicate);
      if (match !== undefined) {
        return match;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for PostHog event. Captured ${events.length} events: ${JSON.stringify(
            events.map(entry => ({
              event: entry.event,
              tool: entry.properties.$mcp_tool_name,
              team_slug: entry.properties.team_slug,
              is_error: entry.properties.$mcp_is_error,
            })),
          )}`,
        );
      }
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        timer.unref();
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    events,
    waitForEvents,
    waitForEvent,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close(error => (error ? reject(error) : resolve()));
      }),
  };
}
