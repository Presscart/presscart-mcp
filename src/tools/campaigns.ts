import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  createPresscartApiClient,
  requirePermission,
  resolveProfileId,
  type ServerOptions,
} from '../utils/tool-context.js';
import {
  getArticleLiveUrl,
  omitInternalArticleUrls,
  redactGoogleDocUrlsInValue,
  safeBuildCampaignArticlePageUrl,
  stripArticleFileFields,
  type AppUrlConfig,
} from '../utils/article-urls.js';
import { formatServerError } from '../utils/errors.js';
import { sanitizeSensitiveFields } from '../utils/sensitive-fields.js';
import { jsonResult } from '../utils/tool-result.js';
import { teamRoute } from '../utils/team-routes.js';
import { additiveWriteTool, readOnlyTool, updateTool } from './metadata.js';
import { CANONICAL_TOOL_OUTPUT_SCHEMAS } from './output-schemas.js';
import { orderItemRefSchema } from '../directory/output-schemas.js';
import { paginationSchema, sortSchema, teamSlugSchema, uuidSchema } from './schemas.js';

const uploadContentGroupInputSchema = z.object({
  campaign_id: uuidSchema.optional(),
  campaign_name: z.string().trim().min(1).optional(),
  order_item_ids: z.array(uuidSchema).min(1),
});

export function registerCampaignTools(server: McpServer, options: ServerOptions) {
  server.registerTool(
    'create_campaign',
    {
      title: 'Create Campaign',
      description:
        'Create a new Presscart campaign for a profile. Use only when the user explicitly wants a new campaign. If the user wants to use an existing campaign or is unsure, call list_campaigns first and let the user choose.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        profile_id: uuidSchema,
        name: z.string().trim().min(1),
        objectives: z.string().trim().min(1),
        description: z.string().trim().nullable().optional(),
        keywords: z.string().trim().nullable().optional(),
        target_audience: z.string().trim().nullable().optional(),
        tone: z.string().trim().nullable().optional(),
        writing_samples: z.string().trim().nullable().optional(),
        file_id: z.string().trim().nullable().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.create_campaign,
      annotations: additiveWriteTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'campaigns.create');
      const api = createPresscartApiClient(extra, options);
      const profileId = resolveProfileId(input.profile_id);
      const response = await api.post(teamRoute(input.team_slug, '/campaigns'), {
        profile_id: profileId,
        name: input.name,
        objectives: input.objectives,
        description: input.description ?? null,
        keywords: input.keywords ?? null,
        target_audience: input.target_audience ?? null,
        tone: input.tone ?? null,
        writing_samples: input.writing_samples ?? null,
        file_id: input.file_id ?? null,
      });
      return jsonResult(response);
    }
  );

  server.registerTool(
    'list_campaigns',
    {
      title: 'List Campaigns',
      description:
        'List campaigns for a profile in a team workspace. Use this when the user asks about campaign history/status, needs to select an existing campaign, or is adding purchased order items to a campaign. Do not call this only to recommend marketplace publication placements unless the user asks to connect the recommendations to an existing campaign.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        profile_id: uuidSchema,
        ...paginationSchema,
        ...sortSchema,
        search: z.string().trim().min(1).optional(),
        include_archived: z.boolean().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_campaigns,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'campaigns.lists');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, profile_id, ...query } = input;
      const response = await api.get(
        teamRoute(team_slug, `/profiles/${profile_id}/campaigns`),
        query
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'get_campaign',
    {
      title: 'Get Campaign',
      description:
        'Fetch one Presscart campaign by UUID. Use after list_campaigns when the user asks for details about a specific campaign, or before campaign-specific follow-up actions. Do not call this for every campaign in a list.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        campaign_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_campaign,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'campaigns.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(teamRoute(input.team_slug, `/campaigns/${input.campaign_id}`));
      return jsonResult(response);
    }
  );

  server.registerTool(
    'update_campaign',
    {
      title: 'Update Campaign',
      description:
        'Update an existing campaign and its questionnaire fields: name, description, objectives, keywords, target_audience, tone, writing_samples, and file_id. Provide at least one field to update; omitted fields remain unchanged, and nullable fields (description, keywords, target_audience, tone, writing_samples, file_id) can be cleared with null (objectives is not nullable). Does not edit article content or order items.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        campaign_id: uuidSchema,
        name: z.string().trim().min(1).optional(),
        description: z.string().nullable().optional(),
        objectives: z.string().optional(),
        keywords: z.string().nullable().optional(),
        target_audience: z.string().nullable().optional(),
        tone: z.string().nullable().optional(),
        writing_samples: z.string().nullable().optional(),
        file_id: z.string().nullable().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.update_campaign,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'campaigns.update');
      const payload = buildCampaignUpdatePayload(input);
      if (Object.keys(payload).length === 0) {
        throw new Error(
          'Provide at least one campaign field to update (name, description, objectives, keywords, target_audience, tone, writing_samples, or file_id).'
        );
      }

      const api = createPresscartApiClient(extra, options);
      const response = await api.put(
        teamRoute(input.team_slug, `/campaigns/${input.campaign_id}`),
        payload
      );
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'list_campaign_articles',
    {
      title: 'List Campaign Articles',
      description:
        'List articles in a campaign. Use this after selecting a campaign or after add_order_items_to_campaign when the user wants to work on campaign articles. The response includes article records plus an article_queue summary with statuses, add-ons, and a recommended next article. If an article has add-ons, suggest request_article_writing instead of asking the user to upload their own article. When the user asks for an article URL, use article_page_url for the Presscart article page and live_url only when available; do not present brief or draft document links as article URLs.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        profile_id: uuidSchema
          .optional()
          .describe(
            'Optional profile ID. Provide it when available so article_page_url can point directly to the campaign article page.'
          ),
        campaign_id: uuidSchema,
        ...paginationSchema,
        ...sortSchema,
        include_archived: z.boolean().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_campaign_articles,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'articles.lists');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, profile_id, campaign_id, ...query } = input;
      const response = await api.get<CampaignArticlesResponse>(
        teamRoute(team_slug, `/campaigns/${campaign_id}/articles`),
        query
      );
      return jsonResult(
        buildCampaignArticlesResult(response, {
          teamSlug: team_slug,
          profileId: profile_id,
          campaignId: campaign_id,
          runtimeEnv: options.runtimeEnv,
        })
      );
    }
  );

  server.registerTool(
    'add_order_items_to_campaign',
    {
      title: 'Add Order Items To Campaign',
      description:
        'Assign all unassigned base placements (pending items not yet in a campaign) of a paid order to one campaign or split them across multiple new or existing campaigns in a single atomic call; add-ons attach automatically. Every pending base placement on the order must be covered exactly once across the call. Do not call this tool for unpaid, pending, draft, or checkout-created orders; if an order is not paid, tell the user it must be paid before its items can be added to a campaign. For a single campaign, pass exactly one of campaign_id or campaign_name (omit order_item_ids to assign all pending placements, or pass order_item_ids covering every pending base placement on the order). For multiple campaigns, pass groups covering every unassigned base placement across the groups (cannot be combined with top-level campaign_id, campaign_name, or order_item_ids). To assign only a partial subset of unassigned order items to an existing campaign, use assign_order_items_to_campaign instead.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        profile_id: uuidSchema.describe(
          'The upload API takes the profile from the order; profile_id is used only as a fallback for article_page_url links if the order payload omits profile_id.'
        ),
        order_id: uuidSchema,
        campaign_id: uuidSchema.optional(),
        campaign_name: z.string().trim().min(1).optional(),
        order_item_ids: z
          .array(uuidSchema)
          .min(1)
          .optional()
          .describe(
            'Optional list of unassigned base order item IDs for single-campaign assignment. Must cover every pending base placement on the order (omit to default to all pending placements). To assign only a partial subset to an existing campaign, use assign_order_items_to_campaign instead. Cannot be combined with groups.'
          ),
        groups: z
          .array(uploadContentGroupInputSchema)
          .min(1)
          .optional()
          .describe(
            'Multi-campaign assignment groups. Each group must specify either campaign_id or campaign_name (not both) plus unique order_item_ids, and the union across all groups must cover every unassigned base placement on the order exactly once. To assign only a partial subset to an existing campaign, use assign_order_items_to_campaign instead. Cannot be combined with top-level campaign_id, campaign_name, or order_item_ids.'
          ),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.add_order_items_to_campaign,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'campaigns.update');

      let validatedGroups: UploadContentPayloadGroup[] | undefined;
      if (input.groups !== undefined) {
        if (
          input.campaign_id !== undefined ||
          input.campaign_name !== undefined ||
          input.order_item_ids !== undefined
        ) {
          throw new Error(
            'Cannot combine groups with top-level campaign_id, campaign_name, or order_item_ids.'
          );
        }
        validatedGroups = normalizeUploadGroups(input.groups);
      } else {
        const hasCampaignId = Boolean(input.campaign_id);
        const hasCampaignName = Boolean(input.campaign_name);

        if (hasCampaignId === hasCampaignName) {
          throw new Error('Provide exactly one of campaign_id or campaign_name.');
        }

        if (input.order_item_ids !== undefined && !hasUniqueCaseInsensitiveIds(input.order_item_ids)) {
          throw new Error('Order item IDs must be unique.');
        }
      }

      const api = createPresscartApiClient(extra, options);
      // The team order route always returns each line's order_items, so no query param is needed.
      const order = await api.get<OrderLineItemsResponse>(
        teamRoute(input.team_slug, `/orders/${input.order_id}`)
      );
      const pendingOrderItemIds = collectPendingBaseOrderItemIds(order);

      if (pendingOrderItemIds.length === 0) {
        throw new Error(
          'This order has no paid placements waiting to be added to a campaign. It may be unpaid, or its placements are already in a campaign. Use get_order to check the order status and its items, or list_campaigns to find the campaign they are already in.'
        );
      }

      const requestGroups = buildUploadContentRequestGroups({
        validatedGroups,
        campaignId: input.campaign_id,
        campaignName: input.campaign_name,
        orderItemIds: input.order_item_ids,
        pendingOrderItemIds,
      });

      const response = await api.post<unknown>(
        teamRoute(input.team_slug, '/campaigns/upload-content'),
        {
          order_id: input.order_id,
          groups: requestGroups,
        }
      );

      const parsed = uploadContentResponseSchema.safeParse(response);
      if (!parsed.success || parsed.data.campaign_ids.length !== requestGroups.length) {
        throw new Error(
          'Presscart did not return a campaign id for the upload. Use list_campaigns to check whether the items were added before retrying.'
        );
      }

      const campaignIds = parsed.data.campaign_ids;
      const orderProfileId =
        typeof order?.profile_id === 'string' && order.profile_id.trim().length > 0
          ? order.profile_id.trim()
          : undefined;
      const resolvedProfileId = orderProfileId ?? input.profile_id;

      if (campaignIds.length === 1) {
        const [campaignId] = campaignIds;
        const articleQueue = await readCampaignArticleQueue(api, input.team_slug, campaignId);
        return jsonResult({
          ...buildAddOrderItemsToCampaignResult({ campaign_id: campaignId }, articleQueue, {
            teamSlug: input.team_slug,
            profileId: resolvedProfileId,
            campaignId,
            runtimeEnv: options.runtimeEnv,
          }),
          campaign_ids: campaignIds,
        });
      }

      const campaignQueues = await mapWithConcurrency(campaignIds, 5, async campaignId => ({
        campaignId,
        articleQueue: await readCampaignArticleQueue(api, input.team_slug, campaignId),
      }));

      return jsonResult(
        buildMultiCampaignAddOrderItemsResult(campaignIds, campaignQueues, {
          teamSlug: input.team_slug,
          profileId: resolvedProfileId,
          runtimeEnv: options.runtimeEnv,
        })
      );
    }
  );

  server.registerTool(
    'assign_order_items_to_campaign',
    {
      title: 'Assign Order Items To Campaign',
      description:
        'Assign a subset of unassigned paid order items directly to an existing campaign without needing an order_id. Use list_profile_order_items to find unassigned order_item_ids and list_campaigns to choose campaign_id. For assigning all pending placements of a single order or splitting an order across multiple campaigns in one call, use add_order_items_to_campaign.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        campaign_id: uuidSchema.describe('Existing campaign ID from list_campaigns.'),
        order_item_ids: z
          .array(uuidSchema)
          .min(1)
          .refine(hasUniqueCaseInsensitiveIds, {
            message: 'Order item IDs must be unique.',
          })
          .describe(
            'Unique unassigned paid order item IDs to assign directly to campaign_id. Use list_profile_order_items to find unassigned IDs.'
          ),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.assign_order_items_to_campaign,
      annotations: additiveWriteTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'campaigns.update');
      if (!hasUniqueCaseInsensitiveIds(input.order_item_ids)) {
        throw new Error('Order item IDs must be unique.');
      }

      const api = createPresscartApiClient(extra, options);
      const response = await api.post(
        teamRoute(input.team_slug, `/campaigns/${input.campaign_id}/order-items`),
        { order_item_ids: input.order_item_ids }
      );
      return jsonResult(
        redactGoogleDocUrlsInValue(
          sanitizeSensitiveFields(stripArticleFileFields(omitInternalArticleUrls(response)))
        )
      );
    }
  );

  server.registerTool(
    'move_order_items_to_campaign',
    {
      title: 'Move Order Items To Campaign',
      description:
        'Move 1 to 50 order items (and their articles) from their current campaign into the target campaign_id. Use list_campaigns to select the target campaign_id and list_profile_order_items or list_campaign_articles to find the order_item_ids.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        campaign_id: uuidSchema.describe('Target campaign ID from list_campaigns.'),
        order_item_ids: z
          .array(uuidSchema)
          .min(1)
          .max(50)
          .refine(hasUniqueCaseInsensitiveIds, {
            message: 'Order item IDs must be unique.',
          })
          .describe(
            '1 to 50 unique order item IDs (along with their articles) to move into campaign_id.'
          ),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.move_order_items_to_campaign,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'campaigns.update');
      if (!hasUniqueCaseInsensitiveIds(input.order_item_ids)) {
        throw new Error('Order item IDs must be unique.');
      }

      const api = createPresscartApiClient(extra, options);
      const response = await api.patch(
        teamRoute(input.team_slug, `/campaigns/${input.campaign_id}/order-items`),
        { order_item_ids: input.order_item_ids }
      );
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'get_campaign_article_status',
    {
      title: 'Get Campaign Article Status',
      description:
        'Get article status counts for a Presscart campaign. Use when the user asks for a campaign article/status summary. If list_campaign_articles was just called, prefer its article_queue/status information instead of making this extra request.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        campaign_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_campaign_article_status,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'campaigns.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(
        teamRoute(input.team_slug, `/campaigns/${input.campaign_id}/articles/status-count`)
      );
      return jsonResult(response);
    }
  );
}

type UploadContentPayloadGroup =
  | { campaign_id: string; order_item_ids: string[] }
  | { campaign_name: string; order_item_ids: string[] };

// One campaign id per request group, in request order.
const uploadContentResponseSchema = z.looseObject({
  campaign_ids: z.array(uuidSchema).min(1),
});

type CampaignUpdateInput = {
  name?: string;
  description?: string | null;
  objectives?: string;
  keywords?: string | null;
  target_audience?: string | null;
  tone?: string | null;
  writing_samples?: string | null;
  file_id?: string | null;
};

function buildCampaignUpdatePayload(input: CampaignUpdateInput): Record<string, string | null> {
  const payload: Record<string, string | null> = {};
  if (input.name !== undefined) payload.name = input.name;
  if (input.description !== undefined) payload.description = input.description;
  if (input.objectives !== undefined) payload.objectives = input.objectives;
  if (input.keywords !== undefined) payload.keywords = input.keywords;
  if (input.target_audience !== undefined) payload.target_audience = input.target_audience;
  if (input.tone !== undefined) payload.tone = input.tone;
  if (input.writing_samples !== undefined) payload.writing_samples = input.writing_samples;
  if (input.file_id !== undefined) payload.file_id = input.file_id;
  return payload;
}

function hasUniqueCaseInsensitiveIds(ids: readonly string[]): boolean {
  return new Set(ids.map(id => id.toLowerCase())).size === ids.length;
}

function normalizeUploadGroups(
  groups: z.infer<typeof uploadContentGroupInputSchema>[]
): UploadContentPayloadGroup[] {
  const seenCampaignNames = new Set<string>();
  const seenCampaignIds = new Set<string>();
  const seenOrderItemIds = new Set<string>();
  const normalized: UploadContentPayloadGroup[] = [];

  for (const group of groups) {
    const hasId = group.campaign_id !== undefined;
    const hasName = group.campaign_name !== undefined;
    if (hasId === hasName) {
      throw new Error('Each group must provide exactly one of campaign_id or campaign_name.');
    }

    const groupOrderItemIds = new Set<string>();
    for (const orderItemId of group.order_item_ids) {
      const normalizedItemId = orderItemId.toLowerCase();
      if (groupOrderItemIds.has(normalizedItemId)) {
        throw new Error('Order item IDs must be unique within a group.');
      }
      groupOrderItemIds.add(normalizedItemId);
      if (seenOrderItemIds.has(normalizedItemId)) {
        throw new Error('Order item IDs must be unique across groups.');
      }
      seenOrderItemIds.add(normalizedItemId);
    }

    if (group.campaign_id !== undefined) {
      const normalizedId = group.campaign_id.toLowerCase();
      if (seenCampaignIds.has(normalizedId)) {
        throw new Error('Campaign IDs must be unique across groups.');
      }
      seenCampaignIds.add(normalizedId);
      normalized.push({
        campaign_id: group.campaign_id,
        order_item_ids: group.order_item_ids,
      });
    } else if (group.campaign_name !== undefined) {
      const normalizedName = group.campaign_name.trim().toLowerCase();
      if (seenCampaignNames.has(normalizedName)) {
        throw new Error('Campaign names must be unique across groups.');
      }
      seenCampaignNames.add(normalizedName);
      normalized.push({
        campaign_name: group.campaign_name,
        order_item_ids: group.order_item_ids,
      });
    }
  }

  return normalized;
}

function resolvePendingOrderItemIds(
  requestedIds: readonly string[],
  pendingOrderItemIds: readonly string[]
): string[] {
  const pendingByLower = new Map(pendingOrderItemIds.map(id => [id.toLowerCase(), id]));
  const invalidIds: string[] = [];
  const canonicalIds: string[] = [];

  for (const requestedId of requestedIds) {
    const match = pendingByLower.get(requestedId.toLowerCase());
    if (match === undefined) {
      invalidIds.push(requestedId);
    } else {
      canonicalIds.push(match);
    }
  }

  if (invalidIds.length > 0) {
    throw new Error(
      `Requested order_item_ids are not unassigned placements on this order: ${invalidIds.join(', ')}. Use get_order to check the order's unassigned items.`
    );
  }

  return canonicalIds;
}

function assertAllPendingOrderItemsCovered(
  coveredIds: readonly string[],
  pendingOrderItemIds: readonly string[]
): void {
  const coveredLower = new Set(coveredIds.map(id => id.toLowerCase()));
  const missingIds = pendingOrderItemIds.filter(id => !coveredLower.has(id.toLowerCase()));

  if (missingIds.length > 0) {
    const countLabel =
      missingIds.length === 1
        ? '1 unassigned base placement is'
        : `${missingIds.length} unassigned base placements are`;
    throw new Error(
      `add_order_items_to_campaign must cover every unassigned base placement on this order, but ${countLabel} missing: ${missingIds.join(', ')}. Include every pending placement across groups in add_order_items_to_campaign, or use assign_order_items_to_campaign to assign only a subset to an existing campaign.`
    );
  }
}

function buildUploadContentRequestGroups(params: {
  validatedGroups?: UploadContentPayloadGroup[];
  campaignId?: string;
  campaignName?: string;
  orderItemIds?: string[];
  pendingOrderItemIds: string[];
}): UploadContentPayloadGroup[] {
  if (params.validatedGroups !== undefined) {
    const requestGroups = params.validatedGroups.map(group => {
      const canonicalItemIds = resolvePendingOrderItemIds(
        group.order_item_ids,
        params.pendingOrderItemIds
      );
      return 'campaign_id' in group
        ? { campaign_id: group.campaign_id, order_item_ids: canonicalItemIds }
        : { campaign_name: group.campaign_name, order_item_ids: canonicalItemIds };
    });
    assertAllPendingOrderItemsCovered(
      requestGroups.flatMap(group => group.order_item_ids),
      params.pendingOrderItemIds
    );
    return requestGroups;
  }

  const targetOrderItemIds =
    params.orderItemIds !== undefined
      ? resolvePendingOrderItemIds(params.orderItemIds, params.pendingOrderItemIds)
      : params.pendingOrderItemIds;

  if (params.orderItemIds !== undefined) {
    assertAllPendingOrderItemsCovered(targetOrderItemIds, params.pendingOrderItemIds);
  }

  if (params.campaignId !== undefined) {
    return [{ campaign_id: params.campaignId, order_item_ids: targetOrderItemIds }];
  }
  if (params.campaignName !== undefined) {
    return [{ campaign_name: params.campaignName, order_item_ids: targetOrderItemIds }];
  }
  throw new Error('Provide exactly one of campaign_id or campaign_name.');
}

type AddedCampaign = {
  campaign_id: string;
};

const orderLineItemsResponseSchema = z.looseObject({
  profile_id: z.string().nullable().optional(),
  line_items: z
    .array(
      z.looseObject({
        is_add_on: z.boolean().nullable().optional(),
        order_items: z
          .array(
            orderItemRefSchema
              .partial()
              .extend({ is_add_on: z.boolean().nullable().optional() })
              .loose()
          )
          .nullable()
          .optional(),
      })
    )
    .nullable()
    .optional(),
});

type OrderLineItemsResponse = z.infer<typeof orderLineItemsResponseSchema>;

// The API requires the upload to cover every pending placement exactly once, and attaches
// add-on items itself, so only unassigned base (non add-on) order items are sent.
// Prefer each item's is_add_on; if that field is missing (older API), fall back to the line item.
export function collectPendingBaseOrderItemIds(
  order: OrderLineItemsResponse | null | undefined
): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const lineItem of order?.line_items ?? []) {
    for (const item of lineItem?.order_items ?? []) {
      if (typeof item?.id !== 'string' || item.campaign_id) continue;
      const id = item.id.trim();
      if (id.length === 0) continue;
      if ((item.is_add_on ?? lineItem?.is_add_on) === true) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

type CampaignArticleStatus = {
  name?: string | null;
  prefix?: string | null;
};

type CampaignArticleRecord = {
  id?: string;
  name?: string | null;
  live_url?: string | null;
  brief_google_doc_url?: string | null;
  draft_google_doc_url?: string | null;
  google_doc_url?: string | null;
  status?: CampaignArticleStatus[] | null;
  expected_completion_date_title?: string | null;
  expected_completion_date?: string | null;
  order_item?: {
    name?: string | null;
    addons?: {
      name?: string | null;
    }[] | null;
    outlet?: {
      name?: string | null;
    } | null;
  } | null;
};

type CampaignArticlesResponse = {
  records?: CampaignArticleRecord[];
  total_records?: number;
};

type ArticleQueueResult =
  | {
      available: true;
      records: CampaignArticleRecord[];
      total_records: number;
    }
  | {
      available: false;
      reason: string;
    };

type ArticleQueueItem = {
  article_id?: string;
  campaign_id?: string;
  article_page_url: string | null;
  live_url: string | null;
  name: string | null | undefined;
  product_name: string | null;
  outlet_name: string | null;
  addons: string[];
  has_addons: boolean;
  status: string | null;
  status_prefix: string | null;
  expected_completion_date_title: string | null;
  expected_completion_date: string | null;
};

type CampaignArticleUrlContext = {
  teamSlug: string;
  profileId?: string;
  campaignId: string;
  runtimeEnv?: AppUrlConfig;
};

export function buildCampaignArticlesResult(
  response: CampaignArticlesResponse,
  urlContext?: CampaignArticleUrlContext
) {
  const articleQueue: ArticleQueueResult = {
    available: true,
    records: response.records ?? [],
    total_records: response.total_records ?? response.records?.length ?? 0,
  };
  const summary = buildArticleQueueSummary(articleQueue, urlContext);

  return {
    ...response,
    records: response.records?.map(article => withCampaignArticleUrls(article, urlContext)),
    ...summary,
  };
}

async function readCampaignArticleQueue(
  api: ReturnType<typeof createPresscartApiClient>,
  teamSlug: string,
  campaignId: string
): Promise<ArticleQueueResult> {
  try {
    const response = await api.get<CampaignArticlesResponse>(
      teamRoute(teamSlug, `/campaigns/${campaignId}/articles`),
      {
        limit: 25,
        page: 1,
        sort_by: 'created_at',
        order_by: 'desc',
      }
    );

    return {
      available: true,
      records: response.records ?? [],
      total_records: response.total_records ?? response.records?.length ?? 0,
    };
  } catch (error) {
    return {
      available: false,
      reason: formatServerError(error),
    };
  }
}

export function buildAddOrderItemsToCampaignResult(
  response: AddedCampaign,
  articleQueue: ArticleQueueResult,
  urlContext?: CampaignArticleUrlContext
) {
  if (!articleQueue.available) {
    return {
      campaign_id: response.campaign_id,
      message: 'Order items were added to the campaign.',
      next_step:
        'Open the campaign article list before telling the user which article to work on next.',
      article_queue: [],
      status_counts: {},
      recommended_article_id: null,
      article_queue_available: false,
      article_queue_error: articleQueue.reason,
    };
  }

  const summary = buildArticleQueueSummary(articleQueue, urlContext);

  return {
    campaign_id: response.campaign_id,
    message: `Order items were added to the campaign. The campaign now has ${articleQueue.total_records} article${articleQueue.total_records === 1 ? '' : 's'}.`,
    ...summary,
  };
}

function buildMultiCampaignAddOrderItemsResult(
  campaignIds: string[],
  campaignQueues: Array<{ campaignId: string; articleQueue: ArticleQueueResult }>,
  urlContext: { teamSlug: string; profileId?: string; runtimeEnv?: AppUrlConfig }
) {
  const primaryCampaignId = campaignIds[0];
  const allItems: ArticleQueueItem[] = [];
  let totalRecords = 0;
  let availableCount = 0;
  const queueErrors: string[] = [];

  for (const entry of campaignQueues) {
    if (!entry.articleQueue.available) {
      queueErrors.push(entry.articleQueue.reason);
      continue;
    }

    availableCount += 1;
    totalRecords += entry.articleQueue.total_records;
    allItems.push(
      ...mapArticleQueueItems(entry.articleQueue.records, {
        teamSlug: urlContext.teamSlug,
        profileId: urlContext.profileId,
        campaignId: entry.campaignId,
        runtimeEnv: urlContext.runtimeEnv,
      })
    );
  }

  if (availableCount === 0) {
    return {
      campaign_id: primaryCampaignId,
      campaign_ids: campaignIds,
      message: `Order items were added to ${campaignIds.length} campaigns.`,
      next_step:
        'Open the campaign article lists before telling the user which article to work on next.',
      article_queue: [],
      status_counts: {},
      recommended_article_id: null,
      article_queue_available: false,
      article_queue_error: queueErrors[0] ?? 'Unable to load campaign article queues.',
    };
  }

  const summary = summarizeArticleQueueItems(allItems);

  return {
    campaign_id: primaryCampaignId,
    campaign_ids: campaignIds,
    message: `Order items were added to ${campaignIds.length} campaigns. The campaigns now have ${totalRecords} article${totalRecords === 1 ? '' : 's'}.`,
    ...summary,
    ...(queueErrors.length > 0
      ? {
          article_queue_available: false,
          article_queue_error: queueErrors[0],
        }
      : {}),
  };
}

function buildArticleQueueSummary(
  articleQueue: Extract<ArticleQueueResult, { available: true }>,
  urlContext?: CampaignArticleUrlContext
) {
  return summarizeArticleQueueItems(mapArticleQueueItems(articleQueue.records, urlContext));
}

function mapArticleQueueItems(
  records: CampaignArticleRecord[],
  urlContext?: CampaignArticleUrlContext
): ArticleQueueItem[] {
  return records.map(article => {
    const latestStatus = article.status?.[0];
    return {
      article_id: article.id,
      ...(urlContext?.campaignId ? { campaign_id: urlContext.campaignId } : {}),
      article_page_url: urlContext
        ? safeBuildCampaignArticlePageUrl(
            {
              teamSlug: urlContext.teamSlug,
              profileId: urlContext.profileId,
              campaignId: urlContext.campaignId,
              articleId: article.id,
            },
            urlContext.runtimeEnv
          )
        : null,
      live_url: getArticleLiveUrl(article as Record<string, unknown>),
      name: article.name,
      product_name: article.order_item?.name ?? null,
      outlet_name: article.order_item?.outlet?.name ?? null,
      addons: article.order_item?.addons?.map(addon => addon.name).filter(isString) ?? [],
      has_addons: Boolean(article.order_item?.addons?.length),
      status: latestStatus?.name ?? null,
      status_prefix: latestStatus?.prefix ?? null,
      expected_completion_date_title: article.expected_completion_date_title ?? null,
      expected_completion_date: article.expected_completion_date ?? null,
    };
  });
}

function summarizeArticleQueueItems(articles: ArticleQueueItem[]) {
  const recommendedArticle = pickRecommendedArticle(articles);
  const status_counts = countArticleStatuses(articles);

  return {
    next_step: buildNextStep(articles.length, recommendedArticle),
    article_queue: articles,
    status_counts,
    recommended_article_id: recommendedArticle?.article_id ?? null,
  };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function buildNextStep(articleCount: number, recommendedArticle: ArticleQueueItem | undefined) {
  if (articleCount === 0) {
    return 'No campaign articles were returned yet. Refresh the campaign articles before giving the user a next step.';
  }

  if (!recommendedArticle) {
    return 'Review the campaign article queue and ask the user which article they want to work on first.';
  }

  const articleLabel = recommendedArticle.name ?? recommendedArticle.product_name ?? 'the first article';
  const appApprovalMessage =
    'Approve it in the application so you can review the content thoroughly before moving it forward.';
  const hasAddOns = recommendedArticle.has_addons;

  if (
    recommendedArticle.status_prefix === 'brief-ready-for-review' ||
    recommendedArticle.status_prefix === 'draft-ready-for-review'
  ) {
    return `${articleLabel} is ready for review. ${appApprovalMessage}`;
  }

  if (recommendedArticle.status_prefix === 'pending-content-brief') {
    return `${articleLabel} is queued for internal writing. The user does not need to upload their own article for this item; wait for the brief or draft to be ready for review.`;
  }

  if (hasAddOns) {
    const addOnLabel = recommendedArticle.addons.length
      ? ` Add-ons: ${recommendedArticle.addons.join(', ')}.`
      : '';
    return `${articleLabel} includes an add-on, so suggest request_article_writing instead of asking the user to upload their own article.${addOnLabel}`;
  }

  if (
    recommendedArticle.status_prefix === 'request-revision' ||
    recommendedArticle.status_prefix === 'needs-info' ||
    recommendedArticle.status_prefix === 'brief-update-requested' ||
    recommendedArticle.status_prefix === 'draft-update-requested' ||
    recommendedArticle.status_prefix === 'rejected'
  ) {
    return `${articleLabel} needs a user response before it can move forward. Current status: ${recommendedArticle.status ?? 'unknown'}.`;
  }

  if (articleCount === 1) {
    return `Start working on ${articleLabel}. Current status: ${recommendedArticle.status ?? 'unknown'}.`;
  }

  return `Start with ${articleLabel}. It is the first actionable article in the campaign queue. Current status: ${recommendedArticle.status ?? 'unknown'}.`;
}

function pickRecommendedArticle(articles: ArticleQueueItem[]) {
  return [...articles].sort((left, right) => {
    return getStatusPriority(left.status_prefix) - getStatusPriority(right.status_prefix);
  })[0];
}

function getStatusPriority(statusPrefix: string | null | undefined) {
  switch (statusPrefix) {
    case 'action-required':
      return 0;
    case 'brief-update-requested':
    case 'draft-update-requested':
    case 'request-revision':
    case 'needs-info':
    case 'rejected':
      return 1;
    case 'brief-ready-for-review':
    case 'draft-ready-for-review':
      return 2;
    case 'pending-content-brief':
      return 3;
    case 'pending-publishing':
      return 4;
    default:
      return 5;
  }
}

function countArticleStatuses(articles: ArticleQueueItem[]) {
  return articles.reduce<Record<string, number>>((counts, article) => {
    const key = article.status_prefix ?? 'unknown';
    counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  }, {});
}

function withCampaignArticleUrls(
  article: CampaignArticleRecord,
  urlContext?: CampaignArticleUrlContext
) {
  return {
    ...omitInternalArticleUrls(article as Record<string, unknown>),
    article_page_url: urlContext
      ? safeBuildCampaignArticlePageUrl(
          {
            teamSlug: urlContext.teamSlug,
            profileId: urlContext.profileId,
            campaignId: urlContext.campaignId,
            articleId: article.id,
          },
          urlContext.runtimeEnv
        )
      : null,
    live_url: getArticleLiveUrl(article as Record<string, unknown>),
  };
}

function isString(value: string | null | undefined): value is string {
  return typeof value === 'string';
}
