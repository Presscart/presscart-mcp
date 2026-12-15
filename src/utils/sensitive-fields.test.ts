import test from 'node:test';
import assert from 'node:assert/strict';

import { sanitizeSensitiveFields, toSnakeCase } from './sensitive-fields.js';

test('removes nested order payment and invoice fields from MCP responses', () => {
  const sanitized = sanitizeSensitiveFields({
    records: [
      {
        id: 'order-1',
        client_id: 'user-1',
        client_secret: 'pi_secret',
        guest_stripe_customer_id: 'cus_guest',
        customer_invoice_id: 'invoice-1',
        reference_number: 'ABC123',
        total: 3965.5,
        line_items: [
          {
            id: 'line-item-1',
            product_id: 'product-1',
            price: 2400,
            stripe_payment_intent_id: 'pi_123',
          },
        ],
      },
    ],
  });

  assert.deepEqual(sanitized, {
    records: [
      {
        id: 'order-1',
        client_id: 'user-1',
        reference_number: 'ABC123',
        total: 3965.5,
        line_items: [
          {
            id: 'line-item-1',
            product_id: 'product-1',
            price: 2400,
          },
        ],
      },
    ],
  });
});

test('keeps product and user identifiers while removing Stripe product ids', () => {
  assert.deepEqual(
    sanitizeSensitiveFields({
      client_id: 'user-1',
      stripe_product_id: 'prod_placeholder',
      product_id: 'product-1',
    }),
    {
      client_id: 'user-1',
      product_id: 'product-1',
    }
  );
});

const publicOrderFields = {
  id: 'order-1',
  profile_id: 'profile-1',
  client_id: 'user-1',
  checkout_by_id: 'user-2',
  team_id: 'team-1',
  total: 3965.5,
  subtotal: 3800,
  processing_fee: 165.5,
  discount: 0,
  credits_applied: 0,
  coupon: null,
  date_paid: null,
  status: 'pending',
  reference_number: 'ABC123',
  external_reference_number: 'EXT-1',
  is_guest_order: false,
  payment_status: 'requires_payment_method',
  payment_expires_at: '2026-01-02T00:00:00.000Z',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  deleted_at: null,
  name: 'Ada Lovelace',
};

const sensitiveOrderFields = {
  client_secret: 'pi_placeholder_secret_placeholder',
  customer_invoice_id: 'in_placeholder',
  customer_invoice_source: 'stripe',
  customer_invoice_date: '2026-01-01T00:00:00.000Z',
  customer_invoice_url: 'https://invoice.example.com/placeholder',
  guest_email: 'guest@example.com',
  account_owner_email: 'owner@example.com',
  guest_stripe_customer_id: 'cus_placeholder',
  checkout_session_id: 'cs_placeholder',
  payment_intent_id: 'pi_placeholder',
  posthog_distinct_id: 'posthog_placeholder',
  metadata: { source: 'placeholder' },
  email: 'billing@example.com',
  checkout_link: 'https://app.presscart.com/orders/checkout/ABC123',
};

const publicLineItemFields = {
  id: 'line-item-1',
  order_id: 'order-1',
  product_id: 'product-1',
  quantity: 1,
  price: 2400,
  is_add_on: false,
  linked_order_line_item_id: null,
  source: 'marketplace',
  niche_snapshot: { niche: 'music', price: 2400 },
  name: 'Digital Music News',
  product_type_name: 'Article',
  type_id: 'type-1',
  pending_units: 1,
  outlet: {
    id: 'outlet-1',
    name: 'Digital Music News',
    logo: 'https://cdn.example.com/logo.png',
    website_url: 'https://publisher.example',
  },
  order_items: [{ id: 'order-item-1', status: 'pending' }],
  includes: [],
  created_at: '2026-01-01T00:00:00.000Z',
};

const sensitiveLineItemFields = {
  stripe_product_id: 'prod_placeholder',
  stripe_price_id: 'price_placeholder',
};

function apiOrder() {
  return {
    ...publicOrderFields,
    ...sensitiveOrderFields,
    team: { name: 'Raintech', contact_email: 'team@example.com' },
    line_items: [{ ...publicLineItemFields, ...sensitiveLineItemFields }],
  };
}

test('removes the payment, Stripe, invoice, email and analytics fields the order API sends', () => {
  assert.deepEqual(sanitizeSensitiveFields(apiOrder()), {
    ...publicOrderFields,
    team: { name: 'Raintech' },
    line_items: [publicLineItemFields],
  });
});

test('removes Stripe, customer_ and email fields by name pattern at any depth', () => {
  assert.deepEqual(
    sanitizeSensitiveFields({
      id: 'order-1',
      stripe_subscription_id: 'sub_placeholder',
      STRIPE_SESSION_ID: 'cs_placeholder',
      customer_portal_url: 'https://billing.example.com/placeholder',
      vendor_invoice_id: 'vendor-invoice-1',
      vendor_invoice_url: 'https://invoice.example.com/vendor',
      emails: ['user@example.com'],
      nested: [
        {
          id: 'nested-1',
          billing_email: 'billing@example.com',
          notification_emails: ['user@example.com'],
          Guest_Email: 'guest@example.com',
        },
      ],
    }),
    {
      id: 'order-1',
      nested: [{ id: 'nested-1' }],
    }
  );
});

test('removes checkout_link by default and keeps it only when keepCheckoutLink is set', () => {
  const order = {
    reference_number: 'ABC123',
    total: 3965.5,
    checkout_link: 'https://app.presscart.com/orders/checkout/ABC123',
    client_secret: 'pi_placeholder_secret_placeholder',
    payment_intent_id: 'pi_placeholder',
    guest_stripe_customer_id: 'cus_placeholder',
    guest_email: 'guest@example.com',
  };

  assert.deepEqual(sanitizeSensitiveFields(order), {
    reference_number: 'ABC123',
    total: 3965.5,
  });

  assert.deepEqual(sanitizeSensitiveFields(order, { keepCheckoutLink: true }), {
    reference_number: 'ABC123',
    total: 3965.5,
    checkout_link: 'https://app.presscart.com/orders/checkout/ABC123',
  });
});

test('keeps publisher business fields on order items while removing guest emails', () => {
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

  assert.deepEqual(
    sanitizeSensitiveFields({
      total_records: 1,
      records: [{ ...publisherFields, guest_email: 'guest@example.com' }],
    }),
    {
      total_records: 1,
      records: [publisherFields],
    }
  );
});

test('removes camelCase and PascalCase variants of sensitive keys', () => {
  assert.deepEqual(
    sanitizeSensitiveFields({
      id: 'order-1',
      paymentIntentId: 'pi_placeholder',
      clientSecret: 'pi_placeholder_secret_placeholder',
      checkoutSessionId: 'cs_placeholder',
      checkoutLink: 'https://app.presscart.com/orders/checkout/ABC123',
      stripeCustomerId: 'cus_placeholder',
      customerInvoiceUrl: 'https://invoice.example.com/placeholder',
      guestEmail: 'guest@example.com',
      posthogDistinctId: 'posthog_placeholder',
      PaymentMethodId: 'pm_placeholder',
      SetupIntentId: 'seti_placeholder',
      paymentStatus: 'requires_payment_method',
      referenceNumber: 'ABC123',
    }),
    {
      id: 'order-1',
      paymentStatus: 'requires_payment_method',
      referenceNumber: 'ABC123',
    }
  );
});

test('removes kebab-case variants of sensitive keys', () => {
  assert.deepEqual(
    sanitizeSensitiveFields({
      id: 'order-1',
      'guest-email': 'guest@example.com',
      'payment-intent-id': 'pi_placeholder',
      'customer-invoice-url': 'https://invoice.example.com/placeholder',
      'checkout-link': 'https://app.presscart.com/orders/checkout/ABC123',
      'checkout-session-id': 'cs_placeholder',
      'reference-number': 'ABC123',
    }),
    {
      id: 'order-1',
      'reference-number': 'ABC123',
    }
  );
});

test('removes invoice, customer, email, payment intent/method and charge fields by token', () => {
  assert.deepEqual(
    sanitizeSensitiveFields({
      id: 'order-1',
      hosted_invoice_url: 'https://invoice.example.com/hosted',
      invoice_pdf: 'https://invoice.example.com/pdf',
      vendor_invoice_date: '2026-01-01T00:00:00.000Z',
      invoice_customer_id: 'cus_placeholder',
      customer_id: 'cus_placeholder',
      email_address: 'billing@example.com',
      contact_email: 'team@example.com',
      payment_intent: 'pi_placeholder',
      payment_method: 'pm_placeholder',
      payment_method_id: 'pm_placeholder',
      setup_intent_id: 'seti_placeholder',
      setup_intent_client_secret: 'seti_placeholder_secret_placeholder',
      charge_id: 'ch_placeholder',
      receipt_url: 'https://receipt.example.com/placeholder',
      payment_status: 'paid',
    }),
    {
      id: 'order-1',
      payment_status: 'paid',
    }
  );
});

test('keeps order amounts, statuses, identifiers and publisher business fields', () => {
  const keptFields = {
    id: 'order-1',
    client_id: 'user-1',
    product_id: 'product-1',
    team_id: 'team-1',
    profile_id: 'profile-1',
    checkout_by_id: 'user-2',
    total: 3965.5,
    subtotal: 3800,
    discount: 0,
    processing_fee: 165.5,
    credits_applied: 0,
    coupon: null,
    price: 2400,
    niche_snapshot: { niche: 'music', price_cents: 240000 },
    payment_status: 'requires_payment_method',
    payment_expires_at: '2026-01-02T00:00:00.000Z',
    status: 'pending',
    date_paid: null,
    reference_number: 'ABC123',
    external_reference_number: 'EXT-1',
    is_guest_order: false,
    name: 'Digital Music News',
    quantity: 1,
    outlet: { id: 'outlet-1', name: 'Digital Music News' },
    internal_cost: 1200,
    vendor_cost: 1000,
    commission_amount: 240,
    reseller_price: 2000,
  };

  assert.deepEqual(sanitizeSensitiveFields(keptFields), keptFields);
});

test('strips acronym plurals, delimited variants, numbered tokens, and high-risk credential/banking keys', () => {
  assert.deepEqual(
    sanitizeSensitiveFields({
      id: 'order-1',
      EMAILs: ['a@example.com'],
      userEMAILs: ['b@example.com'],
      EMAILsCount: 2,
      EMAILs2: ['c@example.com'],
      EMAILId: 'em-1',
      SECRETs: ['shh'],
      INVOICEs: ['in_1'],
      CUSTOMERs: ['cus_1'],
      STRIPEs: ['st_1'],
      '  guest.email  ': 'x@example.com',
      'user/email': 'y@example.com',
      'payment:intent': 'pi_1',
      'e-mail': 'z@example.com',
      eMails: ['w@example.com'],
      customer2: 'cus_2',
      invoice_1: 'in_2',
      email1: 'e1@example.com',
      checkout_url: 'https://checkout.example',
      checkout_session: 'cs_1',
      payment_link: 'https://pay.example',
      card_last4: '4242',
      bank_account: '123456',
      iban: 'DE89370400440532013000',
      routing_number: '110000000',
      ssn: '123-45-6789',
      tax_id: 'tx_1',
      vat_id: 'EU123',
      billing_address: '123 Main St',
      receipt_link: 'https://receipt.example',
      charge_url: 'https://charge.example',
      access_token: 'tok_1',
      refresh_token: 'rtok_1',
      api_key: 'key_1',
      password: 'pw',
      HTTPResponse: 'ok',
    }),
    {
      id: 'order-1',
      HTTPResponse: 'ok',
    }
  );
});

test('scopes keepCheckoutLink strictly to depth 0', () => {
  const input = {
    id: 'order-1',
    checkout_link: 'https://app.presscart.com/orders/checkout/TOP',
    nested: {
      id: 'nested-1',
      checkout_link: 'https://app.presscart.com/orders/checkout/NESTED',
    },
    items: [
      {
        id: 'item-1',
        checkout_link: 'https://app.presscart.com/orders/checkout/ITEM',
      },
    ],
  };

  assert.deepEqual(sanitizeSensitiveFields(input, { keepCheckoutLink: true }), {
    id: 'order-1',
    checkout_link: 'https://app.presscart.com/orders/checkout/TOP',
    nested: { id: 'nested-1' },
    items: [{ id: 'item-1' }],
  });
});

test('guards against __proto__, circular references, and preserves non-plain objects', () => {
  const withProto = Object.defineProperty({ id: 'order-1' }, '__proto__', {
    value: { polluted: true },
    enumerable: true,
  });
  const protoResult = sanitizeSensitiveFields(withProto) as Record<string, unknown>;
  assert.equal('polluted' in protoResult, false);
  assert.equal(Object.getPrototypeOf(protoResult), Object.prototype);

  const created = new Date('2026-01-01T00:00:00.000Z');
  const pattern = /abc/i;
  const cyclic: Record<string, unknown> = {
    id: 'order-1',
    client_secret: 'secret',
    created,
    pattern,
  };
  cyclic.self = cyclic;

  const result = sanitizeSensitiveFields(cyclic) as Record<string, unknown>;
  assert.equal(result.id, 'order-1');
  assert.equal('client_secret' in result, false);
  assert.equal(result.created, created);
  assert.equal(result.pattern, pattern);
  assert.equal(result.self, undefined);
  assert.doesNotThrow(() => JSON.stringify(result));
});

test('toSnakeCase handles delimited/padded keys and runs in linear time on long uppercase runs', () => {
  assert.equal(toSnakeCase('google.doc.url'), 'google_doc_url');
  assert.equal(toSnakeCase('content.base64'), 'content_base64');
  assert.equal(toSnakeCase('  brief.google/doc:url  '), 'brief_google_doc_url');
  assert.equal(toSnakeCase('HTTPResponse'), 'http_response');
  assert.equal(toSnakeCase('EMAILs'), 'emails');
  assert.equal(toSnakeCase('userEMAILs'), 'user_emails');
  assert.equal(toSnakeCase('EMAILId'), 'email_id');

  const longUpper = 'A'.repeat(32_768);
  const startedAt = performance.now();
  const normalized = toSnakeCase(longUpper);
  const elapsedMs = performance.now() - startedAt;

  assert.equal(normalized, 'a'.repeat(32_768));
  assert.ok(elapsedMs < 100, `expected linear-time toSnakeCase (<100ms), took ${elapsedMs.toFixed(1)}ms`);
});

test('preserves exact customer_retention_strategy key while stripping customer identifiers, emails, and Stripe fields', () => {
  assert.deepEqual(
    sanitizeSensitiveFields({
      id: 'profile-1',
      additional_information: {
        customer_retention_strategy: 'Quarterly business reviews and dedicated onboarding.',
        customerRetentionStrategy: 'Annual renewal workshops.',
        customer_id: 'cus_123',
        stripe_customer_id: 'cus_stripe_123',
        customer_email: 'customer@example.com',
        customers: ['cus_1'],
        customer_retention_strategy_email: 'leak@example.com',
      },
    }),
    {
      id: 'profile-1',
      additional_information: {
        customer_retention_strategy: 'Quarterly business reviews and dedicated onboarding.',
        customerRetentionStrategy: 'Annual renewal workshops.',
      },
    }
  );
});

test('preserves payment_url variants by default and strips them at any depth when stripPaymentUrl is set', () => {
  const payload = {
    id: 'order-1',
    checkout_link: 'https://app.presscart.com/orders/checkout/ABC123',
    payment_url: 'https://checkout.presscart.com/top',
    paymentUrl: 'https://checkout.presscart.com/camel',
    'payment-url': 'https://checkout.presscart.com/kebab',
    PaymentURL: 'https://checkout.presscart.com/pascal',
    'payment.url': 'https://checkout.presscart.com/dotted',
    payment_link: 'https://checkout.presscart.com/link',
    swaps: [
      {
        id: 'swap-1',
        payment_url: 'https://checkout.presscart.com/swap/1',
        paymentUrl: 'https://checkout.presscart.com/swap/camel',
        'payment-url': 'https://checkout.presscart.com/swap/kebab',
        nested: {
          id: 'nested-1',
          payment_url: 'https://checkout.presscart.com/swap/deep',
        },
      },
    ],
  };

  // Default behavior: preserves payment_url variants at every depth (e.g. get_order swaps[].payment_url)
  // while still stripping checkout_link and payment_link.
  const preserved = {
    id: 'order-1',
    payment_url: 'https://checkout.presscart.com/top',
    paymentUrl: 'https://checkout.presscart.com/camel',
    'payment-url': 'https://checkout.presscart.com/kebab',
    PaymentURL: 'https://checkout.presscart.com/pascal',
    'payment.url': 'https://checkout.presscart.com/dotted',
    swaps: [
      {
        id: 'swap-1',
        payment_url: 'https://checkout.presscart.com/swap/1',
        paymentUrl: 'https://checkout.presscart.com/swap/camel',
        'payment-url': 'https://checkout.presscart.com/swap/kebab',
        nested: {
          id: 'nested-1',
          payment_url: 'https://checkout.presscart.com/swap/deep',
        },
      },
    ],
  };
  assert.deepEqual(sanitizeSensitiveFields(payload), preserved);
  assert.deepEqual(sanitizeSensitiveFields(payload, { stripPaymentUrl: false }), preserved);

  // Opt-in stripPaymentUrl: true omits payment_url variants at every depth.
  const stripped = {
    id: 'order-1',
    swaps: [
      {
        id: 'swap-1',
        nested: { id: 'nested-1' },
      },
    ],
  };
  assert.deepEqual(sanitizeSensitiveFields(payload, { stripPaymentUrl: true }), stripped);

  // Calling default again after stripPaymentUrl: true verifies keyClassificationCache does not leak the opt-in flag.
  assert.deepEqual(sanitizeSensitiveFields(payload), preserved);

  // Combined with keepCheckoutLink: true still strips payment_url variants at depth 0 and nested depths.
  assert.deepEqual(
    sanitizeSensitiveFields(payload, { keepCheckoutLink: true, stripPaymentUrl: true }),
    {
      ...stripped,
      checkout_link: 'https://app.presscart.com/orders/checkout/ABC123',
    }
  );
  assert.deepEqual(
    sanitizeSensitiveFields(payload, { keepCheckoutLink: true, stripPaymentUrl: false }),
    {
      ...preserved,
      checkout_link: 'https://app.presscart.com/orders/checkout/ABC123',
    }
  );
});

test('strips payment_token variants everywhere while preserving payment_url by default', () => {
  const payload = {
    id: 'order-1',
    payment_url: 'https://checkout.presscart.com/order/1',
    payment_token: 'tok_top_secret',
    paymentToken: 'tok_camel_secret',
    'payment-token': 'tok_kebab_secret',
    swap_payment_token: 'tok_swap_secret',
    swap_payment_tokens: ['tok_arr_1'],
    swaps: [
      {
        id: 'swap-1',
        payment_url: 'https://checkout.presscart.com/swap/1',
        payment_token: 'tok_nested_swap',
        paymentToken: 'tok_nested_camel',
        swap_payment_token: 'tok_nested_prefixed',
      },
    ],
  };

  const expectedDefault = {
    id: 'order-1',
    payment_url: 'https://checkout.presscart.com/order/1',
    swaps: [
      {
        id: 'swap-1',
        payment_url: 'https://checkout.presscart.com/swap/1',
      },
    ],
  };

  assert.deepEqual(sanitizeSensitiveFields(payload), expectedDefault);
  assert.deepEqual(
    sanitizeSensitiveFields(payload, { keepCheckoutLink: true, stripPaymentUrl: false }),
    expectedDefault
  );
  assert.deepEqual(sanitizeSensitiveFields(payload, { stripPaymentUrl: true }), {
    id: 'order-1',
    swaps: [{ id: 'swap-1' }],
  });
});

test('preserves marketplace-private fields by default and strips them at any depth when stripMarketplacePrivateFields is true', () => {
  const buyerAllowedFields = {
    outlet_id: '11111111-1111-4111-8111-111111111111',
    name: 'Tech Chronicle',
    logo: 'https://cdn.example.com/logo.png',
    website_url: 'https://techchronicle.example',
    city: 'San Francisco',
    state: 'CA',
    country: 'US',
    is_indexed: true,
    is_indexed_checked_at: '2026-12-01T00:00:00.000Z',
    monthly_visits: 2_500_000,
    monthly_visits_previous: 2_300_000,
    monthly_visits_checked_at: '2026-12-01T00:00:00.000Z',
    domain_authority: 78,
    domain_authority_checked_at: '2026-12-01T00:00:00.000Z',
    domain_ranking: 82,
    domain_ranking_checked_at: '2026-12-01T00:00:00.000Z',
    ai_citations_total: 1450,
    ai_citations_previous: 1200,
    ai_citations_chatgpt: 640,
    ai_citations_google_ai_overviews: 810,
    ai_citations_checked_at: '2026-12-01T00:00:00.000Z',
    median_publish_days: 5,
    median_publish_sample_size: 42,
    us_search_visits: 910_000,
    us_search_visits_checked_at: '2026-12-01T00:00:00.000Z',
    ai_crawlers_allowed_count: 8,
    ai_crawlers_total_count: 10,
    ai_crawlers_bots: [{ name: 'GPTBot', allowed: true }],
    ai_crawlers_checked_at: '2026-12-01T00:00:00.000Z',
    referring_domains: 18_400,
    referring_domains_checked_at: '2026-12-01T00:00:00.000Z',
    spam_score: 2,
    spam_score_checked_at: '2026-12-01T00:00:00.000Z',
    domain_registered_year: 2011,
    domain_registered_checked_at: '2026-12-01T00:00:00.000Z',
    tags: ['Technology', 'Startups'],
    description: 'Leading startup publication',
    requirements: 'Original reporting only',
    editorial_requirements: { version: 1, prohibited_topics: ['Gambling'] },
    niches: [{ id: 'n1', niche: 'CRYPTO', acceptance: 'YES', notes: null }],
    channels: [{ id: 'c1', channel_type: 'WEBSITE' }],
    disclaimer: { id: 'd1', name: 'Sponsored' },
    llm_aeo: 'YES',
    is_do_follow: true,
    min_delivery_days: 3,
    max_delivery_days: 7,
    is_premium_locked: false,
    match_probability: 0.91,
    search_constraints: { min_da: 70 },
    placements: [
      {
        product_id: '22222222-2222-4222-8222-222222222222',
        price: 950,
        basic_price: 1200,
      },
    ],
    products: [
      {
        product_id: '22222222-2222-4222-8222-222222222222',
        default_price: {
          price: 950,
          display_price: '$950.00',
          is_default_price: true,
        },
        prices: [
          {
            price: 950,
            display_price: '$950.00',
            is_default_price: true,
          },
        ],
        submission_requirements: {
          version: 1,
          content: {
            images: {
              allowed_sources: ['Getty Images', 'Unsplash'],
            },
          },
        },
        files: [{ id: 'f1', name: 'Media Kit.pdf' }],
        add_ons: [{ id: 'a1', price: 200 }],
        includes: ['1 do-follow link'],
      },
    ],
  };

  const marketplacePrivateFields = {
    internal_cost: 450,
    vendor_cost: 400,
    commission_amount: 100,
    reseller_price: 850,
    pro_price: 950,
    internalCost: 450,
    'vendor-cost': 400,
    ResellerPrice: 850,
    provider: { id: 'prov-1', name: 'Hidden Supplier' },
    provider_id: 'prov-1',
    provider_name: 'Hidden Supplier',
    provider_team_id: 'team-prov-1',
    other_provider_name: 'Backup Supplier',
    outlet_provider: 'Hidden Outlet Supplier',
    providers: ['prov-1'],
    provider2: 'prov-2',
    providerTeamId: 'team-prov-camel',
    'other-provider-name': 'Kebab Supplier',
    monthly_visits_source: 'similarweb',
    domain_authority_source: 'moz',
    domain_ranking_source: 'ahrefs',
    ai_citations_source: 'semrush',
    is_indexed_source: 'google',
    us_search_visits_source: 'semrush',
    referring_domains_source: 'ahrefs',
    spam_score_source: 'moz',
    domain_registered_source: 'rdap',
    domain_authority_domain: 'techchronicle.example',
    domain_ranking_domain: 'techchronicle.example',
    monthly_visits_domain: 'techchronicle.example',
    ai_citations_domain: 'techchronicle.example',
    is_indexed_domain: 'techchronicle.example',
    us_search_visits_domain: 'techchronicle.example',
    ai_crawlers_domain: 'techchronicle.example',
    referring_domains_domain: 'techchronicle.example',
    spam_score_domain: 'techchronicle.example',
    domain_registered_domain: 'techchronicle.example',
    metrics_domain: 'techchronicle.example',
    metrics_override_reason: 'Admin verified traffic',
    metrics_override_by: 'admin-1',
    metrics_override_at: '2026-11-15T00:00:00.000Z',
    metrics_override_domain: 'techchronicle.example',
    metrics_override_notes: 'Verified via internal analytics',
    metricsOverrideReason: 'Admin camel',
    metricsOverrideSource: 'manual',
    external_ref_id: 'ext-ref-999',
    externalRefId: 'ext-ref-camel',
    reviewed_by: 'reviewer-1',
    reviewed_at: '2026-11-10T00:00:00.000Z',
    review_notes: 'Approved after verification',
    rejection_reason: null,
    file_key: 'private/uploads/media-kit.pdf',
    fileKey: 'private/uploads/camel-kit.pdf',
    search_mode: 'jev_hybrid_v2',
    searchMode: 'jev_hybrid_v2',
  };

  const payload = {
    ...buyerAllowedFields,
    ...marketplacePrivateFields,
    guest_email: 'leak@example.com',
    stripe_product_id: 'prod_secret',
    products: [
      {
        ...buyerAllowedFields.products[0],
        internal_cost: 425,
        provider_id: 'prov-nested',
        other_provider_name: 'Nested Supplier',
        file_key: 'private/product.pdf',
        stripe_price_id: 'price_secret',
        add_ons: [
          {
            ...buyerAllowedFields.products[0].add_ons[0],
            vendor_cost: 75,
            reseller_price: 180,
          },
        ],
      },
    ],
  };

  // Default (stripMarketplacePrivateFields omitted or false): keeps marketplace-private keys for publisher tools,
  // while still stripping always-sensitive keys like guest_email and stripe_*.
  const expectedDefault = {
    ...buyerAllowedFields,
    ...marketplacePrivateFields,
    products: [
      {
        ...buyerAllowedFields.products[0],
        internal_cost: 425,
        provider_id: 'prov-nested',
        other_provider_name: 'Nested Supplier',
        file_key: 'private/product.pdf',
        add_ons: [
          {
            ...buyerAllowedFields.products[0].add_ons[0],
            vendor_cost: 75,
            reseller_price: 180,
          },
        ],
      },
    ],
  };

  assert.deepEqual(sanitizeSensitiveFields(payload), expectedDefault);
  assert.deepEqual(
    sanitizeSensitiveFields(payload, { stripMarketplacePrivateFields: false }),
    expectedDefault
  );

  // Opt-in stripMarketplacePrivateFields: true strips every marketplace-private key at any depth
  // while preserving every legitimate buyer field (including allowed_sources, basic_price, default_price, etc.).
  assert.deepEqual(
    sanitizeSensitiveFields(payload, { stripMarketplacePrivateFields: true }),
    buyerAllowedFields
  );

  // Calling default again verifies keyClassificationCache does not leak stripMarketplacePrivateFields.
  assert.deepEqual(sanitizeSensitiveFields(payload), expectedDefault);

  // Combined with keepCheckoutLink: true still strips marketplace-private keys at depth 0 and nested depths.
  assert.deepEqual(
    sanitizeSensitiveFields(
      {
        ...payload,
        checkout_link: 'https://app.presscart.com/orders/checkout/ABC',
      },
      { keepCheckoutLink: true, stripMarketplacePrivateFields: true }
    ),
    {
      ...buyerAllowedFields,
      checkout_link: 'https://app.presscart.com/orders/checkout/ABC',
    }
  );

  // Deep nesting past ancestor-set promotion threshold (>= 32) still honors stripMarketplacePrivateFields.
  let deepPayload: Record<string, unknown> = {
    name: 'Leaf Pub',
    internal_cost: 300,
    provider_id: 'prov-deep',
    allowed_sources: ['Getty'],
  };
  for (let i = 0; i < 40; i += 1) {
    deepPayload = { child: deepPayload };
  }
  let strippedLeaf = sanitizeSensitiveFields(deepPayload, {
    stripMarketplacePrivateFields: true,
  }) as Record<string, unknown>;
  let defaultLeaf = sanitizeSensitiveFields(deepPayload) as Record<string, unknown>;
  for (let i = 0; i < 40; i += 1) {
    strippedLeaf = strippedLeaf.child as Record<string, unknown>;
    defaultLeaf = defaultLeaf.child as Record<string, unknown>;
  }
  assert.deepEqual(strippedLeaf, { name: 'Leaf Pub', allowed_sources: ['Getty'] });
  assert.deepEqual(defaultLeaf, {
    name: 'Leaf Pub',
    internal_cost: 300,
    provider_id: 'prov-deep',
    allowed_sources: ['Getty'],
  });
});
