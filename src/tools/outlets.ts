import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { PresscartApiError } from '../api.js';
import { buildUploadFormData } from '../utils/file-upload.js';
import { isRecord } from '../utils/is-record.js';
import { sanitizeSensitiveFields } from '../utils/sensitive-fields.js';
import {
  createPresscartApiClient,
  requirePermission,
  type ServerOptions,
} from '../utils/tool-context.js';
import { jsonResult } from '../utils/tool-result.js';
import { teamRoute } from '../utils/team-routes.js';
import { additiveWriteTool, readOnlyTool, updateTool } from './metadata.js';
import { paginationSchema, sortSchema, teamSlugSchema } from './schemas.js';

const outletTagSchema = z.object({
  tag_id: z.string().uuid(),
});

const editorialRequirementsSchema = z
  .object({
    version: z.literal(1),
    prohibited_topics: z.array(z.string().trim().min(1).max(2000)).max(50),
  })
  .strict();

const outletNicheSchema = z.enum([
  'CRYPTO',
  'CBD',
  'GAMBLING',
  'ADULT_CONTENT',
  'SUPPLEMENTS',
  'MEDICAL',
  'INVESTING',
  'POLITICAL',
  'WEIGHT_LOSS',
  'GRAY_AREA_SERVICES',
]);

const outletNicheAcceptanceSchema = z.enum(['YES', 'MAYBE', 'NO']);

const outletNicheNotesSchema = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine(value => !value.includes('\u0000'), 'Notes cannot contain null bytes.');

const outletPayloadSchema = {
  name: z.string().trim().min(1),
  description: z.string().nullable(),
  logo: z.string().nullable(),
  website_url: z.string().nullable(),
  country: z.string().nullable(),
  state: z.string().nullable(),
  city: z.string().nullable(),
  is_indexed: z.boolean(),
  has_author: z.boolean(),
  has_date: z.boolean(),
  tags: z.array(outletTagSchema),
  metadata_id: z.string().uuid().nullable().optional(),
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
        'List outlet records owned by the selected team. Use this for publisher/team outlet management. For buyer marketplace discovery, use list_product_listings instead.',
      inputSchema: {
        team_slug: teamSlugSchema,
        ...paginationSchema,
        ...sortSchema,
        search: z.string().trim().optional(),
      },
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
      inputSchema: {
        team_slug: teamSlugSchema,
        outlet_id: z.string().uuid(),
      },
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
        'Create an outlet for the selected team. The API associates it with the authenticated publisher provider team. Collect the outlet name, website URL, location fields, index/date/author flags, and tag IDs before calling this tool. Use status=DRAFT when the user wants to save without submitting for review.',
      inputSchema: {
        team_slug: teamSlugSchema,
        ...outletPayloadSchema,
        status: z.literal('DRAFT').optional(),
      },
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
        'Update an outlet owned by the selected team (PUT). Send the full outlet payload, not just changed fields — PUT replaces tags if omitted, so always call get_outlet first and include existing tags. For editorial_requirements, omit the field to keep existing editorial rules unchanged, or pass null to clear them. Use status=DRAFT to keep it as a draft, or status=ACTIVE only when the user explicitly wants to submit it for review and get_publisher_agreement_status shows the publisher agreement is signed. It is not live until Presscart approves it. Report the returned status to the user: a submit returns PENDING_REVIEW, whether or not the agreement is signed. PENDING_AGREEMENT is set later, only if Presscart approves the outlet while the agreement is still unsigned. Do not say it is live. When Presscart approves, every linked product is switched on, so use set_product_active afterwards for any product that should stay off.',
      inputSchema: {
        team_slug: teamSlugSchema,
        outlet_id: z.string().uuid(),
        ...outletPayloadSchema,
        status: z.enum(['DRAFT', 'ACTIVE']).optional(),
        editorial_requirements: editorialRequirementsSchema
          .nullable()
          .optional()
          .describe(
            'Structured v1 editorial rules (prohibited_topics). Omit to keep unchanged, or pass null to clear.'
          ),
      },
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
    'update_outlet_niche_offer',
    {
      title: 'Update Outlet Niche Offer',
      description:
        'Update a publication niche topic answer or toggle an admin-configured niche add-on offer for an outlet owned by the selected publisher team (PATCH). Exactly one mode is allowed per call: Mode A toggles the add-on offer with offered alone (omit acceptance and notes); Mode B sets the topic answer with both acceptance (YES, MAYBE, NO, or null to clear) and notes (1-2000 chars without null bytes, or null to clear) while omitting offered. Mixed or incomplete combinations are rejected. Pricing and multipliers remain managed by Presscart.',
      inputSchema: {
        team_slug: teamSlugSchema,
        outlet_id: z.string().uuid(),
        niche: outletNicheSchema.describe('Niche topic identifier.'),
        offered: z
          .boolean()
          .optional()
          .describe(
            'Mode A (toggle offer): set true or false to toggle an admin-configured niche add-on offer. Omit acceptance and notes when passing offered.'
          ),
        acceptance: outletNicheAcceptanceSchema
          .nullable()
          .optional()
          .describe(
            'Mode B (topic answer): YES, MAYBE, NO, or null to clear. Must be provided together with notes, without offered.'
          ),
        notes: outletNicheNotesSchema
          .nullable()
          .optional()
          .describe(
            'Mode B (topic answer): editorial notes (1-2000 chars, no null bytes) or null to clear. Must be provided together with acceptance, without offered.'
          ),
      },
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'outlets.update');

      const hasOffered = input.offered !== undefined;
      const hasAcceptance = input.acceptance !== undefined;
      const hasNotes = input.notes !== undefined;

      const isToggleOfferMode = hasOffered && !hasAcceptance && !hasNotes;
      const isTopicAnswerMode = !hasOffered && hasAcceptance && hasNotes;

      if (!isToggleOfferMode && !isTopicAnswerMode) {
        throw new Error(
          'Provide either offered alone (to toggle the niche add-on offer), or both acceptance and notes together (pass null to clear either) without offered.'
        );
      }

      const body = isToggleOfferMode
        ? { offered: input.offered }
        : { acceptance: input.acceptance, notes: input.notes };

      const api = createPresscartApiClient(extra, options);
      const response = await api.patch(
        teamRoute(
          input.team_slug,
          `/outlets/${input.outlet_id}/niches/${encodeURIComponent(input.niche)}`
        ),
        body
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
      inputSchema: {
        team_slug: teamSlugSchema,
      },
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
      inputSchema: {
        team_slug: teamSlugSchema,
        outlet_id: z.string().uuid(),
      },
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
      inputSchema: {
        team_slug: teamSlugSchema,
        outlet_id: z.string().uuid(),
      },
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
      inputSchema: {
        team_slug: teamSlugSchema,
        outlet_id: z.string().uuid(),
      },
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
      inputSchema: {
        team_slug: teamSlugSchema,
        outlet_id: z.string().uuid(),
        document: authorizationDocumentSchema,
        authorizer_name: z.string().trim().min(1),
        authorizer_email: z.string().trim().email(),
        authorizer_role: z.string().trim().min(1),
      },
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
}
