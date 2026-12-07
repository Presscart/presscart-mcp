import { DurableObject } from 'cloudflare:workers';

import { createWorkerRuntime } from './runtime.js';

// Stage 1 rollback safety: retain an inert Durable Object export so zero DO lifecycle
// boundary is crossed during the live native Workers cutover. Retired in Stage 2.
export class McpContainer extends DurableObject<Env> {}

const runtime = createWorkerRuntime();

export default {
  fetch(request, environment, context) {
    return runtime.fetch(request, environment, context);
  },
  scheduled(controller, environment, context) {
    runtime.scheduled(controller, environment, context);
  },
} satisfies ExportedHandler<Env>;
