import type { McpServer } from '@modelcontextprotocol/server';

import type { ServerOptions } from '../utils/tool-context.js';
import { registerAgreementTools } from './agreements.js';
import { registerArticleTools } from './articles.js';
import { registerAuthTools } from './auth.js';
import { registerCampaignTools } from './campaigns.js';
import { registerCommentTools } from './comments.js';
import { registerFileTools } from './files.js';
import { registerFolderTools } from './folders.js';
import { registerOrderTools } from './orders.js';
import { registerOutletChannelTools } from './outlet-channels.js';
import { registerOutletTools } from './outlets.js';
import { registerProductTools } from './products.js';
import { registerQuestionnaireTools } from './questionnaires.js';
import { registerTeamTools } from './teams.js';

export type ToolCatalogMode = 'all' | 'client';

// Exactly the 23 strictly publisher-only tools omitted in buyer-only ('client') mode.
// Shared/crossover tools (list_tags, list_disclaimers, list_product_types,
// get_publisher_onboarding_status) intentionally remain visible in both modes.
export const PUBLISHER_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  // outlets.ts (11)
  'list_outlets',
  'get_outlet',
  'create_outlet',
  'update_outlet',
  'update_outlet_niche',
  'get_outlet_statistics',
  'start_outlet_domain_verification',
  'verify_outlet_domain',
  'get_outlet_authorization',
  'submit_outlet_authorization',
  'get_publisher_scoreboard',
  // outlet-channels.ts (4)
  'list_outlet_channels',
  'create_outlet_channel',
  'update_outlet_channel',
  'delete_outlet_channel',
  // products.ts (5)
  'list_products',
  'get_product',
  'create_product',
  'update_product',
  'set_product_active',
  // orders.ts (1)
  'list_order_items',
  // articles.ts (1)
  'list_publisher_articles',
  // agreements.ts (1)
  'get_publisher_agreement_status',
]);

export function resolveToolCatalogMode(hasPublisherTeam?: boolean): ToolCatalogMode {
  return hasPublisherTeam === false ? 'client' : 'all';
}

function createFilteredToolServer(
  server: McpServer,
  omittedToolNames: ReadonlySet<string>,
): McpServer {
  const filteredRegisterTool = ((name: string, config: unknown, cb: unknown) => {
    if (omittedToolNames.has(name)) {
      return undefined;
    }
    return (server.registerTool as (n: string, c: unknown, h: unknown) => unknown)(
      name,
      config,
      cb,
    );
  }) as McpServer['registerTool'];

  return new Proxy(server, {
    get(target, prop) {
      if (prop === 'registerTool') {
        return filteredRegisterTool;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function registerPresscartTools(server: McpServer, options: ServerOptions) {
  const targetServer =
    resolveToolCatalogMode(options.hasPublisherTeam) === 'client'
      ? createFilteredToolServer(server, PUBLISHER_ONLY_TOOL_NAMES)
      : server;

  registerAuthTools(targetServer, options);
  registerTeamTools(targetServer, options);
  registerFolderTools(targetServer, options);
  registerFileTools(targetServer, options);
  registerOutletTools(targetServer, options);
  registerOutletChannelTools(targetServer, options);
  registerProductTools(targetServer, options);
  registerOrderTools(targetServer, options);
  registerCampaignTools(targetServer, options);
  registerCommentTools(targetServer, options);
  registerQuestionnaireTools(targetServer, options);
  registerArticleTools(targetServer, options);
  registerAgreementTools(targetServer, options);
}
