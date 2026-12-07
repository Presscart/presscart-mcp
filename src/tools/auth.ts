import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { TokenSessionResponse } from '../api.js';
import { fetchAccountName } from '../utils/account-name.js';
import {
  createPresscartApiClient,
  getSessionAuthInfo,
  isOAuthSession,
  type ServerOptions,
} from '../utils/tool-context.js';
import { jsonResult } from '../utils/tool-result.js';
import { toWhoamiResponse } from '../utils/whoami.js';
import { readOnlyTool } from './metadata.js';
import { CANONICAL_TOOL_OUTPUT_SCHEMAS } from './output-schemas.js';

export function registerAuthTools(server: McpServer, options: ServerOptions) {
  server.registerTool(
    'get_user',
    {
      title: 'Get User',
      description:
        'Return the current authenticated user. OAuth sessions are named from their Presscart profile when it has a name.',
      inputSchema: z.object({}),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_user,
      annotations: readOnlyTool,
    },
    async (_input, extra) => {
      const authInfo = getSessionAuthInfo(extra, options);

      if (isOAuthSession(authInfo)) {
        return jsonResult(
          toWhoamiResponse(undefined, authInfo, await fetchAccountName(extra, options))
        );
      }

      const api = createPresscartApiClient(extra, options);
      const response = await api.get<TokenSessionResponse>('/auth/token');
      return jsonResult(toWhoamiResponse(response, authInfo));
    }
  );
}
