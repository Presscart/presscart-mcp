import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

import {
  apiTokenExtra,
  collectKeys,
  createToolHarness,
  getRegisteredTool,
  isRecord,
  jsonResponse,
  oauthExtra,
  toolArrayOutput,
  toolOutput,
  withStubbedFetch,
} from './tool-test.fixtures.js';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';
delete process.env.PRESSCART_APP_URL;

const { isCheckoutPaymentDue, registerOrderTools } = await import('./orders.js');

const registerTools = () => createToolHarness(registerOrderTools);
const getTool = (name: string) => getRegisteredTool(registerOrderTools, name);

const ids = {
  orderId: '0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f',
  profileId: '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7',
  productId: '9d1e2f3a-4b5c-4d6e-8f70-819203a4b5c6',
  addOnProductId: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
  nicheId: '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d',
  approvalId: '3b4c5d6e-7f8a-4b9c-8d0e-2f3a4b5c6d7e',
  teamId: '4c5d6e7f-8a9b-4c0d-9e1f-3a4b5c6d7e8f',
  entityId: '5d6e7f8a-9b0c-4d1e-8f2a-4b5c6d7e8f9a',
};

const checkoutLink = 'https://app.presscart.com/orders/checkout/ABC123';

function apiOrder() {
  return {
    id: ids.orderId,
    profile_id: ids.profileId,
    client_id: 'user-1',
    team_id: 'team-1',
    total: 3965.5,
    subtotal: 3800,
    processing_fee: 165.5,
    discount: 0,
    credits_applied: 0,
    status: 'pending',
    reference_number: 'ABC123',
    payment_status: 'requires_payment_method',
    client_secret: 'pi_placeholder_secret_placeholder',
    payment_intent_id: 'pi_placeholder',
    checkout_session_id: 'cs_placeholder',
    guest_stripe_customer_id: 'cus_placeholder',
    guest_email: 'guest@example.com',
    customer_invoice_url: 'https://invoice.example.com/placeholder',
    email: 'billing@example.com',
    checkout_link: checkoutLink,
    line_items: [
      {
        id: 'line-item-1',
        product_id: ids.productId,
        quantity: 1,
        price: 3800,
        stripe_product_id: 'prod_placeholder',
        stripe_price_id: 'price_placeholder',
      },
    ],
  };
}

test('get_order strips checkout_link and sensitive payment fields when payment is settled', async () => {
  await withStubbedFetch(
    () => jsonResponse({ ...apiOrder(), payment_status: 'PAID' }),
    async calls => {
      const result = await getTool('get_order').handler(
        { team_slug: 'raintech', order_id: ids.orderId },
        apiTokenExtra()
      );

      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, `/teams/raintech/orders/${ids.orderId}`);

      const order = toolOutput(result);
      for (const key of [
        'checkout_link',
        'payment_intent_id',
        'stripe_price_id',
        'guest_email',
        'customer_invoice_url',
      ]) {
        assert.equal(collectKeys(order).has(key), false, `${key} should not reach the AI client`);
      }
      assert.equal(order.total, 3965.5);
      assert.equal(order.reference_number, 'ABC123');
    }
  );
});

test('get_order attaches checkout_link when unpaid and preserves swaps[].payment_url', async () => {
  const { checkout_link: _omitted, ...wireOrder } = apiOrder();
  void _omitted;

  await withStubbedFetch(
    () =>
      jsonResponse({
        ...wireOrder,
        swaps: [
          {
            id: 'swap-1',
            status: 'pending_payment',
            payment_url: 'https://app.presscart.test/orders/swaps/swap-1',
            payment_intent_id: 'pi_swap_secret',
            stripe_price_id: 'price_swap',
          },
        ],
      }),
    async () => {
      const result = await getTool('get_order').handler(
        { team_slug: 'raintech', order_id: ids.orderId },
        apiTokenExtra()
      );

      const order = toolOutput(result);
      assert.equal(order.checkout_link, 'https://app.presscart.test/orders/checkout/ABC123');
      for (const key of [
        'payment_intent_id',
        'stripe_price_id',
        'guest_email',
        'customer_invoice_url',
        'client_secret',
      ]) {
        assert.equal(collectKeys(order).has(key), false, `${key} should not reach the AI client`);
      }
      assert.deepEqual(order.swaps, [
        {
          id: 'swap-1',
          status: 'pending_payment',
          payment_url: 'https://app.presscart.test/orders/swaps/swap-1',
        },
      ]);
    }
  );
});

test('get_order attaches checkout_link for open orders whose latest payment attempt failed or expired', async () => {
  const { checkout_link: _omitted, ...wireOrder } = apiOrder();
  void _omitted;

  const retryableCases = [
    { ...wireOrder, status: 'PENDING', payment_status: 'FAILED' },
    { ...wireOrder, status: 'PENDING', payment_status: 'EXPIRED' },
    { ...wireOrder, status: 'UNPAID', payment_status: 'FAILED' },
    { ...wireOrder, status: 'UNPAID', payment_status: 'EXPIRED' },
    { ...wireOrder, status: undefined, payment_status: 'FAILED' },
    { ...wireOrder, status: undefined, payment_status: 'EXPIRED' },
  ];

  for (const payload of retryableCases) {
    await withStubbedFetch(
      () => jsonResponse(payload),
      async () => {
        const result = await getTool('get_order').handler(
          { team_slug: 'raintech', order_id: ids.orderId },
          apiTokenExtra()
        );
        const order = toolOutput(result);
        assert.equal(
          order.checkout_link,
          'https://app.presscart.test/orders/checkout/ABC123',
          `status=${String(payload.status)} payment_status=${payload.payment_status}`
        );
      }
    );
  }
});

test('get_order does not attach checkout_link for processing, refunded, cancelled, pending_approval, declined, terminal order statuses, zero-total, or unsafe reference numbers', async () => {
  const { checkout_link: _omitted, ...wireOrder } = apiOrder();
  void _omitted;

  const cases = [
    { ...wireOrder, payment_status: 'PROCESSING', status: 'PENDING' },
    { ...wireOrder, payment_status: 'REFUNDED' },
    { ...wireOrder, payment_status: 'CANCELLED' },
    { ...wireOrder, status: 'CANCELLED', payment_status: 'NOT_STARTED' },
    { ...wireOrder, status: 'CANCELED', payment_status: 'NOT_STARTED' },
    { ...wireOrder, status: 'CANCELLED', payment_status: 'EXPIRED' },
    { ...wireOrder, status: 'CANCELLED', payment_status: 'FAILED' },
    { ...wireOrder, status: 'CANCELED', payment_status: 'EXPIRED' },
    { ...wireOrder, status: 'CANCELED', payment_status: 'FAILED' },
    { ...wireOrder, status: 'COMPLETED', payment_status: 'NOT_STARTED' },
    { ...wireOrder, status: 'EXPIRED', payment_status: 'PENDING' },
    { ...wireOrder, status: 'FAILED', payment_status: 'UNPAID' },
    { ...wireOrder, status: 'PENDING_APPROVAL', payment_status: 'NOT_STARTED' },
    { ...wireOrder, status: 'pending_approval', payment_status: 'UNPAID' },
    { ...wireOrder, status: 'DECLINED', payment_status: 'NOT_STARTED' },
    { ...wireOrder, total: 0 },
    { ...wireOrder, total: '0.00' },
    { ...wireOrder, reference_number: '' },
    { ...wireOrder, reference_number: '..' },
    { ...wireOrder, reference_number: '../admin' },
  ];

  for (const payload of cases) {
    await withStubbedFetch(
      () => jsonResponse(payload),
      async () => {
        const result = await getTool('get_order').handler(
          { team_slug: 'raintech', order_id: ids.orderId },
          apiTokenExtra()
        );
        const order = toolOutput(result);
        assert.equal(
          collectKeys(order).has('checkout_link'),
          false,
          `status=${String(payload.status)} payment_status=${String(payload.payment_status)}`
        );
      }
    );
  }
});

test('get_order replaces hostile upstream checkout_link with validated Presscart URL or strips it when reference_number is unsafe', async () => {
  const hostileLink = 'https://evil.example/phish';

  await withStubbedFetch(
    () =>
      jsonResponse({
        ...apiOrder(),
        status: 'PENDING',
        payment_status: 'NOT_STARTED',
        reference_number: 'ABC123',
        checkout_link: hostileLink,
        checkoutLink: hostileLink,
      }),
    async () => {
      const validRefResult = await getTool('get_order').handler(
        { team_slug: 'raintech', order_id: ids.orderId },
        apiTokenExtra()
      );
      const validRefOrder = toolOutput(validRefResult);
      assert.equal(validRefOrder.checkout_link, 'https://app.presscart.test/orders/checkout/ABC123');
      assert.equal('checkoutLink' in validRefOrder, false);
      assert.doesNotMatch(JSON.stringify(validRefOrder), /evil\.example/);
    }
  );

  for (const badRef of ['', '..', '../admin', undefined]) {
    await withStubbedFetch(
      () =>
        jsonResponse({
          ...apiOrder(),
          status: 'PENDING',
          payment_status: 'UNPAID',
          reference_number: badRef,
          checkout_link: hostileLink,
          checkoutLink: hostileLink,
        }),
      async () => {
        const badRefResult = await getTool('get_order').handler(
          { team_slug: 'raintech', order_id: ids.orderId },
          apiTokenExtra()
        );
        const badRefOrder = toolOutput(badRefResult);
        assert.equal(collectKeys(badRefOrder).has('checkout_link'), false, `badRef=${String(badRef)}`);
        assert.equal(collectKeys(badRefOrder).has('checkoutLink'), false, `badRef=${String(badRef)}`);
        assert.doesNotMatch(JSON.stringify(badRefOrder), /evil\.example/);
      }
    );
  }
});

test('create_order keeps the checkout link but removes payment secrets and Stripe ids', async () => {
  await withStubbedFetch(
    () => jsonResponse(apiOrder()),
    async calls => {
      const result = await getTool('create_order').handler(
        {
          team_slug: 'raintech',
          profile_id: ids.profileId,
          line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
        },
        apiTokenExtra()
      );

      assert.equal(calls[0]?.method, 'POST');
      assert.equal(calls[0]?.url.pathname, '/teams/raintech/orders/checkout');
      assert.match(String(calls[0]?.body ?? ''), new RegExp(ids.productId));

      const order = toolOutput(result);
      assert.equal(order.checkout_link, checkoutLink);
      for (const key of ['payment_intent_id', 'client_secret', 'guest_stripe_customer_id']) {
        assert.equal(collectKeys(order).has(key), false, `${key} should not reach the AI client`);
      }
      assert.equal(order.total, 3965.5);
    }
  );
});

test('create_order omits checkout_link when the order is already paid', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        ...apiOrder(),
        payment_status: 'PAID',
        total: 0,
        processing_fee: 0,
        credits_applied: 3800,
      }),
    async () => {
      const result = await getTool('create_order').handler(
        {
          team_slug: 'raintech',
          profile_id: ids.profileId,
          line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
        },
        apiTokenExtra()
      );

      const order = toolOutput(result);
      assert.equal(collectKeys(order).has('checkout_link'), false);
      assert.equal(order.payment_status, 'PAID');
      assert.equal(order.credits_applied, 3800);
    }
  );
});

test('create_order omits checkout_link when total is a zero numeric string', async () => {
  for (const total of ['0', '0.00']) {
    await withStubbedFetch(
      () =>
        jsonResponse({
          ...apiOrder(),
          payment_status: 'requires_payment_method',
          total,
        }),
      async () => {
        const result = await getTool('create_order').handler(
          {
            team_slug: 'raintech',
            profile_id: ids.profileId,
            line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
          },
          apiTokenExtra()
        );

        const order = toolOutput(result);
        assert.equal(
          collectKeys(order).has('checkout_link'),
          false,
          `total ${total} should hide checkout_link`
        );
        assert.equal(order.total, total);
      }
    );
  }
});

test('isCheckoutPaymentDue treats settled/processing payment statuses, terminal/approval order statuses, and currency-prefixed zero totals as not due while allowing retryable failed/expired payments on open orders', () => {
  for (const status of [
    ' paid ',
    'PAID',
    'succeeded',
    'processing',
    'PROCESSING',
    'REFUNDED',
    'cancelled',
    'CANCELED',
    'void',
  ]) {
    assert.equal(
      isCheckoutPaymentDue({ payment_status: status, status: 'PENDING', total: 100 }),
      false,
      `payment_status ${status} should not be due`
    );
  }

  for (const orderStatus of [
    'PAID',
    'completed',
    'CANCELLED',
    ' CANCELED ',
    'refunded',
    'VOID',
    'EXPIRED',
    'FAILED',
    'PENDING_APPROVAL',
    'pending_approval',
    ' pending_approval ',
    'DECLINED',
    'declined',
  ]) {
    for (const paymentStatus of ['NOT_STARTED', 'EXPIRED', 'FAILED']) {
      assert.equal(
        isCheckoutPaymentDue({ status: orderStatus, payment_status: paymentStatus, total: 100 }),
        false,
        `order.status ${orderStatus} with payment_status ${paymentStatus} should not be due`
      );
    }
  }

  for (const total of [0, -5, '0', '0.00', '$0', '$0.00', '$ 0.00', '-$0.00', '$-5.00']) {
    assert.equal(
      isCheckoutPaymentDue({ payment_status: 'requires_payment_method', total }),
      false,
      `total ${String(total)} should not be due`
    );
  }

  for (const paymentStatus of [
    'NOT_STARTED',
    'PENDING',
    'UNPAID',
    'requires_payment_method',
    'FAILED',
    'failed',
    'EXPIRED',
    'expired',
  ]) {
    assert.equal(
      isCheckoutPaymentDue({ status: 'PENDING', payment_status: paymentStatus, total: 250 }),
      true,
      `open payment_status ${paymentStatus} should be due`
    );
  }

  assert.equal(
    isCheckoutPaymentDue({ payment_status: 'requires_payment_method', total: '$100.00' }),
    true
  );
  assert.equal(isCheckoutPaymentDue({ payment_status: 'requires_payment_method', total: 250 }), true);
  assert.equal(isCheckoutPaymentDue(null), false);
});

test('create_order keeps top-level checkout_link but strips nested checkout_link when payment is due', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        ...apiOrder(),
        line_items: [
          {
            id: 'line-item-1',
            product_id: ids.productId,
            quantity: 1,
            price: 3800,
            checkout_link: 'https://app.presscart.com/orders/checkout/NESTED',
          },
        ],
      }),
    async () => {
      const result = await getTool('create_order').handler(
        {
          team_slug: 'raintech',
          profile_id: ids.profileId,
          line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
        },
        apiTokenExtra()
      );

      const order = toolOutput(result);
      assert.equal(order.checkout_link, checkoutLink);
      const [lineItem] = order.line_items as Array<Record<string, unknown>>;
      assert.equal('checkout_link' in lineItem, false);
    }
  );
});

test('create_order surfaces a 409 DUPLICATE_CREDIT_ORDER with the existing order ids', async () => {
  await withStubbedFetch(
    () =>
      new Response(
        JSON.stringify({
          name: 'ConflictError',
          message:
            'This cart was already ordered and paid with Team Credits in the last 10 minutes (order NXT0D6VV). Nothing was charged again. Check that order instead of retrying.',
          code: 'DUPLICATE_CREDIT_ORDER',
          meta: { order_id: ids.orderId, reference_number: 'NXT0D6VV' },
        }),
        { status: 409, statusText: 'Conflict', headers: { 'content-type': 'application/json' } }
      ),
    async () => {
      const tool = getTool('create_order');
      await assert.rejects(
        () =>
          tool.handler(
            {
              team_slug: 'raintech',
              profile_id: ids.profileId,
              line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
            },
            apiTokenExtra()
          ),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /409/);
          assert.match(error.message, /code DUPLICATE_CREDIT_ORDER/);
          assert.match(error.message, new RegExp(`order_id ${ids.orderId}`));
          assert.match(error.message, /reference_number NXT0D6VV/);
          assert.doesNotMatch(error.message, /already ordered and paid with Team Credits/);
          return true;
        }
      );
    }
  );
});

const pagination = { total_records: 1, total_pages: 1, current_page: 1, next_page: null };

test('list_profile_orders returns orders and pagination without payment, Stripe, invoice or email fields', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        records: [
          {
            ...apiOrder(),
            customer_invoice_id: 'in_placeholder',
            posthog_distinct_id: 'posthog_placeholder',
            metadata: { source: 'placeholder' },
            team: {
              id: 'team-1',
              name: 'Raintech',
              contact_email: 'team@example.com',
              account_owner_email: 'owner@example.com',
            },
          },
        ],
        ...pagination,
      }),
    async calls => {
      const result = await getTool('list_profile_orders').handler(
        {
          team_slug: 'raintech',
          profile_id: ids.profileId,
          limit: 10,
          page: 1,
          paid_orders_only: true,
        },
        apiTokenExtra()
      );

      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, `/teams/raintech/profiles/${ids.profileId}/orders`);
      assert.equal(calls[0]?.url.searchParams.get('limit'), '10');
      assert.equal(calls[0]?.url.searchParams.get('page'), '1');
      assert.equal(calls[0]?.url.searchParams.get('paid_orders_only'), 'true');

      const output = toolOutput(result);
      const keys = collectKeys(output);
      for (const key of [
        'checkout_link',
        'client_secret',
        'payment_intent_id',
        'checkout_session_id',
        'guest_stripe_customer_id',
        'guest_email',
        'email',
        'customer_invoice_id',
        'customer_invoice_url',
        'posthog_distinct_id',
        'metadata',
        'stripe_product_id',
        'stripe_price_id',
        'contact_email',
        'account_owner_email',
      ]) {
        assert.equal(keys.has(key), false, `${key} should not reach the AI client`);
      }

      assert.deepEqual(
        {
          total_records: output.total_records,
          total_pages: output.total_pages,
          current_page: output.current_page,
          next_page: output.next_page,
        },
        pagination
      );
      assert.ok(Array.isArray(output.records));
      const [order] = output.records;
      assert.ok(isRecord(order));
      assert.equal(order.total, 3965.5);
      assert.equal(order.subtotal, 3800);
      assert.equal(order.reference_number, 'ABC123');
      assert.equal(order.payment_status, 'requires_payment_method');
      assert.deepEqual(order.team, { id: 'team-1', name: 'Raintech' });
      assert.deepEqual(order.line_items, [
        { id: 'line-item-1', product_id: ids.productId, quantity: 1, price: 3800 },
      ]);
    }
  );
});

test('list_order_items keeps publisher cost fields but drops guest emails, vendor invoices and Stripe ids', async () => {
  const publisherFields = {
    id: 'order-item-1',
    order_line_item_id: 'line-item-1',
    status: 'pending',
    price: 2400,
    quantity: 1,
    internal_cost: 1200,
    vendor_cost: 1000,
    commission_amount: 240,
    reseller_price: 2000,
  };

  await withStubbedFetch(
    () =>
      jsonResponse({
        records: [
          {
            ...publisherFields,
            guest_email: 'guest@example.com',
            vendor_invoice_id: 'vendor-invoice-1',
            vendor_invoice_url: 'https://invoice.example.com/vendor',
            vendor_invoice_date: '2026-01-01T00:00:00.000Z',
            line_item: {
              id: 'line-item-1',
              product_id: ids.productId,
              price: 2400,
              stripe_product_id: 'prod_placeholder',
              stripe_price_id: 'price_placeholder',
            },
            team: { id: 'team-1', name: 'Raintech', contact_email: 'team@example.com' },
          },
        ],
        ...pagination,
      }),
    async calls => {
      const result = await getTool('list_order_items').handler(
        { team_slug: 'raintech', limit: 25, page: 2, search: 'music' },
        apiTokenExtra()
      );

      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, '/teams/raintech/order-items');
      assert.equal(calls[0]?.url.searchParams.get('limit'), '25');
      assert.equal(calls[0]?.url.searchParams.get('page'), '2');
      assert.equal(calls[0]?.url.searchParams.get('search'), 'music');
      assert.equal(calls[0]?.url.searchParams.has('team_slug'), false);

      const output = toolOutput(result);
      const keys = collectKeys(output);
      for (const key of [
        'guest_email',
        'vendor_invoice_id',
        'vendor_invoice_url',
        'vendor_invoice_date',
        'stripe_product_id',
        'stripe_price_id',
        'contact_email',
      ]) {
        assert.equal(keys.has(key), false, `${key} should not reach the AI client`);
      }

      assert.deepEqual(output, {
        records: [
          {
            ...publisherFields,
            line_item: { id: 'line-item-1', product_id: ids.productId, price: 2400 },
            team: { id: 'team-1', name: 'Raintech' },
          },
        ],
        ...pagination,
      });
    }
  );
});

test('create_order forwards Idempotency-Key header, apply_credits, and base outlet_niche_id', async () => {
  await withStubbedFetch(
    () => jsonResponse(apiOrder()),
    async calls => {
      const tool = getTool('create_order');
      const parsedInput = tool.config.inputSchema.parse({
        team_slug: 'raintech',
        profile_id: ids.profileId,
        idempotency_key: 'checkout-retry-001',
        apply_credits: false,
        line_items: [
          {
            product_id: ids.productId,
            quantity: 1,
            is_add_on: false,
            outlet_niche_id: ids.nicheId,
          },
          {
            product_id: ids.addOnProductId,
            quantity: 1,
            is_add_on: true,
          },
        ],
      });

      await tool.handler(parsedInput, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'POST');
      assert.equal(calls[0]?.headers.get('Idempotency-Key'), 'checkout-retry-001');
      const sentBody = JSON.parse(String(calls[0]?.body ?? '{}')) as Record<string, unknown>;
      assert.equal('idempotency_key' in sentBody, false);
      assert.equal(sentBody.apply_credits, false);
      assert.deepEqual(sentBody.line_items, [
        {
          product_id: ids.productId,
          quantity: 1,
          is_add_on: false,
          outlet_niche_id: ids.nicheId,
        },
        {
          product_id: ids.addOnProductId,
          quantity: 1,
          is_add_on: true,
        },
      ]);
      assert.equal(
        'outlet_niche_id' in (sentBody.line_items as Array<Record<string, unknown>>)[1],
        false
      );
    }
  );
});

test('create_order omits apply_credits and Idempotency-Key header when not provided', async () => {
  await withStubbedFetch(
    () => jsonResponse(apiOrder()),
    async calls => {
      await getTool('create_order').handler(
        {
          team_slug: 'raintech',
          profile_id: ids.profileId,
          line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
        },
        apiTokenExtra()
      );

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.headers.has('Idempotency-Key'), false);
      const sentBody = JSON.parse(String(calls[0]?.body ?? '{}')) as Record<string, unknown>;
      assert.equal('apply_credits' in sentBody, false);
      assert.equal(
        'outlet_niche_id' in (sentBody.line_items as Array<Record<string, unknown>>)[0],
        false
      );
    }
  );
});

test('create_order rejects outlet_niche_id on add-on line items before calling fetch', async () => {
  await withStubbedFetch(
    () => jsonResponse(apiOrder()),
    async calls => {
      const tool = getTool('create_order');
      const invalidPayload = {
        team_slug: 'raintech',
        profile_id: ids.profileId,
        line_items: [
          {
            product_id: ids.addOnProductId,
            quantity: 1,
            is_add_on: true,
            outlet_niche_id: ids.nicheId,
          },
        ],
      };

      const schemaResult = tool.config.inputSchema.safeParse(invalidPayload);
      assert.equal(schemaResult.success, false);

      await assert.rejects(
        () => tool.handler(invalidPayload, apiTokenExtra()),
        /outlet_niche_id cannot be set on add-on/
      );

      const invalidKeyResult = tool.config.inputSchema.safeParse({
        team_slug: 'raintech',
        profile_id: ids.profileId,
        idempotency_key: 'bad key with space',
        line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
      });
      assert.equal(invalidKeyResult.success, false);

      assert.equal(calls.length, 0);
    }
  );
});

test('create_order handles 202 pending_approval case-insensitively, normalizes prices, and strips sensitive fields', async () => {
  const tool = registerTools().get('create_order');
  assert.ok(tool);
  assert.match(tool.config.description, /get_order_approval/);
  assert.match(tool.config.description, /pending_approval/);

  for (const status of ['pending_approval', 'PENDING_APPROVAL', ' pending_approval ']) {
    await withStubbedFetch(
      () =>
        new Response(
          JSON.stringify({
            status,
            approval_id: ids.approvalId,
            amount: 1500,
            monthly_cap: 1000,
            spent_this_month: 200,
            expires_at: '2026-12-06T00:00:00.000Z',
            message: 'Order exceeds monthly cap and requires owner approval.',
            prices: [{ pricing_tier: 'basic', unit_amount: 1500, currency: 'usd' }],
            approver_email: 'owner@example.com',
            checkout_link: checkoutLink,
            client_secret: 'pi_secret_should_strip',
          }),
          { status: 202, statusText: 'Accepted', headers: { 'content-type': 'application/json' } }
        ),
      async () => {
        const result = await tool.handler(
          {
            team_slug: 'raintech',
            profile_id: ids.profileId,
            line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
          },
          apiTokenExtra()
        );

        const output = toolOutput(result);
        assert.equal(output.status, status);
        assert.equal(output.approval_id, ids.approvalId);
        assert.equal(output.amount, 1500);
        assert.deepEqual(output.default_price, {
          pricing_tier: 'basic',
          price: 1500,
          display_price: '$1,500.00',
          currency: 'USD',
          is_default_price: true,
        });
        assert.equal(collectKeys(output).has('approver_email'), false, status);
        assert.equal(collectKeys(output).has('checkout_link'), false, status);
        assert.equal(collectKeys(output).has('client_secret'), false, status);
      }
    );
  }
});

test('get_team_credits fetches balanceSummarySchema wire shape and strips sensitive fields', async () => {
  const balanceSummary = {
    balance: 2500,
    available: 2000,
    held: 500,
    spent: 1200,
    net: 2000,
    funded_cash: 1750,
    promotional: 250,
    bonus: 0,
    other: 0,
    promotional_expires_at: '2026-12-31T23:59:59.000Z',
    promotional_expiring_amount: 250,
  };

  await withStubbedFetch(
    () =>
      jsonResponse({
        ...balanceSummary,
        billing_email: 'billing@example.com',
        stripe_customer_id: 'cus_secret',
      }),
    async calls => {
      const tool = getTool('get_team_credits');
      assert.equal(tool.config.annotations.readOnlyHint, true);
      assert.match(tool.config.description, /list_credit_transactions/);
      assert.match(tool.config.description, /get_team_funding/);

      const result = await tool.handler(
        tool.config.inputSchema.parse({ team_slug: 'raintech' }),
        apiTokenExtra()
      );

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, '/teams/raintech/credits/total');

      const output = toolOutput(result);
      assert.deepEqual(output, balanceSummary);
    }
  );
});

test('get_order_approval fetches approval status and strips sensitive fields', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        approval_id: ids.approvalId,
        status: 'APPROVED',
        order_reference: 'NXT0D6VV',
        reviewer_email: 'owner@example.com',
      }),
    async calls => {
      const tool = getTool('get_order_approval');
      assert.equal(tool.config.annotations.readOnlyHint, true);

      const invalid = tool.config.inputSchema.safeParse({
        team_slug: 'raintech',
        approval_id: 'not-a-uuid',
      });
      assert.equal(invalid.success, false);

      const result = await tool.handler(
        tool.config.inputSchema.parse({
          team_slug: 'raintech',
          approval_id: ids.approvalId,
        }),
        apiTokenExtra()
      );

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, `/teams/raintech/orders/approvals/${ids.approvalId}`);

      const output = toolOutput(result);
      assert.deepEqual(output, {
        approval_id: ids.approvalId,
        status: 'APPROVED',
        order_reference: 'NXT0D6VV',
      });
    }
  );
});

test('list_profile_order_items forwards filters, handles top-level array wire shape, normalizes prices, and strips sensitive fields', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse([
        {
          id: 'order-item-unassigned-1',
          campaign_id: null,
          is_add_on: false,
          product: {
            id: ids.productId,
            prices: [{ pricing_tier: 'basic', unit_amount: 1200, currency: 'usd' }],
          },
          stripe_price_id: 'price_secret',
          guest_email: 'guest@example.com',
        },
      ]),
    async calls => {
      const tool = getTool('list_profile_order_items');
      assert.equal(tool.config.annotations.readOnlyHint, true);

      const result = await tool.handler(
        tool.config.inputSchema.parse({
          team_slug: 'raintech',
          profile_id: ids.profileId,
          type: 'placement',
          is_add_on: false,
          search: 'tech',
          aggregate_add_ons: true,
        }),
        apiTokenExtra()
      );

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(
        calls[0]?.url.pathname,
        `/teams/raintech/profiles/${ids.profileId}/order-items`
      );
      assert.equal(calls[0]?.url.searchParams.get('type'), 'placement');
      assert.equal(calls[0]?.url.searchParams.get('is_add_on'), 'false');
      assert.equal(calls[0]?.url.searchParams.get('search'), 'tech');
      assert.equal(calls[0]?.url.searchParams.get('aggregate_add_ons'), 'true');

      const items = toolArrayOutput(result);
      assert.equal(collectKeys(items).has('stripe_price_id'), false);
      assert.equal(collectKeys(items).has('guest_email'), false);
      assert.equal(items.length, 1);
      assert.ok(isRecord(items[0]));
      assert.ok(isRecord(items[0].product));
      assert.deepEqual(items[0].product.default_price, {
        pricing_tier: 'basic',
        price: 1200,
        display_price: '$1,200.00',
        currency: 'USD',
        is_default_price: true,
      });
    }
  );
});

test('list_credit_transactions routes with required team_id over OAuth, maps filters[...], and sanitizes sensitive fields', async () => {
  const safeTransaction = {
    transaction_id: '7f8a9b0c-1d2e-4f3a-8b4c-5d6e7f8a9b0c',
    type: 'DEBIT',
    amount: 500,
    credit_type: 'FUNDED_CASH',
    entity: 'order',
    entity_id: ids.entityId,
    order_reference_number: 'NXT0D6VV',
    legs: [{ credit_type: 'FUNDED_CASH', direction: 'DEBIT', amount: 500 }],
    created_at: '2026-12-01T12:00:00.000Z',
    deleted_at: null,
  };
  const creditPagination = {
    total_records: 1,
    total_pages: 1,
    current_page: 2,
    next_page: null,
    previous_page: 1,
  };

  await withStubbedFetch(
    () =>
      jsonResponse({
        records: [
          {
            ...safeTransaction,
            stripe_payment_intent_id: 'pi_secret',
            billing_email: 'billing@example.com',
            receipt_url: 'https://receipt.example.com/1',
            metadata: { internal: true },
          },
        ],
        ...creditPagination,
      }),
    async calls => {
      const tool = getTool('list_credit_transactions');
      assert.equal(tool.config.annotations.readOnlyHint, true);
      assert.match(tool.config.description, /team_id/i);
      assert.match(tool.config.description, /list_teams/);
      assert.match(tool.config.description, /created_at, amount, type/);

      const schema = tool.config.inputSchema;
      const parsedExplicit = schema.parse({
        team_id: ids.teamId,
        limit: 20,
        page: 2,
        sort_by: 'created_at',
        order_by: 'desc',
        type: 'DEBIT',
        reason: '  order_checkout  ',
        entity_type: '  order  ',
        entity_id: ids.entityId,
      });
      const explicitResult = await tool.handler(parsedExplicit, oauthExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, `/teams/${ids.teamId}/credits`);
      assert.equal(calls[0]?.headers.get('authorization'), 'Bearer internal-token-placeholder');
      assert.equal(calls[0]?.headers.get('x-presscart-oauth-grant-id'), 'grant-1');
      assert.equal(calls[0]?.url.searchParams.get('limit'), '20');
      assert.equal(calls[0]?.url.searchParams.get('page'), '2');
      assert.equal(calls[0]?.url.searchParams.get('sort_by'), 'created_at');
      assert.equal(calls[0]?.url.searchParams.get('order_by'), 'desc');
      assert.equal(calls[0]?.url.searchParams.get('filters[type]'), 'DEBIT');
      assert.equal(calls[0]?.url.searchParams.get('filters[reason]'), 'order_checkout');
      assert.equal(calls[0]?.url.searchParams.get('filters[entity_type]'), 'order');
      assert.equal(calls[0]?.url.searchParams.get('filters[entity_id]'), ids.entityId);
      assert.equal(calls[0]?.url.searchParams.has('team_id'), false);
      assert.equal(calls[0]?.url.searchParams.has('type'), false);
      assert.equal(calls[0]?.url.searchParams.has('reason'), false);
      assert.equal(calls[0]?.url.searchParams.has('entity_type'), false);
      assert.equal(calls[0]?.url.searchParams.has('entity_id'), false);

      const output = toolOutput(explicitResult);
      const keys = collectKeys(output);
      for (const forbidden of [
        'stripe_payment_intent_id',
        'billing_email',
        'receipt_url',
        'metadata',
      ]) {
        assert.equal(keys.has(forbidden), false, `${forbidden} should be stripped`);
      }
      assert.deepEqual(output, {
        records: [safeTransaction],
        ...creditPagination,
      });

      // Minimal call with only required team_id omits optional pagination/sort/filter params
      const parsedMinimal = schema.parse({ team_id: ids.teamId, type: 'CREDIT' });
      await tool.handler(parsedMinimal, oauthExtra());

      assert.equal(calls.length, 2);
      assert.equal(calls[1]?.method, 'GET');
      assert.equal(calls[1]?.url.pathname, `/teams/${ids.teamId}/credits`);
      assert.equal(calls[1]?.url.searchParams.get('filters[type]'), 'CREDIT');
      assert.equal(calls[1]?.url.searchParams.has('limit'), false);
      assert.equal(calls[1]?.url.searchParams.has('page'), false);
      assert.equal(calls[1]?.url.searchParams.has('sort_by'), false);
      assert.equal(calls[1]?.url.searchParams.has('order_by'), false);
    }
  );
});

test('list_credit_transactions validates schema inputs and allows omitted team_id for single-team auto-resolution', () => {
  const schema = getTool('list_credit_transactions').config.inputSchema;
  assert.equal(schema.safeParse({}).success, true);
  assert.equal(schema.safeParse({ type: 'CREDIT' }).success, true);
  assert.equal(schema.safeParse({ team_id: 'not-a-uuid' }).success, false);
  assert.equal(schema.safeParse({ team_id: ids.teamId }).success, true);
  assert.equal(schema.safeParse({ team_id: ids.teamId, entity_id: 'not-a-uuid' }).success, false);
  assert.equal(schema.safeParse({ team_id: ids.teamId, type: 'CREDIT' }).success, true);
  assert.equal(schema.safeParse({ team_id: ids.teamId, type: 'DEBIT' }).success, true);
  assert.equal(schema.safeParse({ team_id: ids.teamId, type: 'REFUND' }).success, false);
  assert.equal(schema.safeParse({ team_id: ids.teamId, type: 'credit' }).success, false);
  assert.equal(schema.safeParse({ team_id: ids.teamId, reason: '   ' }).success, false);
  assert.equal(schema.safeParse({ team_id: ids.teamId, entity_type: '' }).success, false);
});

test('get_team_credits, get_team_funding, and list_credit_transactions auto-resolve single-team OAuth accounts when team identifier is omitted', async () => {
  await withStubbedFetch(
    req => {
      if (req.url.pathname === '/teams') {
        return jsonResponse({
          records: [{ id: ids.teamId, slug: 'viewengine', name: 'ViewEngine' }],
          total_records: 1,
        });
      }
      if (req.url.pathname === '/teams/viewengine/credits/total') {
        return jsonResponse({ balance: 1000, available: 1000, held: 0, spent: 0, net: 1000 });
      }
      if (req.url.pathname === '/teams/viewengine/funding') {
        return jsonResponse({ funding_enabled: true, currency: 'USD', packs: [] });
      }
      if (req.url.pathname === `/teams/${ids.teamId}/credits`) {
        return jsonResponse({
          records: [],
          total_records: 0,
          total_pages: 0,
          current_page: 1,
          next_page: null,
          previous_page: null,
        });
      }
      throw new Error(`Unexpected path: ${req.url.pathname}`);
    },
    async calls => {
      const creditsTool = getTool('get_team_credits');
      const creditsRes = await creditsTool.handler(creditsTool.config.inputSchema.parse({}), oauthExtra());
      assert.equal(toolOutput(creditsRes).available, 1000);

      const fundingTool = getTool('get_team_funding');
      const fundingRes = await fundingTool.handler(fundingTool.config.inputSchema.parse({}), oauthExtra());
      assert.equal(toolOutput(fundingRes).funding_enabled, true);

      const txTool = getTool('list_credit_transactions');
      const txRes = await txTool.handler(txTool.config.inputSchema.parse({ type: 'DEBIT' }), oauthExtra());
      assert.deepEqual(toolOutput(txRes).records, []);

      assert.deepEqual(
        calls.map(c => c.url.pathname),
        [
          '/teams',
          '/teams/viewengine/credits/total',
          '/teams',
          '/teams/viewengine/funding',
          '/teams',
          `/teams/${ids.teamId}/credits`,
        ]
      );
    }
  );
});

test('get_team_funding fetches team funding options over OAuth and strips sensitive fields', async () => {
  const safeFunding = {
    funding_enabled: true,
    currency: 'USD',
    min_amount: 500,
    max_amount: 50000,
    preset_amounts: [1000, 2500, 5000],
    processing_fee_percent: 3,
    packs: [
      {
        key: 'growth_2500',
        name: 'Growth Pack',
        amount: 2500,
        bonus_percent: 10,
        bonus_amount: 250,
        processing_fee: 75,
        total: 2575,
        match_amount: 500,
      },
    ],
    offer: {
      eligible: true,
      reason: null,
      offer: {
        fund_amount: 2500,
        match_amount: 500,
        cap: 1000,
        match_percent: 20,
        promotional_expiry_days: 90,
      },
    },
    processing_purchases: [],
    processing_order_holds: [],
  };

  await withStubbedFetch(
    () =>
      jsonResponse({
        ...safeFunding,
        stripe_customer_id: 'cus_secret',
        payment_intent_id: 'pi_secret',
        checkout_url: 'https://checkout.stripe.example/session',
        billing_email: 'billing@example.com',
        client_secret: 'pi_secret_value',
      }),
    async calls => {
      const tool = getTool('get_team_funding');
      assert.equal(tool.config.annotations.readOnlyHint, true);

      const schema = tool.config.inputSchema;
      assert.equal(schema.safeParse({ team_slug: '' }).success, false);
      assert.equal(schema.safeParse({ team_slug: '../admin' }).success, false);

      const result = await tool.handler(schema.parse({ team_slug: 'raintech' }), oauthExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, '/teams/raintech/funding');
      assert.equal(calls[0]?.headers.get('authorization'), 'Bearer internal-token-placeholder');
      assert.equal(calls[0]?.headers.get('x-presscart-oauth-grant-id'), 'grant-1');

      const output = toolOutput(result);
      assert.deepEqual(output, safeFunding);
    }
  );
});

test('list_pending_swaps fetches profile pending swaps over OAuth, allowlists record fields and strips payment_token/payment_url/links, while get_order preserves swaps[].payment_url and strips payment_token', async () => {
  const safeSwap = {
    id: 'swap-1',
    order_id: ids.orderId,
    order_item_id: '8a9b0c1d-2e3f-4a5b-8c6d-7e8f9a0b1c2d',
    from_name: 'Old Publication',
    to_name: 'Tech Digest',
    from_logo: 'https://cdn.example.com/old-pub.png',
    to_logo: 'https://cdn.example.com/tech-digest.png',
    total: 400,
    created_at: '2026-12-01T12:00:00.000Z',
  };

  await withStubbedFetch(
    () =>
      jsonResponse({
        payment_token: 'tok_envelope_secret',
        unexpected_envelope_field: 'should_be_omitted',
        records: [
          {
            ...safeSwap,
            payment_token: 'tok_secret_swap',
            swap_payment_token: 'tok_nested_swap',
            payment_url: 'https://checkout.presscart.com/swap/secret',
            paymentUrl: 'https://checkout.presscart.com/swap/secret-camel',
            'payment-url': 'https://checkout.presscart.com/swap/secret-kebab',
            payment_link: 'https://checkout.example/swap-1',
            checkout_link: 'https://app.presscart.test/orders/checkout/NXT0D6VV',
            checkout_url: 'https://checkout.stripe.example/swap-1',
            payment_intent_id: 'pi_swap_secret',
            stripe_price_id: 'price_swap_secret',
            guest_email: 'guest@example.com',
            client_secret: 'pi_swap_client_secret',
            extra_unallowlisted_href: 'https://checkout.example/unallowlisted-swap',
          },
        ],
      }),
    async calls => {
      const tool = getTool('list_pending_swaps');
      assert.equal(tool.config.annotations.readOnlyHint, true);

      const schema = tool.config.inputSchema;
      assert.equal(
        schema.safeParse({ team_slug: 'raintech', profile_id: 'not-a-uuid' }).success,
        false
      );
      assert.equal(
        schema.safeParse({ team_slug: '../bad', profile_id: ids.profileId }).success,
        false
      );

      const result = await tool.handler(
        schema.parse({ team_slug: 'raintech', profile_id: ids.profileId }),
        oauthExtra()
      );

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(
        calls[0]?.url.pathname,
        `/teams/raintech/profiles/${ids.profileId}/pending-swaps`
      );
      assert.equal(calls[0]?.headers.get('authorization'), 'Bearer internal-token-placeholder');
      assert.equal(calls[0]?.headers.get('x-presscart-oauth-grant-id'), 'grant-1');

      const output = toolOutput(result);
      const rawContentText = result.content[0]?.text ?? '';
      const structuredText = JSON.stringify(result.structuredContent);
      const keys = collectKeys(output);
      const structuredKeys = collectKeys(result.structuredContent);
      for (const forbidden of [
        'payment_token',
        'swap_payment_token',
        'payment_url',
        'paymentUrl',
        'payment-url',
        'payment_link',
        'checkout_link',
        'checkout_url',
        'payment_intent_id',
        'stripe_price_id',
        'guest_email',
        'client_secret',
        'extra_unallowlisted_href',
        'unexpected_envelope_field',
      ]) {
        assert.equal(keys.has(forbidden), false, `${forbidden} should not reach content`);
        assert.equal(
          structuredKeys.has(forbidden),
          false,
          `${forbidden} should not reach structuredContent`
        );
      }
      for (const secretValue of [
        'tok_secret_swap',
        'tok_nested_swap',
        'tok_envelope_secret',
        'https://checkout.presscart.com/swap/secret',
        'https://checkout.example/swap-1',
        'https://app.presscart.test/orders/checkout/NXT0D6VV',
        'https://checkout.example/unallowlisted-swap',
      ]) {
        assert.equal(rawContentText.includes(secretValue), false, `content leaked ${secretValue}`);
        assert.equal(
          structuredText.includes(secretValue),
          false,
          `structuredContent leaked ${secretValue}`
        );
      }

      assert.deepEqual(output, { records: [safeSwap] });
      assert.deepEqual(result.structuredContent, { records: [safeSwap] });
    }
  );

  // Verify get_order still preserves swaps[].payment_url while stripping payment_token even after list_pending_swaps.
  const { checkout_link: _omitted, ...wireOrder } = apiOrder();
  void _omitted;
  await withStubbedFetch(
    () =>
      jsonResponse({
        ...wireOrder,
        swaps: [
          {
            id: 'swap-1',
            status: 'pending_payment',
            payment_url: 'https://app.presscart.test/orders/swaps/swap-1',
            payment_token: 'tok_order_swap_secret',
          },
        ],
      }),
    async () => {
      const orderResult = await getTool('get_order').handler(
        { team_slug: 'raintech', order_id: ids.orderId },
        oauthExtra()
      );
      const order = toolOutput(orderResult);
      assert.equal(collectKeys(order).has('payment_token'), false);
      assert.deepEqual(order.swaps, [
        {
          id: 'swap-1',
          status: 'pending_payment',
          payment_url: 'https://app.presscart.test/orders/swaps/swap-1',
        },
      ]);
    }
  );
});

test('quote_order calls POST /teams/{slug}/orders/quote as readOnlyTool, forwards apply_credits and outlet_niche_id, and strips sensitive fields', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        line_items: [
          {
            product_id: ids.productId,
            quantity: 1,
            is_add_on: false,
            price: 500,
            internal_cost: 250,
            vendor_cost: 200,
            stripe_price_id: 'price_quote_secret',
          },
          {
            product_id: ids.addOnProductId,
            quantity: 1,
            is_add_on: true,
            price: 150,
          },
        ],
        subtotal: 650,
        discount: 0,
        credits_applied: 200,
        processing_fee: 13.5,
        total: 463.5,
        requires_approval: true,
        payment_status: 'PENDING_APPROVAL',
        quoted_at: '2026-12-16T22:00:00.000Z',
        is_estimate: true,
        checkout_link: 'https://app.presscart.test/orders/checkout/SHOULD_STRIP',
        payment_url: 'https://checkout.presscart.test/SHOULD_STRIP',
        payment_intent_id: 'pi_quote_secret',
        billing_email: 'billing@example.com',
      }),
    async calls => {
      const tool = getTool('quote_order');
      assert.equal(tool.config.annotations.readOnlyHint, true);
      assert.equal(tool.config.annotations.destructiveHint, false);
      assert.match(tool.config.description, /lacks credits\.read/i);
      assert.match(tool.config.description, /card-only estimate/i);

      const createOrderTool = getTool('create_order');
      assert.match(createOrderTool.config.description, /quote_order/);

      const parsedInput = tool.config.inputSchema.parse({
        team_slug: 'raintech',
        profile_id: ids.profileId,
        apply_credits: true,
        line_items: [
          {
            product_id: ids.productId,
            quantity: 1,
            is_add_on: false,
            outlet_niche_id: ids.nicheId,
          },
          {
            product_id: ids.addOnProductId,
            quantity: 1,
            is_add_on: true,
          },
        ],
      });

      const result = await tool.handler(parsedInput, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'POST');
      assert.equal(calls[0]?.url.pathname, '/teams/raintech/orders/quote');
      assert.deepEqual(JSON.parse(String(calls[0]?.body ?? '{}')), {
        profile_id: ids.profileId,
        apply_credits: true,
        line_items: [
          {
            product_id: ids.productId,
            quantity: 1,
            is_add_on: false,
            outlet_niche_id: ids.nicheId,
          },
          {
            product_id: ids.addOnProductId,
            quantity: 1,
            is_add_on: true,
          },
        ],
      });

      const output = toolOutput(result);
      const keys = collectKeys(output);
      for (const forbidden of [
        'checkout_link',
        'payment_url',
        'payment_intent_id',
        'stripe_price_id',
        'billing_email',
        'internal_cost',
        'vendor_cost',
      ]) {
        assert.equal(keys.has(forbidden), false, `${forbidden} should be stripped from quote_order`);
      }

      assert.equal(output.subtotal, 650);
      assert.equal(output.discount, 0);
      assert.equal(output.credits_applied, 200);
      assert.equal(output.processing_fee, 13.5);
      assert.equal(output.total, 463.5);
      assert.equal(output.requires_approval, true);
      assert.equal(output.payment_status, 'PENDING_APPROVAL');
      assert.equal(output.quoted_at, '2026-12-16T22:00:00.000Z');
      assert.equal(output.is_estimate, true);
      assert.equal(tool.config.outputSchema?.safeParse(output).success, true);
    }
  );
});

test('quote_order omits apply_credits when undefined and rejects outlet_niche_id on add-on line items before calling fetch', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        line_items: [],
        subtotal: 100,
        discount: 0,
        credits_applied: 0,
        processing_fee: 3,
        total: 103,
        requires_approval: false,
        payment_status: 'UNPAID',
        quoted_at: '2026-12-16T22:00:00.000Z',
        is_estimate: true,
      }),
    async calls => {
      const tool = getTool('quote_order');

      const invalidPayload = {
        team_slug: 'raintech',
        profile_id: ids.profileId,
        line_items: [
          {
            product_id: ids.addOnProductId,
            quantity: 1,
            is_add_on: true,
            outlet_niche_id: ids.nicheId,
          },
        ],
      };
      assert.equal(tool.config.inputSchema.safeParse(invalidPayload).success, false);
      await assert.rejects(
        () => tool.handler(invalidPayload, apiTokenExtra()),
        /outlet_niche_id cannot be set on add-on/
      );
      assert.equal(calls.length, 0);

      await tool.handler(
        tool.config.inputSchema.parse({
          team_slug: 'raintech',
          profile_id: ids.profileId,
          line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
        }),
        apiTokenExtra()
      );
      assert.equal(calls.length, 1);
      const sentBody = JSON.parse(String(calls[0]?.body ?? '{}')) as Record<string, unknown>;
      assert.equal('apply_credits' in sentBody, false);
    }
  );
});
