import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { filterActiveCatalogRecords } from '../utils/active-records.js';
import { appendQueryFilters } from '../utils/query-filters.js';
import { sanitizeSensitiveFields } from '../utils/sensitive-fields.js';
import {
  createPresscartApiClient,
  requirePermission,
  type ServerOptions,
} from '../utils/tool-context.js';
import { jsonResult } from '../utils/tool-result.js';
import { teamRoute } from '../utils/team-routes.js';
import { additiveWriteTool, readOnlyTool, replaceTool, updateTool } from './metadata.js';
import {
  channelTypeSchema,
  paginationSchema,
  placementTypeSchema,
  teamSlugSchema,
} from './schemas.js';

const outletChannelTypeSchema = channelTypeSchema.describe('Distribution channel type.');

const outletPlacementTypeSchema = placementTypeSchema
  .nullable()
  .optional()
  .describe('Website placement type. Use null for non-website channels.');

const channelPayloadSchema = {
  channel_type: outletChannelTypeSchema,
  placement_type: outletPlacementTypeSchema,
  channel_handle: z.string().trim().nullable().optional(),
  channel_url: z.string().trim().nullable().optional(),
  example_links: z.array(z.string().trim().min(1)).optional(),
  social_links: z.array(z.string().trim().min(1)).optional(),
  is_do_follow: z.boolean().optional(),
  do_follow_links_allowed: z.string().trim().nullable().optional(),
  disclaimer_id: z.string().uuid().nullable().optional(),
};

export function registerOutletChannelTools(server: McpServer, options: ServerOptions) {
  server.registerTool(
    'list_outlet_channels',
    {
      title: 'List Outlet Channels',
      description:
        'List distribution channels for an outlet owned by the selected publisher team. Use this before creating product listings so the user can choose the correct outlet channel.',
      inputSchema: {
        team_slug: teamSlugSchema,
        outlet_id: z.string().uuid(),
      },
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlet_channels.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(
        teamRoute(input.team_slug, `/outlets/${input.outlet_id}/channels`)
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'create_outlet_channel',
    {
      title: 'Create Outlet Channel',
      description:
        'Create a distribution channel for an outlet owned by the selected publisher team. Website channels should usually include placement_type, channel_url, do-follow settings, and disclaimer_id (call list_disclaimers first to look up valid active disclaimer_id UUIDs). Non-website channels should use placement_type=null. Presscart measures DR and DA itself, so they cannot be set here.',
      inputSchema: {
        team_slug: teamSlugSchema,
        outlet_id: z.string().uuid(),
        ...channelPayloadSchema,
      },
      annotations: additiveWriteTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlet_channels.create');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, outlet_id, ...body } = input;
      const response = await api.post(teamRoute(team_slug, `/outlets/${outlet_id}/channels`), body);
      return jsonResult(response);
    }
  );

  server.registerTool(
    'update_outlet_channel',
    {
      title: 'Update Outlet Channel',
      description:
        'Update a distribution channel for an outlet owned by the selected publisher team. Use list_outlet_channels first if the user only wants to change one value, and call list_disclaimers to look up valid active disclaimer_id UUIDs when setting or changing disclaimer_id. Presscart measures DR and DA itself, so they cannot be set here.',
      inputSchema: {
        team_slug: teamSlugSchema,
        outlet_id: z.string().uuid(),
        channel_id: z.string().uuid(),
        channel_type: outletChannelTypeSchema.optional(),
        placement_type: outletPlacementTypeSchema,
        channel_handle: z.string().trim().nullable().optional(),
        channel_url: z.string().trim().nullable().optional(),
        example_links: z.array(z.string().trim().min(1)).optional(),
        social_links: z.array(z.string().trim().min(1)).optional(),
        is_do_follow: z.boolean().optional(),
        do_follow_links_allowed: z.string().trim().nullable().optional(),
        disclaimer_id: z.string().uuid().nullable().optional(),
      },
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlet_channels.update');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, outlet_id, channel_id, ...body } = input;
      const response = await api.patch(
        teamRoute(team_slug, `/outlets/${outlet_id}/channels/${channel_id}`),
        body
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'delete_outlet_channel',
    {
      title: 'Delete Outlet Channel',
      description:
        'Soft-delete a distribution channel from an outlet owned by the selected publisher team. Use only after the user explicitly confirms which channel should be removed.',
      inputSchema: {
        team_slug: teamSlugSchema,
        outlet_id: z.string().uuid(),
        channel_id: z.string().uuid(),
      },
      annotations: replaceTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlet_channels.delete');
      const api = createPresscartApiClient(extra, options);
      const response = await api.delete(
        teamRoute(input.team_slug, `/outlets/${input.outlet_id}/channels/${input.channel_id}`)
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'list_disclaimers',
    {
      title: 'List Disclaimers',
      description:
        'List active Presscart outlet disclaimers with their UUIDs (`id`), names, prefixes, and descriptions. Archived disclaimers are never included and include_archived is not supported. Sorting (sort_by/order_by) is ignored when fetch_all=true. Full disclaimer records including `prefix` are returned on MCP OAuth sessions. Use this before create_outlet_channel or update_outlet_channel to look up valid active disclaimer_id values.',
      inputSchema: z
        .object({
          ...paginationSchema,
          sort_by: z
            .enum(['id', 'name', 'prefix', 'description', 'created_at', 'updated_at'])
            .optional()
            .describe('Field to sort active disclaimers by. Ignored when fetch_all=true.'),
          order_by: z.enum(['asc', 'desc']).optional(),
          fetch_all: z
            .boolean()
            .optional()
            .describe(
              'When true, return all active disclaimers without pagination (sorting is ignored).'
            ),
        })
        .strict(),
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlet_disclaimers.lists');
      const api = createPresscartApiClient(extra, options);
      const query = appendQueryFilters(
        {
          limit: input.limit,
          page: input.page,
          sort_by: input.sort_by,
          order_by: input.order_by,
        },
        {
          fetch_all: input.fetch_all,
        }
      );
      const response = await api.get('/outlet-disclaimers', query);
      return jsonResult(sanitizeSensitiveFields(filterActiveCatalogRecords(response)));
    }
  );
}
