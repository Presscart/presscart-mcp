import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { IDEMPOTENCY_KEY_PATTERN } from '../api.js';
import {
  createPresscartApiClient,
  requirePermission,
  resolveProfileId,
  resolveTeamId,
  resolveTeamSlug,
  type ServerOptions,
} from '../utils/tool-context.js';
import { CONTROL_CHAR_PATTERN, getPresscartAppUrl, type AppUrlConfig } from '../utils/article-urls.js';
import { isRecord } from '../utils/is-record.js';
import { normalizePriceFields } from '../utils/price-fields.js';
import { appendQueryFilters } from '../utils/query-filters.js';
import { sanitizeSensitiveFields } from '../utils/sensitive-fields.js';
import { jsonResult } from '../utils/tool-result.js';
import { teamIdRoute, teamRoute } from '../utils/team-routes.js';
import { encodePathSegment } from '../utils/url-segments.js';
import { additiveWriteTool, readOnlyTool } from './metadata.js';
import { CANONICAL_TOOL_OUTPUT_SCHEMAS } from './output-schemas.js';
import { paginationSchema, sortSchema, teamSlugSchema, uuidSchema } from './schemas.js';

const orderLineItemSchema = z
  .object({
    product_id: uuidSchema,
    quantity: z.number().int().positive(),
    is_add_on: z.boolean(),
    linked_order_line_item_id: uuidSchema.optional(),
    outlet_niche_id: uuidSchema
      .optional()
      .describe(
        'Optional outlet niche UUID for base placement items only. Never pass outlet_niche_id on add-on line items (is_add_on=true).'
      ),
  })
  .refine(item => !(item.is_add_on && item.outlet_niche_id !== undefined), {
    message: 'outlet_niche_id cannot be set on add-on line items (is_add_on=true).',
    path: ['outlet_niche_id'],
  });

type OrderLineItemInput = z.infer<typeof orderLineItemSchema>;

function normalizeOrderLineItems(items: ReadonlyArray<OrderLineItemInput>) {
  return items.map(item => {
    if (item.is_add_on && item.outlet_niche_id !== undefined) {
      throw new Error('outlet_niche_id cannot be set on add-on line items (is_add_on=true).');
    }
    const normalizedItem: {
      product_id: string;
      quantity: number;
      is_add_on: boolean;
      linked_order_line_item_id?: string;
      outlet_niche_id?: string;
    } = {
      product_id: item.product_id,
      quantity: item.quantity,
      is_add_on: item.is_add_on,
    };
    if (item.linked_order_line_item_id !== undefined) {
      normalizedItem.linked_order_line_item_id = item.linked_order_line_item_id;
    }
    if (item.outlet_niche_id !== undefined) {
      normalizedItem.outlet_niche_id = item.outlet_niche_id;
    }
    return normalizedItem;
  });
}

function buildOrderPayload(input: {
  profile_id: string;
  apply_credits?: boolean;
  line_items: ReadonlyArray<OrderLineItemInput>;
}) {
  const profileId = resolveProfileId(input.profile_id);
  const lineItems = normalizeOrderLineItems(input.line_items);
  const payload: {
    profile_id: string;
    line_items: typeof lineItems;
    apply_credits?: boolean;
  } = {
    profile_id: profileId,
    line_items: lineItems,
  };
  if (input.apply_credits !== undefined) {
    payload.apply_credits = input.apply_credits;
  }
  return payload;
}

export function registerOrderTools(server: McpServer, options: ServerOptions) {
  server.registerTool(
    'quote_order',
    {
      title: 'Quote Order',
      description:
        'Preview an authoritative Presscart order quote without creating an order or charging the team. Returns line_items, subtotal, discount, credits_applied, processing_fee, total, requires_approval, payment_status, quoted_at, and is_estimate. Call this before create_order so you can show the user the expected totals, 3% card processing fee vs. Team Credit coverage, and whether owner approval will be required before asking for confirmation. Uses the same line_items format as create_order: base publication items (is_add_on=false, optional outlet_niche_id) and matching add-on items (is_add_on=true, never with outlet_niche_id). All amounts are in Presscart USD dollars, not Stripe cents. When an MCP session lacks credits.read (and has no spend grant), quote_order returns a card-only estimate (credits_applied: 0). Quotes are point-in-time estimates (is_estimate=true); final totals are locked when create_order runs.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        profile_id: uuidSchema,
        apply_credits: z
          .boolean()
          .optional()
          .describe(
            'Whether to preview applying available Team Credits to this order. Defaults to true when omitted; ignored when a team spend grant forces credit-only payment.'
          ),
        line_items: z.array(orderLineItemSchema).min(1),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.quote_order,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'orders.read');
      const api = createPresscartApiClient(extra, options);
      const payload = buildOrderPayload(input);
      const response = await api.post(teamRoute(input.team_slug, '/orders/quote'), payload);
      return jsonResult(
        sanitizeSensitiveFields(normalizePriceFields(response), {
          stripPaymentUrl: true,
          stripMarketplacePrivateFields: true,
        })
      );
    }
  );

  server.registerTool(
    'create_order',
    {
      title: 'Create Order',
      description:
        'Create a Presscart checkout order for a profile and one or more line items. If profile_id is unknown, call list_teams first, choose the team_id, then call list_profiles with that team_id. Call get_team_credits first if the user wants to check available Team Credits before purchasing, and call quote_order first to preview totals, processing_fee, credits_applied, and approval requirements before creating an order. If the user wants Presscart internal writers to write the article, call list_add_ons first and recommend a writing add-on. If the user does not want internal writers, explain the self-submitted story option: $0 add-on cost, but the user writes the story and must follow Presscart editorial guidelines plus the selected publisher/publication requirements. For a new checkout with an add-on, include the base publication line item and then the add-on line item with is_add_on=true and the same quantity; linked_order_line_item_id is only for attaching add-ons to existing order line items, and outlet_niche_id is only valid on base placement items (never on add-ons). Pass apply_credits to control whether Team Credits apply (defaults to true when omitted; ignored when a spend grant forces credit-only payment) and idempotency_key to safely deduplicate retries. Before checkout is created, refer to any summed item prices only as an estimated item subtotal, not the order total. After checkout is created, use the returned subtotal, discount, processing_fee, credits_applied, and total fields as the authoritative order amounts. A 3% processing fee is added when an order is paid by card (a $100 item returns total 103 and processing_fee 3); an order paid in full from the team credit balance has no fee. Whether team credit is applied depends on the team settings for this API key or MCP connection: an order the balance covers can be paid at creation with no checkout step, so confirm the purchase with the user before calling this tool, and credits_applied: 0 does not mean the team has no credits. If the response has status "pending_approval", the order was held for team owner approval: inform the user that a team owner must approve it in the Presscart web app, and poll get_order_approval with the returned approval_id to check its status and resulting order_reference. Read credits_applied, processing_fee, total and payment_status from the response to tell the user what was paid and what is still due. If payment is still due, give the user the returned checkout_link so they can pay (you can also retrieve it later with get_order while payment is due; list_profile_orders does not return it). If payment_status is PAID, for example when Team Credits paid the order, do not share checkout_link as a way to pay. Never retry the same purchase as a new order without the same idempotency_key. A 409 with code DUPLICATE_CREDIT_ORDER means the order was already placed and paid: use the order_id and reference_number in the error meta and do not order again. If a call times out, check the existing order with get_order or list_profile_orders before trying again.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        profile_id: uuidSchema,
        idempotency_key: z
          .string()
          .regex(
            IDEMPOTENCY_KEY_PATTERN,
            'Idempotency key must be 1 to 255 printable ASCII characters with no spaces.'
          )
          .optional()
          .describe(
            'Optional idempotency key forwarded as the Idempotency-Key header (1-255 printable ASCII characters, no spaces) to safely deduplicate retried checkout requests.'
          ),
        apply_credits: z
          .boolean()
          .optional()
          .describe(
            'Whether to apply available Team Credits to this order. Defaults to true when omitted; ignored when a team spend grant forces credit-only payment.'
          ),
        line_items: z.array(orderLineItemSchema).min(1),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.create_order,
      annotations: additiveWriteTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'orders.create');
      const api = createPresscartApiClient(extra, options);
      const payload = buildOrderPayload(input);

      const response = await api.post(
        teamRoute(input.team_slug, '/orders/checkout'),
        payload,
        undefined,
        input.idempotency_key !== undefined
          ? { headers: { 'Idempotency-Key': input.idempotency_key } }
          : undefined
      );

      if (
        isRecord(response) &&
        typeof response.status === 'string' &&
        response.status.trim().toUpperCase() === 'PENDING_APPROVAL'
      ) {
        return jsonResult(sanitizeSensitiveFields(normalizePriceFields(response)));
      }

      return jsonResult(
        sanitizeSensitiveFields(response, { keepCheckoutLink: isCheckoutPaymentDue(response) })
      );
    }
  );

  server.registerTool(
    'get_order',
    {
      title: 'Get Order',
      description:
        'Fetch one Presscart order by UUID. Use only when the user asks about a specific order, checkout/payment state, purchased line items, or when preparing to add that order to a campaign. When payment is still due, checkout_link is included so the user can complete checkout; swaps[] preserves any swap payment_url. Do not call this for marketplace publication recommendations.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        order_id: uuidSchema,
        include_outlets_data: z.boolean().optional(),
        include_order_items_data: z.boolean().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_order,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'orders.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(teamRoute(input.team_slug, `/orders/${input.order_id}`), {
        include_outlets_data: input.include_outlets_data,
        include_order_items_data: input.include_order_items_data,
      });
      const normalized = normalizePriceFields(response);
      const paymentDue = isCheckoutPaymentDue(normalized);
      const sanitized = sanitizeSensitiveFields(normalized);
      return jsonResult(
        paymentDue ? attachOrderCheckoutLink(sanitized, options.runtimeEnv) : sanitized
      );
    }
  );

  server.registerTool(
    'list_order_items',
    {
      title: 'List Order Items',
      description:
        'List publisher team order items/status rows for fulfillment review. This is for publisher operations, not buyer order history and not marketplace recommendation. Use list_profile_orders when the user asks about their own purchased orders.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        ...paginationSchema,
        ...sortSchema,
        search: z.string().trim().min(1).optional(),
        order_line_item_id: uuidSchema.optional(),
        include_article: z.boolean().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_order_items,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'orders.lists');
      const api = createPresscartApiClient(extra, options);
      const { team_slug, ...query } = input;
      const response = await api.get(teamRoute(team_slug, '/order-items'), query);
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'list_profile_orders',
    {
      title: 'List Profile Orders',
      description:
        'List existing orders and line items for a profile in a team workspace. Use this only when the user asks about order history, existing purchases, checkout/payment status, or adding purchased order items to campaigns. Do not call this just to choose a profile or recommend marketplace publications.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        profile_id: uuidSchema,
        ...paginationSchema,
        ...sortSchema,
        include_archived: z.boolean().optional(),
        start_date: z.string().trim().optional(),
        end_date: z.string().trim().optional(),
        paid_orders_only: z.boolean().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_profile_orders,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'orders.lists');
      const api = createPresscartApiClient(extra, options);
      const profileId = resolveProfileId(input.profile_id);
      const response = await api.get(teamRoute(input.team_slug, `/profiles/${profileId}/orders`), {
        limit: input.limit,
        page: input.page,
        sort_by: input.sort_by,
        order_by: input.order_by,
        include_archived: input.include_archived,
        start_date: input.start_date,
        end_date: input.end_date,
        paid_orders_only: input.paid_orders_only,
      });
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'get_team_credits',
    {
      title: 'Get Team Credits',
      description:
        "Check a team's available Presscart credit balance, held credits, promotional credits and expiration, and net balance before placing orders with create_order or checking whether Team Credits will auto-apply. Use list_credit_transactions to inspect credit ledger history and get_team_funding to inspect credit funding options and packs. team_slug is optional when the authenticated account has a single team (auto-resolved); call list_teams first if multiple teams exist.",
      inputSchema: z.object({
        team_slug: teamSlugSchema.optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_team_credits,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'credits.read');
      const api = createPresscartApiClient(extra, options);
      const teamSlug = await resolveTeamSlug(api, input.team_slug, extra, options);
      const response = await api.get(teamRoute(teamSlug, '/credits/total'));
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'get_order_approval',
    {
      title: 'Get Order Approval',
      description:
        'Check the status (PENDING, APPROVED, DECLINED, EXPIRED) and resulting order_reference of an agent order held for owner approval after create_order returned 202 pending_approval. Requires approval_id returned by create_order.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        approval_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_order_approval,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'orders.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(
        teamRoute(input.team_slug, `/orders/approvals/${input.approval_id}`)
      );
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'list_profile_order_items',
    {
      title: 'List Profile Order Items',
      description:
        'List unassigned paid order items for a profile (campaign_id is null) so you can inspect available placements and add-ons before assigning them to campaigns with add_order_items_to_campaign or assign_order_items_to_campaign. Call list_teams and list_profiles first if team_slug or profile_id is unknown.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        profile_id: uuidSchema,
        type: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Optional product type filter.'),
        is_add_on: z
          .boolean()
          .optional()
          .describe('Filter to add-on items (true) or base placement items (false).'),
        search: z.string().trim().min(1).optional().describe('Search order items by keyword.'),
        aggregate_add_ons: z
          .boolean()
          .optional()
          .describe('When true, aggregate add-on items with their parent placements.'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_profile_order_items,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'orders.lists');
      const api = createPresscartApiClient(extra, options);
      const profileId = resolveProfileId(input.profile_id);
      const response = await api.get(
        teamRoute(input.team_slug, `/profiles/${profileId}/order-items`),
        {
          type: input.type,
          is_add_on: input.is_add_on,
          search: input.search,
          aggregate_add_ons: input.aggregate_add_ons,
        }
      );
      return jsonResult(sanitizeSensitiveFields(normalizePriceFields(response)));
    }
  );

  server.registerTool(
    'list_credit_transactions',
    {
      title: 'List Credit Transactions',
      description:
        'List credit ledger transactions (credits, debits, refunds, promotional grants, and order spends with order_reference_number) for a Presscart team. team_id is optional when the authenticated account has a single team (auto-resolved); if multiple teams exist, call list_teams first to get the team UUID. Supported sort_by values: created_at, amount, type. Use get_team_credits for the current available balance summary.',
      inputSchema: z.object({
        team_id: uuidSchema
          .optional()
          .describe('Optional team UUID from list_teams (auto-resolved for single-team accounts).'),
        ...paginationSchema,
        ...sortSchema,
        type: z
          .enum(['CREDIT', 'DEBIT'])
          .optional()
          .describe('Filter by transaction direction: CREDIT or DEBIT.'),
        reason: z.string().trim().min(1).optional().describe('Filter by transaction reason.'),
        entity_type: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Filter by linked entity type, such as order or credits.'),
        entity_id: uuidSchema.optional().describe('Filter by linked entity UUID.'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_credit_transactions,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'credits.read');
      const api = createPresscartApiClient(extra, options);
      const teamId = await resolveTeamId(api, input.team_id, extra, options);
      const query = appendQueryFilters(
        {
          limit: input.limit,
          page: input.page,
          sort_by: input.sort_by,
          order_by: input.order_by,
        },
        {
          type: input.type,
          reason: input.reason,
          entity_type: input.entity_type,
          entity_id: input.entity_id,
        }
      );
      const response = await api.get(teamIdRoute(teamId, '/credits'), query);
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'get_team_funding',
    {
      title: 'Get Team Funding',
      description:
        "Inspect a team's credit funding options: whether funding is enabled, min/max amounts, preset amounts, available credit packs with bonus/processing fee/total, first-funding match offer eligibility, processing purchases, and processing order holds. Read-only; funding purchases are completed in the Presscart web app. team_slug is optional when the authenticated account has a single team (auto-resolved); call list_teams first if multiple teams exist.",
      inputSchema: z.object({
        team_slug: teamSlugSchema.optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_team_funding,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'credits.read');
      const api = createPresscartApiClient(extra, options);
      const teamSlug = await resolveTeamSlug(api, input.team_slug, extra, options);
      const response = await api.get(teamRoute(teamSlug, '/funding'));
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'list_pending_swaps',
    {
      title: 'List Pending Swaps',
      description:
        "List publication swaps on a profile's orders that are awaiting client payment, newest first. Payment links are intentionally omitted; direct the user to pay from the order page in the Presscart web app (or inspect the order with get_order). Call list_teams and list_profiles first if team_slug or profile_id is unknown.",
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        profile_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_pending_swaps,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'orders.lists');
      const api = createPresscartApiClient(extra, options);
      const profileId = encodePathSegment(resolveProfileId(input.profile_id), 'profile_id');
      const response = await api.get(
        teamRoute(input.team_slug, `/profiles/${profileId}/pending-swaps`)
      );
      return jsonResult(projectPendingSwapRecords(response));
    }
  );
}

const PENDING_SWAP_ALLOWED_FIELDS = new Set([
  'id',
  'order_id',
  'order_item_id',
  'from_name',
  'to_name',
  'from_logo',
  'to_logo',
  'total',
  'created_at',
]);

function projectSinglePendingSwap(record: unknown): unknown {
  if (!isRecord(record)) {
    return sanitizeSensitiveFields(record, { stripPaymentUrl: true });
  }
  const projected: Record<string, unknown> = {};
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (key === '__proto__' || !PENDING_SWAP_ALLOWED_FIELDS.has(key)) continue;
    projected[key] = record[key];
  }
  return projected;
}

function projectPendingSwapRecords(value: unknown): unknown {
  if (!isRecord(value) || !Array.isArray(value.records)) {
    return sanitizeSensitiveFields(value, { stripPaymentUrl: true });
  }
  return sanitizeSensitiveFields(
    { records: value.records.map(projectSinglePendingSwap) },
    { stripPaymentUrl: true }
  );
}

const SETTLED_PAYMENT_STATUSES = new Set([
  'PAID',
  'SUCCEEDED',
  'PROCESSING',
  'REFUNDED',
  'CANCELLED',
  'CANCELED',
  'VOID',
]);

const SETTLED_ORDER_STATUSES = new Set([
  'PAID',
  'COMPLETED',
  'CANCELLED',
  'CANCELED',
  'REFUNDED',
  'VOID',
  'EXPIRED',
  'FAILED',
  'PENDING_APPROVAL',
  'DECLINED',
]);

const ORDER_TOTAL_PATTERN = /^(?:\$\s*-?|-?\$\s*|-?)\d+(?:\.\d+)?$/;
const UNSAFE_REFERENCE_CHARS_PATTERN = /[/\\]/;

export function isCheckoutPaymentDue(order: unknown): boolean {
  if (!isRecord(order)) return false;
  if (
    typeof order.status === 'string' &&
    SETTLED_ORDER_STATUSES.has(order.status.trim().toUpperCase())
  ) {
    return false;
  }
  if (
    typeof order.payment_status === 'string' &&
    SETTLED_PAYMENT_STATUSES.has(order.payment_status.trim().toUpperCase())
  ) {
    return false;
  }
  const total = parseOrderTotal(order.total);
  if (total !== null && total <= 0) {
    return false;
  }
  return true;
}

function attachOrderCheckoutLink(order: unknown, runtimeEnv?: AppUrlConfig): unknown {
  if (!isRecord(order)) return order;
  const baseOrder: Record<string, unknown> = {};
  for (const key in order) {
    if (!Object.hasOwn(order, key)) continue;
    if (key === '__proto__' || key === 'checkout_link') continue;
    baseOrder[key] = order[key];
  }
  if (typeof baseOrder.reference_number !== 'string') {
    return baseOrder;
  }
  const trimmedRef = baseOrder.reference_number.trim();
  if (
    !trimmedRef ||
    CONTROL_CHAR_PATTERN.test(trimmedRef) ||
    UNSAFE_REFERENCE_CHARS_PATTERN.test(trimmedRef)
  ) {
    return baseOrder;
  }

  let encodedRef: string;
  try {
    encodedRef = encodePathSegment(trimmedRef, 'reference_number');
  } catch {
    return baseOrder;
  }

  const appUrl = getPresscartAppUrl(runtimeEnv).replace(/\/+$/, '');
  return {
    ...baseOrder,
    checkout_link: `${appUrl}/orders/checkout/${encodedRef}`,
  };
}

function parseOrderTotal(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (ORDER_TOTAL_PATTERN.test(trimmed)) {
      const normalized = trimmed.replace(/\$\s*/, '');
      const total = Number(normalized);
      return Number.isFinite(total) ? total : null;
    }
  }
  return null;
}
