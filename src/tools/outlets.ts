import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { PresscartApiError } from '../api.js';
import { filterActiveCatalogRecords } from '../utils/active-records.js';
import { buildUploadFormData } from '../utils/file-upload.js';
import { isRecord } from '../utils/is-record.js';
import { appendQueryFilters } from '../utils/query-filters.js';
import { sanitizeSensitiveFields } from '../utils/sensitive-fields.js';
import {
  createPresscartApiClient,
  requirePermission,
  type ServerOptions,
} from '../utils/tool-context.js';
import { jsonResult } from '../utils/tool-result.js';
import { teamRoute } from '../utils/team-routes.js';
import { additiveWriteTool, readOnlyTool, updateTool } from './metadata.js';
import { CANONICAL_TOOL_OUTPUT_SCHEMAS } from './output-schemas.js';
import {
  outletNicheSchema,
  paginationSchema,
  sortSchema,
  teamSlugSchema,
  uuidSchema,
} from './schemas.js';

const outletTagSchema = z.object({
  tag_id: uuidSchema,
});

const editorialRequirementsSchema = z.strictObject({
  version: z.literal(1),
  prohibited_topics: z.array(z.string().trim().min(1).max(2000)).max(50),
});

const outletNicheAcceptanceSchema = z.enum(['YES', 'MAYBE', 'NO']);

const outletNicheNotesSchema = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine(value => !value.includes('\u0000'), 'Notes cannot contain null bytes.');

const outletHoldAbilitySchema = z.enum(['set_time', 'day_only', 'cannot_hold']);

const IANA_TIME_ZONE_PATTERN =
  /^(?:UTC|(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Etc|Europe|Indian|Pacific)\/[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*)*)$/;
const ISO_CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidIanaTimeZone(value: string): boolean {
  if (!value || value.includes('\u0000') || !IANA_TIME_ZONE_PATTERN.test(value)) {
    return false;
  }
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions()
      .timeZone;
    if (resolved.toLowerCase() === value.toLowerCase() && resolved !== value) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isValidIsoCalendarDate(value: string): boolean {
  const match = ISO_CALENDAR_DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

const isoCalendarDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use ISO calendar date format YYYY-MM-DD.')
  .refine(isValidIsoCalendarDate, 'Use a real calendar date in YYYY-MM-DD format.');

const updateOutletPublishingScheduleInputSchema = z
  .object({
    team_slug: teamSlugSchema,
    outlet_id: uuidSchema,
    hold_ability: outletHoldAbilitySchema
      .nullable()
      .describe(
        'Publication hold ability: "set_time" (hold for a specific date and time; requires a non-null time_zone), "day_only" (hold for a specific day without a guaranteed time), "cannot_hold" (cannot hold publication dates; time_zone is normalized to null), or null (not configured).'
      ),
    time_zone: z
      .string()
      .nullable()
      .describe(
        'IANA time zone identifier (for example, "America/New_York", "Europe/London", or "UTC") or null. Required (cannot be null) when hold_ability is "set_time". Normalized to null when hold_ability is "cannot_hold".'
      ),
    weekly_days_off: z
      .array(z.number().int().min(0).max(6))
      .refine(
        days => new Set(days).size < 7,
        'Cannot mark all 7 days of the week as off; at least one publishing day must remain available.'
      )
      .describe(
        'Recurring weekly days off as integers 0..6 (0 = Sunday, 1 = Monday, ..., 6 = Saturday). Deduplicated and sorted; cannot include all 7 days.'
      ),
    dates_off: z
      .array(isoCalendarDateSchema)
      .refine(
        dates => new Set(dates).size <= 366,
        'Cannot specify more than 366 distinct dates off.'
      )
      .describe(
        'Specific blackout dates off as real ISO calendar dates (YYYY-MM-DD), up to 366 distinct dates. Deduplicated and sorted.'
      ),
  })
  .superRefine((value, ctx) => {
    if (value.hold_ability === 'cannot_hold') {
      return;
    }

    if (value.hold_ability === 'set_time' && value.time_zone === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['time_zone'],
        message: 'time_zone is required when hold_ability is "set_time".',
      });
      return;
    }

    if (value.time_zone !== null) {
      if (value.time_zone.includes('\u0000')) {
        ctx.addIssue({
          code: 'custom',
          path: ['time_zone'],
          message: 'Time zone cannot contain null bytes.',
        });
        return;
      }

      const trimmed = value.time_zone.trim();
      if (trimmed.length < 1 || trimmed.length > 100 || !isValidIanaTimeZone(trimmed)) {
        ctx.addIssue({
          code: 'custom',
          path: ['time_zone'],
          message: 'Use a valid IANA time zone identifier (for example, America/New_York or UTC).',
        });
      }
    }
  });

const outletPayloadSchema = {
  name: z.string().trim().min(1),
  description: z.string().nullable(),
  logo: z.string().nullable(),
  website_url: z.string().nullable(),
  country: z.string().nullable(),
  state: z.string().nullable(),
  city: z.string().nullable(),
  is_indexed: z
    .boolean()
    .optional()
    .describe(
      'Optional; Presscart verifies Google indexing automatically, so this field may be omitted.'
    ),
  has_author: z.boolean(),
  has_date: z.boolean(),
  tags: z.array(outletTagSchema),
  metadata_id: uuidSchema.nullable().optional(),
};

const authorizationDocumentSchema = z.object({
  file_name: z
    .string()
    .trim()
    .regex(/\.(pdf|docx?)$/i, 'Use a .pdf, .doc, or .docx file name.'),
  mime_type: z.enum([
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ]),
  content_base64: z
    .string()
    .trim()
    .min(1)
    .describe('Base64 file contents. Data URL prefixes are accepted.'),
});

type UploadedFilesResponse = {
  files?: Array<{ file_key?: string }>;
};

// Matches the NotFoundError text in the API's data/outlet-authorization/get-outlet-authorization.ts.
const AUTHORIZATION_NOT_FOUND_MESSAGE = 'Outlet authorization not found.';

function isAuthorizationNotSubmitted(error: unknown) {
  return (
    error instanceof PresscartApiError &&
    error.status === 404 &&
    isRecord(error.body) &&
    error.body.message === AUTHORIZATION_NOT_FOUND_MESSAGE
  );
}

export function registerOutletTools(server: McpServer, options: ServerOptions) {
  server.registerTool(
    'list_outlets',
    {
      title: 'List Outlets',
      description:
        'List outlet records owned by the selected team. Use this for publisher/team outlet management. For buyer marketplace discovery, use list_publications instead.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        ...paginationSchema,
        ...sortSchema,
        search: z.string().trim().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_outlets,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.lists');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, ...query } = input;
      const response = await api.get(teamRoute(team_slug, '/outlets'), query);
      return jsonResult(response);
    }
  );

  server.registerTool(
    'get_outlet',
    {
      title: 'Get Outlet',
      description:
        'Fetch one outlet record owned by the selected team. Use this before editing an outlet or creating outlet channels/product listings.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        outlet_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_outlet,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(teamRoute(input.team_slug, `/outlets/${input.outlet_id}`));
      return jsonResult(response);
    }
  );

  server.registerTool(
    'create_outlet',
    {
      title: 'Create Outlet',
      description:
        'Create an outlet for the selected team. The API associates it with the authenticated publisher provider team. Collect the outlet name, website URL, location fields, date/author flags, and tag IDs before calling this tool (is_indexed is optional because Presscart verifies Google indexing automatically). Call list_tags first to look up valid active tag_id UUIDs. Use status=DRAFT when the user wants to save without submitting for review.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        ...outletPayloadSchema,
        status: z.literal('DRAFT').optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.create_outlet,
      annotations: additiveWriteTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.create');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, ...body } = input;
      const response = await api.post(teamRoute(team_slug, '/outlets'), body);
      return jsonResult(response);
    }
  );

  server.registerTool(
    'update_outlet',
    {
      title: 'Update Outlet',
      description:
        'Update an outlet owned by the selected team (PUT). Send the full outlet payload, not just changed fields — PUT replaces tags if omitted, so always call get_outlet first and include existing tags, and call list_tags to look up valid active tag_id UUIDs when adding or changing tags. is_indexed is optional because Presscart verifies Google indexing automatically. For editorial_requirements, omit the field to keep existing editorial rules unchanged, or pass null to clear them. Use status=DRAFT to keep it as a draft, or status=ACTIVE only when the user explicitly wants to submit it for review and get_publisher_agreement_status shows the publisher agreement is signed. It is not live until Presscart approves it. Report the returned status to the user: a submit returns PENDING_REVIEW, whether or not the agreement is signed. PENDING_AGREEMENT is set later, only if Presscart approves the outlet while the agreement is still unsigned. Do not say it is live. When Presscart approves, every linked product is switched on, so use set_product_active afterwards for any product that should stay off.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        outlet_id: uuidSchema,
        ...outletPayloadSchema,
        status: z.enum(['DRAFT', 'ACTIVE']).optional(),
        editorial_requirements: editorialRequirementsSchema
          .nullable()
          .optional()
          .describe(
            'Structured v1 editorial rules (prohibited_topics). Omit to keep unchanged, or pass null to clear.'
          ),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.update_outlet,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.update');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, outlet_id, ...body } = input;
      const response = await api.put(teamRoute(team_slug, `/outlets/${outlet_id}`), body);
      return jsonResult(response);
    }
  );

  server.registerTool(
    'update_outlet_niche',
    {
      title: 'Update Outlet Niche Topic Restriction',
      description:
        'Update an informational editorial topic restriction (acceptance and notes) for a niche on an outlet owned by the selected publisher team (PATCH). Sets informational topic restrictions only — publishers can only submit acceptance and notes and cannot offer paid niche add-ons or change pricing via MCP (nor enable paid niche add-ons). Side effect: setting acceptance to NO or null automatically withdraws (offered: false) any existing Presscart-configured paid add-on for that niche and queues repricing for unpaid orders. Always provide both acceptance (YES, MAYBE, NO, or null to clear) and notes (trimmed 1-2000 chars without null bytes, or null to clear).',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        outlet_id: uuidSchema,
        niche: outletNicheSchema.describe('Niche topic identifier.'),
        acceptance: outletNicheAcceptanceSchema
          .nullable()
          .describe('Informational topic acceptance: YES, MAYBE, NO, or null to clear.'),
        notes: outletNicheNotesSchema
          .nullable()
          .describe(
            'Informational editorial notes (trimmed 1-2000 chars without null bytes) or null to clear.'
          ),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.update_outlet_niche,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.update');

      const api = createPresscartApiClient(extra, options);
      const response = await api.patch(
        teamRoute(
          input.team_slug,
          `/outlets/${input.outlet_id}/niches/${encodeURIComponent(input.niche)}`
        ),
        { acceptance: input.acceptance, notes: input.notes }
      );
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'get_outlet_publishing_schedule',
    {
      title: 'Get Outlet Publishing Schedule',
      description:
        'Fetch the publishing schedule configuration (hold ability, IANA time zone, recurring weekly days off, and specific blackout dates off) for an outlet owned by the selected publisher team. Always call this before update_outlet_publishing_schedule so existing settings are preserved when making changes, because update_outlet_publishing_schedule replaces the entire schedule (PUT). Returns { hold_ability: null, time_zone: null, weekly_days_off: [], dates_off: [] } when not yet configured.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        outlet_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_outlet_publishing_schedule,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(
        teamRoute(input.team_slug, `/outlets/${input.outlet_id}/publishing-schedule`)
      );
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'update_outlet_publishing_schedule',
    {
      title: 'Update Outlet Publishing Schedule',
      description:
        'Replace the full publishing schedule configuration for an outlet owned by the selected publisher team (PUT). Always call get_outlet_publishing_schedule first and send the complete schedule payload — PUT replaces hold_ability, time_zone, weekly_days_off, and dates_off in full. hold_ability values: "set_time" (can hold for a specific date and time; requires a non-null IANA time_zone), "day_only" (can hold for a specific day without a guaranteed time), "cannot_hold" (cannot hold publication dates; time_zone is normalized to null), or null (not configured). weekly_days_off uses weekday integers 0 = Sunday through 6 = Saturday (at least one day of the week must remain available — all 7 days cannot be marked off). dates_off accepts up to 366 real ISO calendar dates (YYYY-MM-DD). Both arrays are deduplicated and sorted before saving.',
      inputSchema: updateOutletPublishingScheduleInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.update_outlet_publishing_schedule,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.update');
      const api = createPresscartApiClient(extra, options);
      const weeklyDaysOff = [...new Set(input.weekly_days_off)].sort((a, b) => a - b);
      const datesOff = [...new Set(input.dates_off)].sort();
      const response = await api.put(
        teamRoute(input.team_slug, `/outlets/${input.outlet_id}/publishing-schedule`),
        {
          hold_ability: input.hold_ability,
          time_zone: input.hold_ability === 'cannot_hold' ? null : (input.time_zone?.trim() ?? null),
          weekly_days_off: weeklyDaysOff,
          dates_off: datesOff,
        }
      );
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'get_outlet_statistics',
    {
      title: 'Get Outlet Statistics',
      description:
        'Count the outlets owned by the selected publisher team by publication status, such as DRAFT, PENDING_VERIFICATION, PENDING_REVIEW, PENDING_AGREEMENT, and ACTIVE. Use this when a publisher asks how many of their outlets are live, pending, or stuck.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_outlet_statistics,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(teamRoute(input.team_slug, '/outlets/stats'));
      return jsonResult(response);
    }
  );

  server.registerTool(
    'start_outlet_domain_verification',
    {
      title: 'Start Outlet Domain Verification',
      description:
        "Start or fetch domain ownership verification for an outlet owned by the selected publisher team. Returns three ways to prove ownership: a meta tag, a DNS TXT record (dns_host and dns_value), or an HTML file (html_file_path and html_file_content). Give the publisher the exact values for one method, then call verify_outlet_domain after they confirm they've added it.",
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        outlet_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.start_outlet_domain_verification,
      annotations: additiveWriteTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.update');
      const api = createPresscartApiClient(extra, options);
      const response = await api.post(
        teamRoute(input.team_slug, `/outlets/${input.outlet_id}/domain-verification`)
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'verify_outlet_domain',
    {
      title: 'Verify Outlet Domain',
      description:
        "Ask Presscart to check the outlet's website, verification file, and DNS TXT record now. Call this only after the publisher says they added the meta tag, DNS record, or file from start_outlet_domain_verification. DNS changes can take a while to appear; if the status is not verified, relay last_error and suggest trying again later.",
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        outlet_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.verify_outlet_domain,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.update');
      const api = createPresscartApiClient(extra, options);
      const response = await api.post(
        teamRoute(input.team_slug, `/outlets/${input.outlet_id}/domain-verification/verify`)
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'get_outlet_authorization',
    {
      title: 'Get Outlet Authorization',
      description:
        "Get the ownership authorization document submitted for an outlet owned by the selected publisher team, with its review status and any review notes from the Presscart team. Relay review_notes when the status needs the publisher's attention. When nothing has been submitted yet, it returns submitted=false and the next step.",
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        outlet_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_outlet_authorization,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.read');
      const api = createPresscartApiClient(extra, options);
      try {
        const response = await api.get(
          teamRoute(input.team_slug, `/outlets/${input.outlet_id}/authorization`)
        );
        return jsonResult(response);
      } catch (error) {
        // A missing outlet is also a 404, so only the API's no-authorization reason means nothing was submitted yet.
        if (isAuthorizationNotSubmitted(error)) {
          return jsonResult({
            submitted: false,
            next_step:
              'No ownership authorization has been submitted for this outlet yet. Ask the publisher for a signed authorization letter and send it with submit_outlet_authorization.',
          });
        }
        throw error;
      }
    }
  );

  server.registerTool(
    'submit_outlet_authorization',
    {
      title: 'Submit Outlet Authorization',
      description:
        "Submit proof that the publisher may represent an outlet when they can't verify its domain: a signed letter or saved email from the outlet's owner or editor (PDF, DOC, or DOCX), plus that person's name, work email, and role. The Presscart team reviews it. Use only the details the publisher gave you; never infer or fill in the authorizer's name, email, or role. The MCP connection only carries documents up to about 70 KB; for a larger file, ask the publisher to upload it on the publication's page in the Presscart dashboard.",
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        outlet_id: uuidSchema,
        document: authorizationDocumentSchema,
        authorizer_name: z.string().trim().min(1),
        authorizer_email: z
          .string()
          .trim()
          .pipe(z.email())
          .describe(
            'Work email address of the outlet owner or editor authorizing representation (e.g. editor@publication.com).'
          ),
        authorizer_role: z.string().trim().min(1),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.submit_outlet_authorization,
      annotations: additiveWriteTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.update');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, outlet_id, document, ...authorizer } = input;
      const formData = buildUploadFormData([document]);
      formData.append('purpose', 'outlet_authorization');
      const upload = await api.postForm<UploadedFilesResponse>(
        teamRoute(team_slug, '/files/upload'),
        formData
      );
      const documentKey = upload.files?.[0]?.file_key;
      if (!documentKey) throw new Error('The authorization document upload did not return a file.');

      const response = await api.post(teamRoute(team_slug, `/outlets/${outlet_id}/authorization`), {
        document_key: documentKey,
        ...authorizer,
      });
      return jsonResult(response);
    }
  );

  server.registerTool(
    'list_tags',
    {
      title: 'List Tags',
      description:
        'List active Presscart outlet/topic tags. Archived tags are never included and include_archived is not supported. Sorting (sort_by/order_by) is ignored when fetch_all=true. Full tag records with `id` UUIDs, names, prefixes, and categories are returned for MCP OAuth sessions; direct API-key auth returns tag names only, so MCP OAuth is required to look up valid active `tag_id` UUIDs for create_outlet or update_outlet.',
      inputSchema: z.strictObject({
        ...paginationSchema,
        sort_by: z
          .enum(['id', 'name', 'prefix', 'category', 'created_at', 'updated_at'])
          .optional()
          .describe('Field to sort active tags by. Ignored when fetch_all=true.'),
        order_by: z.enum(['asc', 'desc']).optional(),
        search: z.string().trim().min(1).optional().describe('Search active tags by name.'),
        category: z
          .enum(['TOPIC', 'AUDIENCE', 'LOCATION', 'ROLE', 'COMPANY_SIZE'])
          .optional()
          .describe('Filter active tags by category.'),
        fetch_all: z
          .boolean()
          .optional()
          .describe('When true, return all active tags without pagination (sorting is ignored).'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_tags,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'tags.lists');
      const api = createPresscartApiClient(extra, options);
      const query = appendQueryFilters(
        {
          limit: input.limit,
          page: input.page,
          sort_by: input.sort_by,
          order_by: input.order_by,
        },
        {
          search: input.search,
          category: input.category,
          fetch_all: input.fetch_all,
        }
      );
      const response = await api.get('/tags', query);
      return jsonResult(sanitizeSensitiveFields(filterActiveCatalogRecords(response)));
    }
  );

  server.registerTool(
    'get_publisher_scoreboard',
    {
      title: 'Get Publisher Scoreboard',
      description:
        'Fetch operational fulfillment health, overdue/live-link alarms, and publisher payables summary for a publisher team over a selected period (today, sevenDays, or monthToDate). Requires a publisher team (is_publisher=true); call list_teams first if team_slug is unknown. Units: payables.*_minor amounts (earned_in_period_minor, owed_balance_minor, paid_in_period_minor) are integer USD cents (divide by 100 for USD dollars), and *_bps rates are basis points (100 bps = 1%, divide by 100 for percentages; null when the cohort is empty).',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        period: z
          .enum(['today', 'sevenDays', 'monthToDate'])
          .optional()
          .describe('Scoreboard period: today, sevenDays, or monthToDate (defaults to monthToDate).'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_publisher_scoreboard,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(
        teamRoute(input.team_slug, '/overview/scoreboard'),
        input.period ? { period: input.period } : undefined
      );
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );
}
