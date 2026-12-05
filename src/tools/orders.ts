import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  createPresscartApiClient,
  requirePermission,
  resolveProfileId,
  type ServerOptions,
} from '../utils/tool-context.js';
import { isRecord } from '../utils/is-record.js';
import { sanitizeSensitiveFields } from '../utils/sensitive-fields.js';
import { jsonResult } from '../utils/tool-result.js';
import { teamRoute } from '../utils/team-routes.js';
import { additiveWriteTool, readOnlyTool } from './metadata.js';
import { paginationSchema, sortSchema, teamSlugSchema } from './schemas.js';

export function registerOrderTools(server: McpServer, options: ServerOptions) {
  server.registerTool(
    'create_order',
    {
      title: 'Create Order',
      description:
        'Create a Presscart checkout order for a profile and one or more line items. If profile_id is unknown, call list_teams first, choose the team_id, then call list_profiles with that team_id. If the user wants Presscart internal writers to write the article, call list_add_ons first and recommend a writing add-on. If the user does not want internal writers, explain the self-submitted story option: $0 add-on cost, but the user writes the story and must follow Presscart editorial guidelines plus the selected publisher/publication requirements. For a new checkout with an add-on, include the base publication line item and then the add-on line item with is_add_on=true and the same quantity; linked_order_line_item_id is only for attaching add-ons to existing order line items. Before checkout is created, refer to any summed item prices only as an estimated item subtotal, not the order total. After checkout is created, use the returned subtotal, discount, processing_fee, credits_applied, and total fields as the authoritative order amounts. A 3% processing fee is added when an order is paid by card (a $100 item returns total 103 and processing_fee 3); an order paid in full from the team credit balance has no fee. Whether team credit is applied depends on the team settings for this API key or MCP connection: an order the balance covers can be paid at creation with no checkout step, so confirm the purchase with the user before calling this tool, and credits_applied: 0 does not mean the team has no credits. Read credits_applied, processing_fee, total and payment_status from the response to tell the user what was paid and what is still due. If payment is still due, give the user the returned checkout_link so they can pay, because get_order and list_profile_orders do not return it. If payment_status is PAID, for example when Team Credits paid the order, do not share checkout_link as a way to pay. Never retry the same purchase as a new order. A 409 with code DUPLICATE_CREDIT_ORDER means the order was already placed and paid: use the order_id and reference_number in the error meta and do not order again. If a call times out, check the existing order with get_order or list_profile_orders before trying again.',
      inputSchema: {
        team_slug: teamSlugSchema,
        profile_id: z.string().uuid(),
        line_items: z
          .array(
            z.object({
              product_id: z.string().uuid(),
              quantity: z.number().int().positive(),
              is_add_on: z.boolean(),
              linked_order_line_item_id: z.string().uuid().optional(),
            })
          )
          .min(1),
      },
      annotations: additiveWriteTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'orders.create');
      const api = createPresscartApiClient(extra, options);
      const profileId = resolveProfileId(input.profile_id);
      const response = await api.post(teamRoute(input.team_slug, '/orders/checkout'), {
        profile_id: profileId,
        line_items: input.line_items,
      });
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
        'Fetch one Presscart order by UUID. Use only when the user asks about a specific order, checkout/payment state, purchased line items, or when preparing to add that order to a campaign. Do not call this for marketplace publication recommendations.',
      inputSchema: {
        team_slug: teamSlugSchema,
        order_id: z.string().uuid(),
        include_outlets_data: z.boolean().optional(),
        include_order_items_data: z.boolean().optional(),
      },
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'orders.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(teamRoute(input.team_slug, `/orders/${input.order_id}`), {
        include_outlets_data: input.include_outlets_data,
        include_order_items_data: input.include_order_items_data,
      });
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'list_order_items',
    {
      title: 'List Order Items',
      description:
        'List publisher team order items/status rows for fulfillment review. This is for publisher operations, not buyer order history and not marketplace recommendation. Use list_profile_orders when the user asks about their own purchased orders.',
      inputSchema: {
        team_slug: teamSlugSchema,
        ...paginationSchema,
        ...sortSchema,
        search: z.string().trim().min(1).optional(),
        order_line_item_id: z.string().uuid().optional(),
        include_article: z.boolean().optional(),
      },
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
      inputSchema: {
        team_slug: teamSlugSchema,
        profile_id: z.string().uuid(),
        ...paginationSchema,
        ...sortSchema,
        include_archived: z.boolean().optional(),
        start_date: z.string().trim().optional(),
        end_date: z.string().trim().optional(),
        paid_orders_only: z.boolean().optional(),
      },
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
}

const SETTLED_PAYMENT_STATUSES = new Set([
  'PAID',
  'SUCCEEDED',
  'REFUNDED',
  'CANCELLED',
  'CANCELED',
  'VOID',
]);

const ORDER_TOTAL_PATTERN = /^(?:\$\s*-?|-?\$\s*|-?)\d+(?:\.\d+)?$/;

export function isCheckoutPaymentDue(order: unknown): boolean {
  if (!isRecord(order)) return false;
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
