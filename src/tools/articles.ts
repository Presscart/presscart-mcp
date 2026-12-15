import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { PresscartApiError } from '../api.js';
import {
  createPresscartApiClient,
  requirePermission,
  type ServerOptions,
} from '../utils/tool-context.js';
import {
  getArticleLiveUrl,
  omitInternalArticleUrls,
  redactGoogleDocUrlsInValue,
  safeBuildCampaignArticlePageUrl,
  safeBuildPublisherArticlePageUrl,
  stripArticleFileFields,
  type AppUrlConfig,
} from '../utils/article-urls.js';
import { appendQueryFilters, type QueryParams } from '../utils/query-filters.js';
import { assertGoogleDocUrl } from '../utils/file-upload.js';
import { isRecord } from '../utils/is-record.js';
import { normalizePriceFields } from '../utils/price-fields.js';
import { sanitizeSensitiveFields } from '../utils/sensitive-fields.js';
import { jsonResult } from '../utils/tool-result.js';
import { teamBySlugRoute, teamRoute } from '../utils/team-routes.js';
import { encodePathSegment } from '../utils/url-segments.js';
import { additiveWriteTool, readOnlyTool, replaceTool, updateTool } from './metadata.js';
import { CANONICAL_TOOL_OUTPUT_SCHEMAS } from './output-schemas.js';
import { paginationSchema, sortSchema, teamSlugSchema, uuidSchema } from './schemas.js';

const articleSourceSchema = z.enum(['google_doc', 'file_attachment']);
const publisherArticleStatusSchema = z.enum([
  'pending-publishing',
  'publishing',
  'completed',
  'published',
  'revision-requested',
  'needs-info',
  'rejected',
]);

const articleFileInputSchema = z.object({
  team_slug: teamSlugSchema,
  article_id: uuidSchema,
  source: articleSourceSchema,
  google_doc_url: z
    .string()
    .trim()
    .pipe(z.url())
    .optional()
    .describe(
      'HTTPS Google Docs URL (https://docs.google.com/...) for the client-written draft when source is google_doc.'
    ),
  file_id: uuidSchema.optional(),
});

type ArticleFileInput = z.infer<typeof articleFileInputSchema>;

const complianceCheckInputShape = {
  team_slug: teamSlugSchema,
  article_id: uuidSchema.describe('Article ID from list_campaign_articles.'),
};

const complianceCheckInputSchema = z.object(complianceCheckInputShape);

const complianceCheckGuidance =
  'Compliance findings (including claims and other findings) are advisory and do not block submit_article (pending-publishing), though submit_article still returns 409 COMPLIANCE_CHECK_RUNNING while a compliance scan is actively queued or checking. ' +
  'If a finished check has findings the user wants Presscart to review manually, confirm with the user and call request_compliance_check_review. ' +
  'Starting a check can return 400 for a missing title, 403 for a Presscart-written draft or insufficient access (COMPLIANCE_CHECK_NOT_CLIENT_DOCUMENT), and 409 NO_DRAFT_DOCUMENT for a missing draft. ' +
  'A 429 means checks were requested too often. Read next_allowed_at with get_article_compliance_check before trying again.';

export function registerArticleTools(server: McpServer, options: ServerOptions) {
  server.registerTool(
    'list_publisher_articles',
    {
      title: 'List Publisher Articles',
      description:
        'List publisher-owned content/articles for a publisher team, matching the dashboard publisher content page. Use this when a publisher asks for their content, submitted articles, published content, articles needing updates, content status, or article URLs. This does not list buyer campaign articles; use list_campaign_articles after selecting a buyer campaign. When the user asks for an article URL, use article_page_url for the Presscart article page and live_url only when available; do not present brief or draft document links as article URLs.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        ...paginationSchema,
        ...sortSchema,
        include_archived: z.boolean().optional(),
        filters: z
          .object({
            search: z.string().trim().min(1).optional(),
            status: z
              .union([publisherArticleStatusSchema, z.array(publisherArticleStatusSchema)])
              .optional(),
            overdue: z.boolean().optional(),
            start_date: z
              .string()
              .trim()
              .min(1)
              .optional()
              .describe('Filter by start date using the API-supported date format.'),
            end_date: z
              .string()
              .trim()
              .min(1)
              .optional()
              .describe('Filter by end date using the API-supported date format.'),
            product_ids: z
              .array(uuidSchema)
              .optional()
              .describe('Filter to publisher articles for specific product IDs.'),
          })
          .optional()
          .describe('Publisher-safe article filters from the dashboard content page.'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_publisher_articles,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'articles.lists');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, filters, ...params } = input;
      const query = appendQueryFilters(params as QueryParams, filters);
      const response = await api.get(teamRoute(team_slug, '/articles'), query);
      return jsonResult(withPublisherArticleUrls(response, options.runtimeEnv));
    }
  );

  server.registerTool(
    'get_article',
    {
      title: 'Get Article',
      description:
        'Fetch status, metadata, compliance/live-check state, and the Presscart article_page_url for one article. Requires article_id; call list_campaign_articles or list_publisher_articles first if you do not have it. Publishers and buyers must review brief/draft documents directly in the Presscart web app at article_page_url; Google Doc links and draft/brief files are never exposed through MCP.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        article_id: uuidSchema.describe(
          'Article ID from list_campaign_articles or list_publisher_articles.'
        ),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_article,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'articles.read');
      const api = createPresscartApiClient(extra, options);
      const [articleResult, teamResult] = await Promise.allSettled([
        api.get(teamRoute(input.team_slug, `/articles/${input.article_id}`)),
        api.get(teamBySlugRoute(input.team_slug)),
      ]);
      if (articleResult.status === 'rejected') {
        throw articleResult.reason;
      }
      const teamIsPublisher = readTeamIsPublisher(
        teamResult.status === 'fulfilled' ? teamResult.value : undefined
      );
      const audience = isRecord(articleResult.value)
        ? await resolveArticleAudience(api, input.team_slug, articleResult.value, teamIsPublisher)
        : 'ambiguous';
      return jsonResult(
        sanitizeArticleDetailResponse(
          articleResult.value,
          input.team_slug,
          input.article_id,
          audience,
          options.runtimeEnv
        )
      );
    }
  );

  server.registerTool(
    'get_article_order_line_items',
    {
      title: 'Get Article Order Line Items',
      description:
        'Fetch the article order line item and linked writing add-on line item for one article to check pricing and whether internal writing was purchased. Requires orders.read access and article_id from list_campaign_articles, list_publisher_articles, or get_article.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        article_id: uuidSchema.describe(
          'Article ID from list_campaign_articles, list_publisher_articles, or get_article.'
        ),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_article_order_line_items,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'orders.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(
        teamRoute(input.team_slug, `/articles/${input.article_id}/order-line-items`)
      );
      return jsonResult(sanitizeArticleValue(normalizePriceFields(response)));
    }
  );

  server.registerTool(
    'rename_article',
    {
      title: 'Rename Article',
      description:
        'Rename an article by setting a new title (for example, to set a missing title before running start_article_compliance_check). Only updates the article name; does not change article status or publish articles.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        article_id: uuidSchema.describe('Article ID from list_campaign_articles or get_article.'),
        name: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .describe('New non-empty title for the article (max 500 characters).'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.rename_article,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'articles.update');
      const api = createPresscartApiClient(extra, options);
      const response = await api.put(
        teamRoute(input.team_slug, `/articles/${input.article_id}`),
        { name: input.name }
      );
      return jsonResult(sanitizeArticleMutationResponse(response));
    }
  );

  server.registerTool(
    'upload_article',
    {
      title: 'Upload Article',
      description:
        'Use when the user already wrote their own article and wants to submit that article for review. For an uploaded file, call upload_files first and pass source=file_attachment with the returned file_id. For a Google Doc, pass source=google_doc with an HTTPS docs.google.com URL. Do not use this when the article has a writing add-on or the user wants Presscart internal writers to write the article; use request_article_writing instead.',
      inputSchema: articleFileInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.upload_article,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'articles.update');
      const api = createPresscartApiClient(extra, options);
      const body = buildArticleFileBody(input);
      const response = await api.post(
        teamRoute(input.team_slug, `/articles/${input.article_id}/upload-own-article`),
        body
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'replace_article_file',
    {
      title: 'Replace Article File',
      description:
        'Use when the user already submitted their own article and wants to replace it with a newer article file or Google Doc. For an uploaded file, call upload_files first and pass source=file_attachment with the returned file_id. For a Google Doc, pass source=google_doc with an HTTPS docs.google.com URL. Do not use this for internal writer requests.',
      inputSchema: articleFileInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.replace_article_file,
      annotations: replaceTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'articles.update');
      const api = createPresscartApiClient(extra, options);
      const body = buildArticleFileBody(input);
      const response = await api.post(
        teamRoute(input.team_slug, `/articles/${input.article_id}/replace-file`),
        body
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'get_article_compliance_check',
    {
      title: 'Get Article Compliance Check',
      description:
        'Read the newest compliance check for the current draft with articles.read access. This tool never starts a check. ' +
        'A state of not_checked means this draft has no check. Use start_article_compliance_check to check a titled article with a client-written draft. ' +
        'While the background check is queued or checking, poll this tool at modest intervals. Once it finishes, read outcome and the findings. ' +
        complianceCheckGuidance,
      inputSchema: complianceCheckInputSchema,
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_article_compliance_check,
      annotations: readOnlyTool,
    },
    async ({ team_slug, article_id }, extra) => {
      requirePermission(extra, options, 'articles.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get<Record<string, unknown>>(
        teamRoute(team_slug, `/articles/${article_id}/compliance-check`)
      );
      return complianceCheckResult(response);
    }
  );

  server.registerTool(
    'start_article_compliance_check',
    {
      title: 'Start Article Compliance Check',
      description:
        'Start a background check of rules, claims, writing and AI detection for a titled article with a client-written draft. Requires articles.update access. ' +
        'Use upload_article to supply a missing draft or replace_article_file to upload a revision. A running check of the same draft is reused. ' +
        'Poll get_article_compliance_check at modest intervals until it finishes, without calling start again. ' +
        complianceCheckGuidance,
      inputSchema: z.object({
        ...complianceCheckInputShape,
        reason: z
          .enum(['recheck', 'retry', 'submit'])
          .optional()
          .describe('Reason for starting the check. Defaults to recheck.'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.start_article_compliance_check,
      annotations: updateTool,
    },
    async ({ team_slug, article_id, reason = 'recheck' }, extra) => {
      requirePermission(extra, options, 'articles.update');
      const api = createPresscartApiClient(extra, options);
      const response = await api.post<Record<string, unknown>>(
        teamRoute(team_slug, `/articles/${article_id}/compliance-check`),
        { reason }
      );
      return complianceCheckResult(response);
    }
  );

  server.registerTool(
    'request_compliance_check_review',
    {
      title: 'Request Compliance Check Review',
      description:
        'Ask the Presscart team to manually review the newest draft compliance check — either specific flagged issues (issue_ids) or the whole check when issue_ids is empty/omitted. Call get_article_compliance_check first to verify the check is in a reviewable state and inspect valid issue_ids (for claim findings, submit claims[].id — not claims[].issue_id). Side effect: posts the review request as a public article comment attributed to the signed-in user and alerts the Presscart review team, so confirm with the user first. Returns 409 PRESS_RELEASE_CHECK_NOT_REVIEWABLE while checking or once passed, 409 PRESS_RELEASE_REVIEW_ALREADY_WAITING when a review request is already waiting, and 422 UNKNOWN_PRESS_RELEASE_ISSUES for an unknown issue_id (including submitting claims[].issue_id instead of claims[].id).',
      inputSchema: z.object({
        ...complianceCheckInputShape,
        issue_ids: z
          .array(
            z
              .string()
              .trim()
              .min(1)
              .max(64)
              .refine(value => !value.includes('\u0000'), 'issue_ids must not contain null bytes.')
          )
          .max(20)
          .optional()
          .describe(
            'Optional list of up to 20 issue IDs from get_article_compliance_check. For claim findings, submit claims[].id — not claims[].issue_id (submitting claims[].issue_id returns 422 UNKNOWN_PRESS_RELEASE_ISSUES). Omit or pass [] to request review of the whole check.'
          ),
        note: z
          .string()
          .trim()
          .max(2000)
          .refine(value => !value.includes('\u0000'), 'note must not contain null bytes.')
          .optional()
          .describe('Optional context for the Presscart review team (max 2,000 characters).'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.request_compliance_check_review,
      annotations: additiveWriteTool,
    },
    async ({ team_slug, article_id, issue_ids, note }, extra) => {
      requirePermission(extra, options, 'articles.update');
      const api = createPresscartApiClient(extra, options);
      const response = await api.post<Record<string, unknown>>(
        teamRoute(
          team_slug,
          `/articles/${encodePathSegment(article_id, 'article_id')}/compliance-check/review-requests`
        ),
        { issue_ids: issue_ids ?? [], note: note ?? '' }
      );
      return complianceCheckResult(response);
    }
  );

  server.registerTool(
    'submit_article',
    {
      title: 'Submit Article',
      description:
        'Submit only after the user confirms the article is ready for the requested step. Use draft-ready-for-review to request review. ' +
        'For a draft the user wrote, this starts a background compliance check when applicable: the article enters scanning-for-compliance and moves to draft-ready-for-review if it passes or needs-compliance-fixes if findings are flagged (returns 400 for a missing draft or title, 403 COMPLIANCE_CHECK_NOT_CLIENT_DOCUMENT for a Presscart-written draft or insufficient access, and 429 with next_allowed_at if rate-limited). ' +
        'Poll get_article_compliance_check for progress and findings. Findings (including claims and other findings) are advisory and do not block pending-publishing; if the article enters needs-compliance-fixes, the user can optionally revise the draft, upload the revision with replace_article_file, and run start_article_compliance_check again, or proceed once confirmed. ' +
        'Use pending-publishing after the user approves the draft for publishing. Compliance findings do not block pending-publishing; this action returns 409 COMPLIANCE_CHECK_RUNNING only while a compliance scan is actively queued or checking.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        article_id: uuidSchema,
        action: z.enum(['draft-ready-for-review', 'pending-publishing']),
        feedback: z.string().trim().nullable().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.submit_article,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'articles.update');
      const api = createPresscartApiClient(extra, options);
      const response = await api.post(teamRoute(input.team_slug, `/articles/${input.article_id}/submit`), {
        action: input.action,
        feedback: input.feedback ?? null,
      });
      return jsonResult(response);
    }
  );

  server.registerTool(
    'request_article_writing',
    {
      title: 'Request Article Writing',
      description:
        'Use when the user does not have their own written article, the article has a writing add-on, or the user wants Presscart internal writers to write it. This starts the internal writing flow for the article. If the campaign questionnaire is missing, call upload_campaign_questionnaire first or ask the user for the questionnaire. Do not use upload_article unless the user is providing their own finished article file or Google Doc.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        article_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.request_article_writing,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'articles.update');
      const api = createPresscartApiClient(extra, options);
      const response = await api.patch(
        teamRoute(input.team_slug, `/articles/${input.article_id}/request-writing`)
      );
      return jsonResult(response);
    }
  );
}

function complianceCheckResult(response: Record<string, unknown>) {
  return jsonResult(sanitizeArticleValue(response));
}

function buildArticleFileBody(input: ArticleFileInput) {
  if (input.source === 'google_doc') {
    if (!input.google_doc_url || input.file_id) {
      throw new Error('For source=google_doc, provide google_doc_url and do not provide file_id.');
    }

    assertGoogleDocUrl(input.google_doc_url);
    return {
      source: input.source,
      google_doc_url: input.google_doc_url,
      file_id: null,
    };
  }

  if (!input.file_id || input.google_doc_url) {
    throw new Error('For source=file_attachment, provide file_id and do not provide google_doc_url.');
  }

  return {
    source: input.source,
    google_doc_url: null,
    file_id: input.file_id,
  };
}

const PUBLISHER_ARTICLE_ALLOWED_FIELDS = new Set([
  'id',
  'name',
  'title',
  'description',
  'status',
  'content_status_id',
  'product_id',
  'product_name',
  'product',
  'outlet_id',
  'outlet_name',
  'outlet_logo',
  'outlet',
  'effective_at',
  'submitted_at',
  'expected_completion_date',
  'expected_completion_date_title',
  'due_date',
  'published_at',
  'updated_at',
  'created_at',
  'archived_at',
  'live_article_check',
  'publisher_payout',
  'publisher_payout_article_count',
  'addon',
  'addons',
  'includes',
  'comments',
  'writer',
  'support_agent',
  'is_client_own_draft',
  'last_live_article_check_id',
  'last_compliance_check_id',
  'order_item_id',
  'order_item',
  'is_overdue',
  'overdue',
]);

const LIVE_ARTICLE_CHECK_ALLOWED_FIELDS = new Set([
  'id',
  'article_id',
  'audience',
  'status',
  'content_source',
  'started_at',
  'completed_at',
  'created_at',
  'updated_at',
  'audience_messages',
  'issues',
  'summary',
  'passed',
  'issue_count',
  'critical_count',
]);

const LIVE_ARTICLE_CHECK_ISSUE_ALLOWED_FIELDS = new Set([
  'id',
  'issue_type',
  'severity',
  'title',
  'description',
  'location',
  'suggestion',
]);

const BUYER_ARTICLE_ALLOWED_FIELDS = new Set([
  ...PUBLISHER_ARTICLE_ALLOWED_FIELDS,
  'campaign_id',
  'profile_id',
]);

type ArticleAudience = 'publisher' | 'buyer' | 'ambiguous';

function readTeamIsPublisher(team: unknown): boolean | null {
  if (!isRecord(team)) return null;
  return typeof team.is_publisher === 'boolean' ? team.is_publisher : null;
}

function hasLiveCheckAudience(
  record: Record<string, unknown>,
  audience: 'publisher' | 'client'
): boolean {
  const liveCheck = record.live_article_check;
  if (!isRecord(liveCheck)) return false;
  if (liveCheck.audience === audience) return true;
  const audienceMessages = liveCheck.audience_messages;
  return (
    isRecord(audienceMessages) &&
    Object.hasOwn(audienceMessages, audience) &&
    audienceMessages[audience] !== undefined &&
    audienceMessages[audience] !== null
  );
}

function isPublisherArticleView(record: Record<string, unknown>): boolean {
  return (
    Object.hasOwn(record, 'publisher_payout') ||
    Object.hasOwn(record, 'publisher_payout_article_count') ||
    hasLiveCheckAudience(record, 'publisher')
  );
}

async function resolveArticleAudience(
  api: ReturnType<typeof createPresscartApiClient>,
  teamSlug: string,
  record: Record<string, unknown>,
  teamIsPublisher: boolean | null
): Promise<ArticleAudience> {
  if (record.audience === 'publisher') {
    return 'publisher';
  }
  if (record.audience === 'client') {
    return 'buyer';
  }
  if (isPublisherArticleView(record)) {
    return 'publisher';
  }
  if (hasLiveCheckAudience(record, 'client')) {
    return 'buyer';
  }
  if (teamIsPublisher === false) {
    return 'buyer';
  }
  if (teamIsPublisher === true) {
    const campaignId =
      typeof record.campaign_id === 'string' && record.campaign_id.trim().length > 0
        ? record.campaign_id.trim()
        : null;
    if (campaignId !== null) {
      let encodedCampaignId: string;
      try {
        encodedCampaignId = encodePathSegment(campaignId, 'campaign_id');
      } catch {
        return 'ambiguous';
      }
      try {
        await api.get(teamRoute(teamSlug, `/campaigns/${encodedCampaignId}`));
        return 'buyer';
      } catch (error) {
        if (error instanceof PresscartApiError && error.status === 404) {
          return 'publisher';
        }
        return 'ambiguous';
      }
    }
    return 'publisher';
  }
  return 'ambiguous';
}

function sanitizeArticleValue(value: unknown): unknown {
  return redactGoogleDocUrlsInValue(
    sanitizeSensitiveFields(stripArticleFileFields(omitInternalArticleUrls(value)))
  );
}

function sanitizeLiveArticleCheckIssue(issue: Record<string, unknown>): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const key in issue) {
    if (!Object.hasOwn(issue, key)) continue;
    if (key === '__proto__' || !LIVE_ARTICLE_CHECK_ISSUE_ALLOWED_FIELDS.has(key)) continue;
    projected[key] = redactGoogleDocUrlsInValue(issue[key]);
  }
  return projected;
}

function sanitizeLiveArticleCheck(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (!isRecord(value)) return null;

  const projected: Record<string, unknown> = {};
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (key === '__proto__' || !LIVE_ARTICLE_CHECK_ALLOWED_FIELDS.has(key)) continue;

    if (key === 'issues') {
      const rawIssues = value.issues;
      if (Array.isArray(rawIssues)) {
        projected.issues = rawIssues.filter(isRecord).map(sanitizeLiveArticleCheckIssue);
      } else {
        projected.issues = rawIssues === null ? null : [];
      }
      continue;
    }

    projected[key] = redactGoogleDocUrlsInValue(value[key]);
  }

  return projected;
}

function projectSanitizedArticleRecord(
  record: Record<string, unknown>,
  allowedFields: ReadonlySet<string>
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (key === '__proto__' || !allowedFields.has(key)) continue;
    projected[key] = record[key];
  }
  const sanitized = sanitizeArticleValue(projected);
  if (!isRecord(sanitized)) return {};
  if (Object.hasOwn(sanitized, 'live_article_check')) {
    sanitized.live_article_check = sanitizeLiveArticleCheck(sanitized.live_article_check);
  }
  return sanitized;
}

function sanitizeArticleDetailResponse(
  data: unknown,
  teamSlug: string,
  requestedArticleId: string,
  audience: ArticleAudience,
  runtimeEnv?: AppUrlConfig
): unknown {
  if (!isRecord(data)) return sanitizeArticleValue(data);

  const allowedFields =
    audience === 'buyer' ? BUYER_ARTICLE_ALLOWED_FIELDS : PUBLISHER_ARTICLE_ALLOWED_FIELDS;
  const sanitized = projectSanitizedArticleRecord(data, allowedFields);

  const rawId = Object.hasOwn(data, 'id') ? data.id : requestedArticleId;
  const articleId = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : null;

  let articlePageUrl: string | null = null;
  if (articleId) {
    if (audience === 'publisher') {
      articlePageUrl = safeBuildPublisherArticlePageUrl(articleId, runtimeEnv);
    } else if (audience === 'buyer') {
      const profileId =
        typeof data.profile_id === 'string' && data.profile_id.trim().length > 0
          ? data.profile_id.trim()
          : null;
      const campaignId =
        typeof data.campaign_id === 'string' && data.campaign_id.trim().length > 0
          ? data.campaign_id.trim()
          : null;
      if (profileId && campaignId) {
        articlePageUrl = safeBuildCampaignArticlePageUrl(
          {
            teamSlug,
            profileId,
            campaignId,
            articleId,
          },
          runtimeEnv
        );
      }
    }
  }

  return {
    ...sanitized,
    article_page_url: articlePageUrl,
    live_url: getArticleLiveUrl(data),
  };
}

function sanitizeArticleMutationResponse(data: unknown): unknown {
  if (!isRecord(data)) return sanitizeArticleValue(data);

  const sanitized = projectSanitizedArticleRecord(data, PUBLISHER_ARTICLE_ALLOWED_FIELDS);

  return {
    ...sanitized,
    ...(Object.hasOwn(data, 'live_url') ? { live_url: getArticleLiveUrl(data) } : {}),
  };
}

function withPublisherArticleUrls(data: unknown, runtimeEnv?: AppUrlConfig) {
  if (!isRecord(data) || !Array.isArray(data.records)) {
    return sanitizeArticleValue(data);
  }

  const envelope: Record<string, unknown> = {};
  for (const key in data) {
    if (!Object.hasOwn(data, key)) continue;
    if (key === '__proto__' || key === 'records') continue;
    envelope[key] = data[key];
  }
  const sanitizedEnvelope = sanitizeArticleValue(envelope);
  const baseEnvelope = isRecord(sanitizedEnvelope) ? sanitizedEnvelope : {};

  return {
    ...baseEnvelope,
    records: data.records.map((record) => {
      if (!isRecord(record)) return sanitizeArticleValue(record);

      const articlePageUrl =
        typeof record.id === 'string'
          ? safeBuildPublisherArticlePageUrl(record.id, runtimeEnv)
          : null;

      return {
        ...projectSanitizedArticleRecord(record, PUBLISHER_ARTICLE_ALLOWED_FIELDS),
        article_page_url: articlePageUrl,
        live_url: getArticleLiveUrl(record),
      };
    }),
  };
}
