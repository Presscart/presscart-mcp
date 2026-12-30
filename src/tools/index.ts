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
import { registerVisibilityTools } from './visibility.js';

export type ToolCatalogMode = 'all' | 'client';

// Exactly the 25 strictly publisher-only tools omitted in buyer-only ('client') mode.
// Shared/crossover and onboarding tools (list_tags, list_disclaimers, list_product_types,
// get_publisher_onboarding_status, become_publisher, complete_onboarding, create_profile,
// quote_order) intentionally remain visible in both modes.
export const PUBLISHER_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  // outlets.ts (13)
  'list_outlets',
  'get_outlet',
  'create_outlet',
  'update_outlet',
  'update_outlet_niche',
  'get_outlet_publishing_schedule',
  'update_outlet_publishing_schedule',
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

export function registerPresscartTools(server: McpServer, options: ServerOptions) {
  registerAuthTools(server, options);
  registerTeamTools(server, options);
  registerFolderTools(server, options);
  registerFileTools(server, options);
  registerOutletTools(server, options);
  registerOutletChannelTools(server, options);
  registerProductTools(server, options);
  registerOrderTools(server, options);
  registerCampaignTools(server, options);
  registerCommentTools(server, options);
  registerQuestionnaireTools(server, options);
  registerArticleTools(server, options);
  registerAgreementTools(server, options);
  registerVisibilityTools(server, options);
}
