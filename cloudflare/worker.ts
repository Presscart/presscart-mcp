import { DurableObject } from 'cloudflare:workers';

import { McpContainerController } from './readiness.js';

// One named instance keeps every MCP session in one process, like the single Railway replica.
const INSTANCE_NAME = 'main';
// The API runs in Virginia, so the instance and its container are pinned to Eastern North America.
const LOCATION_HINT = 'enam';

export class McpContainer extends DurableObject<Env> {
  private readonly controller: McpContainerController;

  constructor(state: DurableObjectState, environment: Env) {
    super(state, environment);
    this.controller = new McpContainerController(this.ctx, this.env);
  }

  fetch(request: Request): Promise<Response> {
    return this.controller.fetch(request);
  }
}

function getMainContainer(environment: Env) {
  return environment.MCP_CONTAINER.getByName(INSTANCE_NAME, { locationHint: LOCATION_HINT });
}

export default {
  fetch(request, environment) {
    return getMainContainer(environment).fetch(request);
  },
  scheduled(_controller, environment, context) {
    // This only pings /health so the container stays awake.
    const healthUrl = new URL('/health', environment.MCP_SERVER_URL).toString();
    context.waitUntil(
      getMainContainer(environment)
        .fetch(healthUrl)
        .then(async response => {
          await response.body?.cancel();
          // A 5xx means the container did not start, so the Cron event is marked failed.
          if (response.status >= 500) throw new Error(`Health ping failed with status ${response.status}.`);
        })
    );
  },
} satisfies ExportedHandler<Env>;
