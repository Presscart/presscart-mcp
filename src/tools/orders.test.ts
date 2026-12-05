import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
delete process.env.PRESSCART_APP_URL;

const { isCheckoutPaymentDue, registerOrderTools } = await import('./orders.js');

const ids = {
  orderId: '0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f',
  profileId: '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7',
  productId: '9d1e2f3a-4b5c-4d6e-8f70-819203a4b5c6',
  addOnProductId: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
  nicheId: '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d',
  approvalId: '3b4c5d6e-7f8a-4b9c-8d0e-2f3a4b5c6d7e',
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
  const calls: Array<{ url: string; method?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), method: init?.method });
    return jsonResponse({ ...apiOrder(), payment_status: 'PAID' });
  }) as typeof fetch;

  try {
    const result = await registerTools()
      .get('get_order')
      ?.handler({ team_slug: 'raintech', order_id: ids.orderId }, apiTokenExtra());

    assert.equal(calls[0]?.method, 'GET');
    assert.equal(new URL(calls[0].url).pathname, `/teams/raintech/orders/${ids.orderId}`);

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
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('get_order attaches checkout_link when unpaid and preserves swaps[].payment_url', async () => {
  const originalFetch = globalThis.fetch;
  const { checkout_link: _omitted, ...wireOrder } = apiOrder();
  void _omitted;
  globalThis.fetch = (async () =>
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
    })) as typeof fetch;

  try {
    const result = await registerTools()
      .get('get_order')
      ?.handler({ team_slug: 'raintech', order_id: ids.orderId }, apiTokenExtra());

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
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('get_order attaches checkout_link for open orders whose latest payment attempt failed or expired', async () => {
  const originalFetch = globalThis.fetch;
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

  try {
    for (const payload of retryableCases) {
      globalThis.fetch = (async () => jsonResponse(payload)) as typeof fetch;
      const result = await registerTools()
        .get('get_order')
        ?.handler({ team_slug: 'raintech', order_id: ids.orderId }, apiTokenExtra());
      const order = toolOutput(result);
      assert.equal(
        order.checkout_link,
        'https://app.presscart.test/orders/checkout/ABC123',
        `status=${String(payload.status)} payment_status=${payload.payment_status}`
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('get_order does not attach checkout_link for processing, refunded, cancelled, terminal order statuses, zero-total, or unsafe reference numbers', async () => {
  const originalFetch = globalThis.fetch;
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
    { ...wireOrder, total: 0 },
    { ...wireOrder, total: '0.00' },
    { ...wireOrder, reference_number: '' },
    { ...wireOrder, reference_number: '..' },
    { ...wireOrder, reference_number: '../admin' },
  ];

  try {
    for (const payload of cases) {
      globalThis.fetch = (async () => jsonResponse(payload)) as typeof fetch;
      const result = await registerTools()
        .get('get_order')
        ?.handler({ team_slug: 'raintech', order_id: ids.orderId }, apiTokenExtra());
      const order = toolOutput(result);
      assert.equal(
        collectKeys(order).has('checkout_link'),
        false,
        `status=${String(payload.status)} payment_status=${String(payload.payment_status)}`
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('get_order replaces hostile upstream checkout_link with validated Presscart URL or strips it when reference_number is unsafe', async () => {
  const originalFetch = globalThis.fetch;
  const hostileLink = 'https://evil.example/phish';

  try {
    globalThis.fetch = (async () =>
      jsonResponse({
        ...apiOrder(),
        status: 'PENDING',
        payment_status: 'NOT_STARTED',
        reference_number: 'ABC123',
        checkout_link: hostileLink,
        checkoutLink: hostileLink,
      })) as typeof fetch;

    const validRefResult = await registerTools()
      .get('get_order')
      ?.handler({ team_slug: 'raintech', order_id: ids.orderId }, apiTokenExtra());
    const validRefOrder = toolOutput(validRefResult);
    assert.equal(validRefOrder.checkout_link, 'https://app.presscart.test/orders/checkout/ABC123');
    assert.equal('checkoutLink' in validRefOrder, false);
    assert.doesNotMatch(JSON.stringify(validRefOrder), /evil\.example/);

    for (const badRef of ['', '..', '../admin', undefined]) {
      globalThis.fetch = (async () =>
        jsonResponse({
          ...apiOrder(),
          status: 'PENDING',
          payment_status: 'UNPAID',
          reference_number: badRef,
          checkout_link: hostileLink,
          checkoutLink: hostileLink,
        })) as typeof fetch;

      const badRefResult = await registerTools()
        .get('get_order')
        ?.handler({ team_slug: 'raintech', order_id: ids.orderId }, apiTokenExtra());
      const badRefOrder = toolOutput(badRefResult);
      assert.equal(collectKeys(badRefOrder).has('checkout_link'), false, `badRef=${String(badRef)}`);
      assert.equal(collectKeys(badRefOrder).has('checkoutLink'), false, `badRef=${String(badRef)}`);
      assert.doesNotMatch(JSON.stringify(badRefOrder), /evil\.example/);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('create_order keeps the checkout link but removes payment secrets and Stripe ids', async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    return jsonResponse(apiOrder());
  }) as typeof fetch;

  try {
    const result = await registerTools()
      .get('create_order')
      ?.handler(
        {
          team_slug: 'raintech',
          profile_id: ids.profileId,
          line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
        },
        apiTokenExtra()
      );

    assert.equal(calls[0]?.method, 'POST');
    assert.equal(new URL(calls[0].url).pathname, '/teams/raintech/orders/checkout');
    assert.match(calls[0].body ?? '', new RegExp(ids.productId));

    const order = toolOutput(result);
    assert.equal(order.checkout_link, checkoutLink);
    for (const key of ['payment_intent_id', 'client_secret', 'guest_stripe_customer_id']) {
      assert.equal(collectKeys(order).has(key), false, `${key} should not reach the AI client`);
    }
    assert.equal(order.total, 3965.5);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('create_order omits checkout_link when the order is already paid', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    jsonResponse({
      ...apiOrder(),
      payment_status: 'PAID',
      total: 0,
      processing_fee: 0,
      credits_applied: 3800,
    })) as typeof fetch;

  try {
    const result = await registerTools()
      .get('create_order')
      ?.handler(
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
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('create_order omits checkout_link when total is a zero numeric string', async () => {
  const originalFetch = globalThis.fetch;
  const totals = ['0', '0.00'];

  try {
    for (const total of totals) {
      globalThis.fetch = (async () =>
        jsonResponse({
          ...apiOrder(),
          payment_status: 'requires_payment_method',
          total,
        })) as typeof fetch;

      const result = await registerTools()
        .get('create_order')
        ?.handler(
          {
            team_slug: 'raintech',
            profile_id: ids.profileId,
            line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
          },
          apiTokenExtra()
        );

      const order = toolOutput(result);
      assert.equal(collectKeys(order).has('checkout_link'), false, `total ${total} should hide checkout_link`);
      assert.equal(order.total, total);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('isCheckoutPaymentDue treats settled/processing payment statuses, terminal order statuses, and currency-prefixed zero totals as not due while allowing retryable failed/expired payments on open orders', () => {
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

  assert.equal(isCheckoutPaymentDue({ payment_status: 'requires_payment_method', total: '$100.00' }), true);
  assert.equal(isCheckoutPaymentDue({ payment_status: 'requires_payment_method', total: 250 }), true);
  assert.equal(isCheckoutPaymentDue(null), false);
});

test('create_order keeps top-level checkout_link but strips nested checkout_link when payment is due', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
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
    })) as typeof fetch;

  try {
    const result = await registerTools()
      .get('create_order')
      ?.handler(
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
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('create_order surfaces a 409 DUPLICATE_CREDIT_ORDER with the existing order ids', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        name: 'ConflictError',
        message:
          'This cart was already ordered and paid with Team Credits in the last 10 minutes (order NXT0D6VV). Nothing was charged again. Check that order instead of retrying.',
        code: 'DUPLICATE_CREDIT_ORDER',
        meta: { order_id: ids.orderId, reference_number: 'NXT0D6VV' },
      }),
      { status: 409, statusText: 'Conflict', headers: { 'content-type': 'application/json' } }
    )) as typeof fetch;

  try {
    const handler = registerTools().get('create_order')?.handler;
    assert.ok(handler);
    await assert.rejects(
      () =>
        handler(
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
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const pagination = { total_records: 1, total_pages: 1, current_page: 1, next_page: null };

test('list_profile_orders returns orders and pagination without payment, Stripe, invoice or email fields', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), method: init?.method });
    return jsonResponse({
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
    });
  }) as typeof fetch;

  try {
    const result = await registerTools()
      .get('list_profile_orders')
      ?.handler(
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
    const url = new URL(calls[0].url);
    assert.equal(url.pathname, `/teams/raintech/profiles/${ids.profileId}/orders`);
    assert.equal(url.searchParams.get('limit'), '10');
    assert.equal(url.searchParams.get('page'), '1');
    assert.equal(url.searchParams.get('paid_orders_only'), 'true');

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
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('list_order_items keeps publisher cost fields but drops guest emails, vendor invoices and Stripe ids', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  const originalFetch = globalThis.fetch;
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
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), method: init?.method });
    return jsonResponse({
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
    });
  }) as typeof fetch;

  try {
    const result = await registerTools()
      .get('list_order_items')
      ?.handler({ team_slug: 'raintech', limit: 25, page: 2, search: 'music' }, apiTokenExtra());

    assert.equal(calls[0]?.method, 'GET');
    const url = new URL(calls[0].url);
    assert.equal(url.pathname, '/teams/raintech/order-items');
    assert.equal(url.searchParams.get('limit'), '25');
    assert.equal(url.searchParams.get('page'), '2');
    assert.equal(url.searchParams.get('search'), 'music');
    assert.equal(url.searchParams.has('team_slug'), false);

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
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('create_order forwards Idempotency-Key header, apply_credits, and base outlet_niche_id', async () => {
  const calls: Array<{
    url: string;
    method?: string;
    body?: string;
    headers?: Record<string, string>;
  }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method,
      body: typeof init?.body === 'string' ? init.body : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return jsonResponse(apiOrder());
  }) as typeof fetch;

  try {
    const tool = registerTools().get('create_order');
    assert.ok(tool);
    const parsedInput = z.object(tool.config.inputSchema).parse({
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
    assert.equal(calls[0]?.headers?.['Idempotency-Key'], 'checkout-retry-001');
    const sentBody = JSON.parse(calls[0]?.body ?? '{}') as Record<string, unknown>;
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
    assert.equal('outlet_niche_id' in (sentBody.line_items as Array<Record<string, unknown>>)[1], false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('create_order omits apply_credits and Idempotency-Key header when not provided', async () => {
  const calls: Array<{ body?: string; headers?: Record<string, string> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input, init) => {
    calls.push({
      body: typeof init?.body === 'string' ? init.body : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return jsonResponse(apiOrder());
  }) as typeof fetch;

  try {
    await registerTools()
      .get('create_order')
      ?.handler(
        {
          team_slug: 'raintech',
          profile_id: ids.profileId,
          line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
        },
        apiTokenExtra()
      );

    assert.equal(calls.length, 1);
    assert.equal('Idempotency-Key' in (calls[0]?.headers ?? {}), false);
    const sentBody = JSON.parse(calls[0]?.body ?? '{}') as Record<string, unknown>;
    assert.equal('apply_credits' in sentBody, false);
    assert.equal('outlet_niche_id' in (sentBody.line_items as Array<Record<string, unknown>>)[0], false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('create_order rejects outlet_niche_id on add-on line items before calling fetch', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = (() => {
    fetchCalled = true;
    return Promise.resolve(jsonResponse(apiOrder()));
  }) as typeof fetch;

  try {
    const tool = registerTools().get('create_order');
    assert.ok(tool);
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

    const schemaResult = z.object(tool.config.inputSchema).safeParse(invalidPayload);
    assert.equal(schemaResult.success, false);

    await assert.rejects(
      () => tool.handler(invalidPayload, apiTokenExtra()),
      /outlet_niche_id cannot be set on add-on/
    );

    const invalidKeyResult = z.object(tool.config.inputSchema).safeParse({
      team_slug: 'raintech',
      profile_id: ids.profileId,
      idempotency_key: 'bad key with space',
      line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
    });
    assert.equal(invalidKeyResult.success, false);

    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('create_order handles 202 pending_approval response and strips sensitive fields', async () => {
  const originalFetch = globalThis.fetch;
  const pendingApproval = {
    status: 'pending_approval',
    approval_id: ids.approvalId,
    amount: 1500,
    monthly_cap: 1000,
    spent_this_month: 200,
    expires_at: '2026-12-06T00:00:00.000Z',
    message: 'Order exceeds monthly cap and requires owner approval.',
  };
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        ...pendingApproval,
        approver_email: 'owner@example.com',
        checkout_link: checkoutLink,
        client_secret: 'pi_secret_should_strip',
      }),
      { status: 202, statusText: 'Accepted', headers: { 'content-type': 'application/json' } }
    )) as typeof fetch;

  try {
    const tool = registerTools().get('create_order');
    assert.ok(tool);
    assert.match(tool.config.description, /get_order_approval/);
    assert.match(tool.config.description, /pending_approval/);

    const result = await tool.handler(
      {
        team_slug: 'raintech',
        profile_id: ids.profileId,
        line_items: [{ product_id: ids.productId, quantity: 1, is_add_on: false }],
      },
      apiTokenExtra()
    );

    const output = toolOutput(result);
    assert.deepEqual(output, pendingApproval);
    assert.equal(collectKeys(output).has('approver_email'), false);
    assert.equal(collectKeys(output).has('checkout_link'), false);
    assert.equal(collectKeys(output).has('client_secret'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('get_team_credits fetches credit balance and strips sensitive fields', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), method: init?.method });
    return jsonResponse({
      available_credits: 2500,
      held_credits: 500,
      promotional_credits: 250,
      promotional_expires_at: '2026-12-31T23:59:59.000Z',
      net_balance: 2000,
      billing_email: 'billing@example.com',
      stripe_customer_id: 'cus_secret',
    });
  }) as typeof fetch;

  try {
    const tool = registerTools().get('get_team_credits');
    assert.ok(tool);
    assert.equal(tool.config.annotations.readOnlyHint, true);

    const result = await tool.handler(
      z.object(tool.config.inputSchema).parse({ team_slug: 'raintech' }),
      apiTokenExtra()
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, 'GET');
    assert.equal(new URL(calls[0].url).pathname, '/teams/raintech/credits/total');

    const output = toolOutput(result);
    assert.deepEqual(output, {
      available_credits: 2500,
      held_credits: 500,
      promotional_credits: 250,
      promotional_expires_at: '2026-12-31T23:59:59.000Z',
      net_balance: 2000,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('get_order_approval fetches approval status and strips sensitive fields', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), method: init?.method });
    return jsonResponse({
      approval_id: ids.approvalId,
      status: 'APPROVED',
      order_reference: 'NXT0D6VV',
      reviewer_email: 'owner@example.com',
    });
  }) as typeof fetch;

  try {
    const tool = registerTools().get('get_order_approval');
    assert.ok(tool);
    assert.equal(tool.config.annotations.readOnlyHint, true);

    const invalid = z.object(tool.config.inputSchema).safeParse({
      team_slug: 'raintech',
      approval_id: 'not-a-uuid',
    });
    assert.equal(invalid.success, false);

    const result = await tool.handler(
      z.object(tool.config.inputSchema).parse({
        team_slug: 'raintech',
        approval_id: ids.approvalId,
      }),
      apiTokenExtra()
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, 'GET');
    assert.equal(
      new URL(calls[0].url).pathname,
      `/teams/raintech/orders/approvals/${ids.approvalId}`
    );

    const output = toolOutput(result);
    assert.deepEqual(output, {
      approval_id: ids.approvalId,
      status: 'APPROVED',
      order_reference: 'NXT0D6VV',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('list_profile_order_items forwards filters, normalizes prices, and strips sensitive fields', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), method: init?.method });
    return jsonResponse({
      records: [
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
      ],
    });
  }) as typeof fetch;

  try {
    const tool = registerTools().get('list_profile_order_items');
    assert.ok(tool);
    assert.equal(tool.config.annotations.readOnlyHint, true);

    const result = await tool.handler(
      z.object(tool.config.inputSchema).parse({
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
    const url = new URL(calls[0].url);
    assert.equal(url.pathname, `/teams/raintech/profiles/${ids.profileId}/order-items`);
    assert.equal(url.searchParams.get('type'), 'placement');
    assert.equal(url.searchParams.get('is_add_on'), 'false');
    assert.equal(url.searchParams.get('search'), 'tech');
    assert.equal(url.searchParams.get('aggregate_add_ons'), 'true');

    const output = toolOutput(result);
    assert.equal(collectKeys(output).has('stripe_price_id'), false);
    assert.equal(collectKeys(output).has('guest_email'), false);
    const records = output.records as Array<Record<string, unknown>>;
    const product = records[0]?.product as Record<string, unknown>;
    assert.deepEqual(product.default_price, {
      pricing_tier: 'basic',
      price: 1200,
      display_price: '$1,200.00',
      currency: 'USD',
      is_default_price: true,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
};

type ToolConfig = {
  description: string;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean };
  inputSchema: z.ZodRawShape;
};

type RegisteredTool = {
  config: ToolConfig;
  handler: (input: Record<string, unknown>, extra: unknown) => Promise<ToolResult>;
};

function registerTools() {
  const tools = new Map<string, RegisteredTool>();

  registerOrderTools(
    {
      registerTool(
        name: string,
        config: ToolConfig,
        handler: RegisteredTool['handler']
      ) {
        tools.set(name, { config, handler });
      },
    } as never,
    {}
  );

  return tools;
}

function apiTokenExtra() {
  return {
    authInfo: {
      token: 'api-token-placeholder',
      extra: { source: 'api_token', presscart_api_token: 'api-token-placeholder' },
    },
  };
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function toolOutput(result: ToolResult | undefined): Record<string, unknown> {
  assert.ok(result, 'tool handler should return a result');
  const parsed: unknown = JSON.parse(result.content[0]?.text ?? 'null');
  assert.deepEqual(result.structuredContent, parsed);
  assert.ok(isRecord(parsed), 'tool output should be a JSON object');
  return parsed;
}

function collectKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
  } else if (isRecord(value)) {
    for (const [key, nested] of Object.entries(value)) {
      keys.add(key);
      collectKeys(nested, keys);
    }
  }
  return keys;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
