import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  createPresscartApiClient,
  requirePermission,
  resolveTeamId,
  resolveTeamSlug,
  type ServerOptions,
} from '../utils/tool-context.js';
import { isRecord } from '../utils/is-record.js';
import { sanitizeSensitiveFields } from '../utils/sensitive-fields.js';
import { jsonResult } from '../utils/tool-result.js';
import { toTeamDetailsResponse } from '../utils/team-details.js';
import { teamBySlugRoute, teamIdRoute, teamRoute } from '../utils/team-routes.js';
import { additiveWriteTool, readOnlyTool, updateTool } from './metadata.js';
import { CANONICAL_TOOL_OUTPUT_SCHEMAS } from './output-schemas.js';
import { paginationSchema, sortSchema, teamSlugSchema, uuidSchema } from './schemas.js';

const profileListFieldSchema = z.array(z.string().trim().min(1));
const onboardingTeamTypeSchema = z.enum(['individual', 'business', 'agency']);
const HOSTNAME_LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i;
const IPV4_LITERAL_PATTERN =
  /^(?:25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)){3}$/;

const STRICT_RESPONSE_SANITIZE_OPTIONS = {
  stripPaymentUrl: true,
  stripMarketplacePrivateFields: true,
} as const;

function isValidOnboardingWebsiteUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (
    (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^https:\/\//i.test(trimmed)) ||
    /^http:/i.test(trimmed) ||
    /^(?:javascript|data|vbscript|file|ftp|mailto):/i.test(trimmed)
  ) {
    return false;
  }

  const candidate = /^https:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (IPV4_LITERAL_PATTERN.test(parsed.hostname)) return false;

    return (
      parsed.hostname.includes('.') &&
      parsed.hostname.split('.').every(label => HOSTNAME_LABEL_PATTERN.test(label))
    );
  } catch {
    return false;
  }
}

const PUBLISHER_REAUTH_NEXT_STEP =
  'Publisher mode is now enabled on this team. Ask the user to complete fresh OAuth consent and reconnect Presscart MCP to unlock publisher catalog tools (a token refresh alone is not enough). Publisher agreement acceptance remains strictly human-only in the Presscart web app.';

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
        'Fetch a team workspace by slug. Optional when the authenticated account has a single team (auto-resolved); use list_teams first if multiple teams exist and the team slug is unknown. has_media_list_access reports whether the team can use the marketplace tools (list_publications, get_publication). When it is false those tools answer 403 and media_list_access_guidance explains what the user must do in Presscart, usually accepting the media-list NDA. An agent cannot accept the NDA, so relay the guidance to the user instead of retrying.',
      inputSchema: z.object({
        team_slug: teamSlugSchema.optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_team,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'teams.read');
      const api = createPresscartApiClient(extra, options);
      const teamSlug = await resolveTeamSlug(api, input.team_slug, extra, options);
      const response = await api.get(teamBySlugRoute(teamSlug));
      return jsonResult(toTeamDetailsResponse(response, options.runtimeEnv));
    }
  );

  server.registerTool(
    'become_publisher',
    {
      title: 'Become Publisher',
      description:
        'Enable publisher mode on a Presscart team workspace (team owner role required). Optionally updates team name, website_url (HTTP or HTTPS), or team_type_id with the publisher application. Publisher agreement acceptance remains strictly human-only in the Presscart web app: an agent cannot accept the publisher agreement on the user behalf. When the response returns requires_reauth_for_publisher_tools: true, publisher mode is enabled on the team, and you must instruct the user to complete fresh OAuth consent and reconnect Presscart MCP to unlock publisher catalog tools (a token refresh alone is not enough). Call list_teams first if team_slug is unknown.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        name: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Optional team name update submitted with the publisher application.'),
        website_url: z
          .string()
          .trim()
          .url()
          .refine(value => /^https?:\/\//i.test(value), {
            message: 'website_url must use http:// or https://.',
          })
          .optional()
          .describe('Optional team website URL using http:// or https://.'),
        team_type_id: uuidSchema.optional().describe('Optional team type UUID.'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.become_publisher,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'teams.update');
      const { team_slug, ...applicationValues } = input;
      const body = Object.fromEntries(
        Object.entries(applicationValues).filter(([, value]) => value !== undefined)
      );
      const api = createPresscartApiClient(extra, options);
      const response = await api.post(teamRoute(team_slug, '/publisher-application'), body);
      const sanitized = sanitizeSensitiveFields(response, STRICT_RESPONSE_SANITIZE_OPTIONS);
      if (
        isRecord(sanitized) &&
        sanitized.requires_reauth_for_publisher_tools === true &&
        (typeof sanitized.next_step !== 'string' || sanitized.next_step.trim().length === 0)
      ) {
        return jsonResult({
          ...sanitized,
          next_step: PUBLISHER_REAUTH_NEXT_STEP,
        });
      }
      return jsonResult(sanitized);
    }
  );

  server.registerTool(
    'complete_onboarding',
    {
      title: 'Complete Onboarding',
      description:
        'Complete onboarding for a new Presscart team workspace and create its initial brand or person profile. Requires team_slug, team_name (at least 2 characters), and either team_type ("individual", "business", or "agency") or team_type_id. Onboarding can rename the team and regenerate its slug, so always adopt the returned team_slug and profile_id for all subsequent tool calls instead of reusing the pre-onboarding team_slug. Call list_teams first if team_slug is unknown.',
      inputSchema: z
        .object({
          team_slug: teamSlugSchema,
          team_name: z
            .string()
            .trim()
            .min(2)
            .describe('Display name for the team workspace (at least 2 characters).'),
          team_type: onboardingTeamTypeSchema
            .optional()
            .describe(
              'Team type preset: individual, business, or agency. Provide either team_type or team_type_id.'
            ),
          team_type_id: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe('Team type ID. Provide either team_type or team_type_id.'),
          website_url: z
            .string()
            .trim()
            .min(1)
            .refine(isValidOnboardingWebsiteUrl, {
              message:
                'website_url must be a valid HTTPS URL or bare domain (e.g., acme.com or https://acme.com); http:// is not allowed.',
            })
            .optional()
            .describe(
              'Optional HTTPS website URL or bare domain (e.g., acme.com or https://acme.com; http:// is rejected).'
            ),
          primary_goals: profileListFieldSchema
            .optional()
            .describe('Optional list of primary goals for the workspace.'),
          target_audience_ids: profileListFieldSchema
            .max(8)
            .optional()
            .describe('Optional list of target audience tag IDs (max 8).'),
          industry_tags: profileListFieldSchema
            .max(5)
            .optional()
            .describe('Optional list of industry topic tag IDs or labels (max 5).'),
          timezone: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe('Optional IANA timezone string (e.g., America/New_York).'),
        })
        .refine(data => data.team_type !== undefined || data.team_type_id !== undefined, {
          message: 'Provide either team_type or team_type_id.',
          path: ['team_type'],
        }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.complete_onboarding,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'teams.update');
      if (input.team_type === undefined && input.team_type_id === undefined) {
        throw new Error('Provide either team_type or team_type_id.');
      }
      const body = Object.fromEntries(
        Object.entries(input).filter(([, value]) => value !== undefined)
      );
      const api = createPresscartApiClient(extra, options);
      const response = await api.post('/onboarding/complete', body);
      return jsonResult(sanitizeSensitiveFields(response, STRICT_RESPONSE_SANITIZE_OPTIONS));
    }
  );

  server.registerTool(
    'list_profiles',
    {
      title: 'List Profiles',
      description:
        'List profiles for a Presscart team. team_id is optional when the authenticated account has a single team (auto-resolved); if multiple teams exist, call list_teams first and pass one of the returned team IDs. Use this to choose a real profile when list_teams is ambiguous; do not call campaigns or orders solely to recommend marketplace publications.',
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
      const teamId = await resolveTeamId(api, input.team_id, extra, options);
      const response = await api.get(teamIdRoute(teamId, '/profiles'), {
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
    'create_profile',
    {
      title: 'Create Profile',
      description:
        'Create a new brand or person profile in a Presscart team workspace. Use only when the user explicitly asks to add a new profile (use update_profile to edit an existing profile). Call list_teams first if team_slug is unknown, and call list_profiles first to avoid creating duplicate profiles.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        name: z.string().trim().min(1).describe('Brand or person profile name.'),
        website_url: z
          .string()
          .trim()
          .min(1)
          .describe('Profile website URL (e.g., https://acme.com).'),
        overview: z.string().trim().min(1).describe('Concise overview of the brand or person.'),
        products_and_services: z
          .string()
          .trim()
          .min(1)
          .describe('Summary of products, services, or offerings.'),
        key_achievements: profileListFieldSchema
          .min(1)
          .describe('Non-empty list of notable achievements or milestones.'),
        unique_value_propositions: profileListFieldSchema
          .min(1)
          .describe('Non-empty list of differentiators or unique value propositions.'),
        industry: profileListFieldSchema
          .min(1)
          .describe('Non-empty list of industry labels (e.g., ["Fintech", "B2B SaaS"]).'),
        target_audience: profileListFieldSchema
          .min(1)
          .describe('Non-empty list of target audience descriptions.'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.create_profile,
      annotations: additiveWriteTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'profiles.create');
      const { team_slug, ...profileValues } = input;
      const api = createPresscartApiClient(extra, options);
      const response = await api.post(teamRoute(team_slug, '/profiles'), profileValues);
      return jsonResult(sanitizeSensitiveFields(response, STRICT_RESPONSE_SANITIZE_OPTIONS));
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
