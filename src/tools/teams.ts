import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  createPresscartApiClient,
  requirePermission,
  requireTeamId,
  type ServerOptions,
} from '../utils/tool-context.js';
import { sanitizeSensitiveFields } from '../utils/sensitive-fields.js';
import { jsonResult } from '../utils/tool-result.js';
import { toTeamDetailsResponse } from '../utils/team-details.js';
import { teamBySlugRoute, teamRoute } from '../utils/team-routes.js';
import { readOnlyTool, updateTool } from './metadata.js';
import { CANONICAL_TOOL_OUTPUT_SCHEMAS } from './output-schemas.js';
import { paginationSchema, sortSchema, teamSlugSchema, uuidSchema } from './schemas.js';

const profileListFieldSchema = z.array(z.string().trim().min(1));

export function registerTeamTools(server: McpServer, options: ServerOptions) {
  server.registerTool(
    'list_teams',
    {
      title: 'List Teams',
      description:
        'List Presscart teams available to the authenticated account. Use this first when a team_id or team_slug is needed and the user has not provided one; call list_profiles with the selected team_id when a profile_id is needed. For marketplace recommendation tasks, this is usually enough to choose the workspace/profile context; do not call order tools unless the user asks about existing orders, purchases, or checkout state.',
      inputSchema: z.object({
        ...paginationSchema,
        ...sortSchema,
        include_archived: z.boolean().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_teams,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'teams.lists');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get('/teams', {
        limit: input.limit,
        page: input.page,
        sort_by: input.sort_by,
        order_by: input.order_by,
        include_archived: input.include_archived,
      });
      return jsonResult(response);
    }
  );

  server.registerTool(
    'get_team',
    {
      title: 'Get Team',
      description:
        'Fetch a team workspace by slug. Use list_teams first if the team slug is unknown. has_media_list_access reports whether the team can use the marketplace tools (list_product_listings, get_product_listing). When it is false those tools answer 403 and media_list_access_guidance explains what the user must do in Presscart, usually accepting the media-list NDA. An agent cannot accept the NDA, so relay the guidance to the user instead of retrying.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_team,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'teams.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(teamBySlugRoute(input.team_slug));
      return jsonResult(toTeamDetailsResponse(response, options.runtimeEnv));
    }
  );

  server.registerTool(
    'list_profiles',
    {
      title: 'List Profiles',
      description:
        'List profiles for a Presscart team. If team_id is unknown, call list_teams first and use one of the returned team IDs. Use this to choose a real profile when list_teams is ambiguous; do not call campaigns or orders solely to recommend marketplace publications.',
      inputSchema: z.object({
        team_id: uuidSchema.optional(),
        ...paginationSchema,
        ...sortSchema,
        include_archived: z.boolean().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_profiles,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'profiles.lists');
      const api = createPresscartApiClient(extra, options);
      const teamId = input.team_id ?? requireTeamId(extra, options);
      const response = await api.get(`/teams/${teamId}/profiles`, {
        limit: input.limit,
        page: input.page,
        sort_by: input.sort_by,
        order_by: input.order_by,
        include_archived: input.include_archived,
      });
      return jsonResult(response);
    }
  );

  server.registerTool(
    'get_profile',
    {
      title: 'Get Profile',
      description:
        'Fetch full details for one profile in a team workspace, including overview, products and services, social links, differentiators, industries, audience tags, previous press links, and founded year. Call list_teams and list_profiles first if team_slug or profile_id is unknown.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        profile_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_profile,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'profiles.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(teamRoute(input.team_slug, `/profiles/${input.profile_id}`));
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'update_profile',
    {
      title: 'Update Profile',
      description:
        'Update editable profile details in a Presscart team workspace. Use only when the user explicitly asks to change profile information; send only the fields the user asked to update. Use list_teams and list_profiles first if team_slug or profile_id is unknown.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        profile_id: uuidSchema,
        name: z.string().trim().min(1).optional(),
        website_url: z.string().trim().min(1).optional(),
        overview: z.string().trim().min(1).optional(),
        products_and_services: z.string().trim().min(1).optional(),
        key_achievements: profileListFieldSchema.optional(),
        unique_value_propositions: profileListFieldSchema.optional(),
        industry: profileListFieldSchema.optional(),
        target_audience: profileListFieldSchema.optional(),
        founded_year: z
          .number()
          .int()
          .min(1800)
          .nullable()
          .refine(year => year === null || year <= new Date().getFullYear(), {
            message: 'founded_year cannot be in the future.',
          })
          .optional()
          .describe(
            'Four-digit founding year between 1800 and the current year, or null to clear it.'
          ),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.update_profile,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'profiles.update');
      const { team_slug, profile_id, ...profileValues } = input;
      const body = Object.fromEntries(
        Object.entries(profileValues).filter(([, value]) => value !== undefined)
      );

      if (Object.keys(body).length === 0) {
        throw new Error(
          'At least one profile field is required. Ask the user what profile detail to update.'
        );
      }

      const api = createPresscartApiClient(extra, options);
      const response = await api.patch(teamRoute(team_slug, `/profiles/${profile_id}`), body);
      return jsonResult(response);
    }
  );
}
