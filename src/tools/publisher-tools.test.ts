import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
process.env.MCP_INTERNAL_AUTH_TOKEN = 'internal-token-placeholder';
delete process.env.PRESSCART_APP_URL;

const { createPresscartMcpServer } = await import('../server.js');
const { connectInMemoryClient, jsonResponse, readTextContent, withStubbedFetch } = await import(
  '../directory/mcp-client.fixtures.js'
);
const { callTool, getJsonBody } = await import('../directory/mcp-tool-call.fixtures.js');

const TEAM_SLUG = 'acme-media';
const TEAM_ID = '0f9c2a52-1d7b-4c55-9b0e-3f4f6c1a2b3c';
const OUTLET_ID = '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7';
const PRODUCT_ID = 'c5d1e8a0-7f3b-4a62-8d19-2b4e6f7a9c01';
const DOCUMENT_KEY = `outlet-authorizations/${TEAM_ID}/abcdefghijklmnopqrstu.pdf`;
const PDF_BASE64 = Buffer.from('%PDF-1.4 authorization letter').toString('base64');

test('get_outlet_statistics reads the publisher team outlet counts by status', async () => {
  const { result, calls } = await callTool('get_outlet_statistics', { team_slug: TEAM_SLUG });

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(calls[0]?.url.pathname, `/teams/${TEAM_SLUG}/outlets/stats`);
});

test('start_outlet_domain_verification returns the ownership instructions for an outlet', async () => {
  const { result, calls } = await callTool('start_outlet_domain_verification', {
    team_slug: TEAM_SLUG,
    outlet_id: OUTLET_ID,
  });

  assert.notEqual(result.isError, true);
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(
    calls[0]?.url.pathname,
    `/teams/${TEAM_SLUG}/outlets/${OUTLET_ID}/domain-verification`
  );
});

test('verify_outlet_domain asks the API to check the outlet domain now', async () => {
  const { result, calls } = await callTool('verify_outlet_domain', {
    team_slug: TEAM_SLUG,
    outlet_id: OUTLET_ID,
  });

  assert.notEqual(result.isError, true);
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(
    calls[0]?.url.pathname,
    `/teams/${TEAM_SLUG}/outlets/${OUTLET_ID}/domain-verification/verify`
  );
});

test('get_outlet_authorization reads the outlet ownership authorization', async () => {
  const { result, calls } = await callTool('get_outlet_authorization', {
    team_slug: TEAM_SLUG,
    outlet_id: OUTLET_ID,
  });

  assert.notEqual(result.isError, true);
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(calls[0]?.url.pathname, `/teams/${TEAM_SLUG}/outlets/${OUTLET_ID}/authorization`);
});

test('get_outlet_authorization reports that nothing was submitted when the API has no authorization', async () => {
  const { result } = await callTool(
    'get_outlet_authorization',
    { team_slug: TEAM_SLUG, outlet_id: OUTLET_ID },
    () => jsonResponse({ name: 'NotFoundError', message: 'Outlet authorization not found.' }, 404)
  );

  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent?.submitted, false);
  assert.match(String(result.structuredContent?.next_step), /submit_outlet_authorization/);
});

test('get_outlet_authorization still reports a missing outlet as an error', async () => {
  const { result } = await callTool(
    'get_outlet_authorization',
    { team_slug: TEAM_SLUG, outlet_id: OUTLET_ID },
    () => jsonResponse({ name: 'NotFoundError', message: 'Outlet not found.' }, 404)
  );

  assert.equal(result.isError, true);
});

test('submit_outlet_authorization uploads the document as authorization evidence, then submits it', async () => {
  const { result, calls } = await callTool(
    'submit_outlet_authorization',
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      document: {
        file_name: 'authorization-letter.pdf',
        mime_type: 'application/pdf',
        content_base64: PDF_BASE64,
      },
      authorizer_name: 'Jane Smith',
      authorizer_email: 'jane@outlet.example',
      authorizer_role: 'Editor-in-chief',
    },
    call =>
      call.url.pathname.endsWith('/files/upload')
        ? jsonResponse({ files: [{ file_key: DOCUMENT_KEY }] }, 201)
        : jsonResponse({ status: 'PENDING' }, 201)
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 2);

  const upload = calls[0];
  assert.equal(upload?.method, 'POST');
  assert.equal(upload?.url.pathname, `/teams/${TEAM_SLUG}/files/upload`);
  assert.ok(upload?.body instanceof FormData);
  assert.equal(upload.body.get('purpose'), 'outlet_authorization');
  assert.equal((upload.body.get('files') as File).name, 'authorization-letter.pdf');

  const submission = calls[1];
  assert.equal(submission?.method, 'POST');
  assert.equal(
    submission?.url.pathname,
    `/teams/${TEAM_SLUG}/outlets/${OUTLET_ID}/authorization`
  );
  assert.deepEqual(getJsonBody(submission), {
    document_key: DOCUMENT_KEY,
    authorizer_name: 'Jane Smith',
    authorizer_email: 'jane@outlet.example',
    authorizer_role: 'Editor-in-chief',
  });
});

test('submit_outlet_authorization only accepts PDF, DOC, or DOCX documents', async () => {
  const { result, calls } = await callTool('submit_outlet_authorization', {
    team_slug: TEAM_SLUG,
    outlet_id: OUTLET_ID,
    document: {
      file_name: 'authorization-letter.png',
      mime_type: 'image/png',
      content_base64: PDF_BASE64,
    },
    authorizer_name: 'Jane Smith',
    authorizer_email: 'jane@outlet.example',
    authorizer_role: 'Editor-in-chief',
  });

  assert.equal(result.isError, true);
  assert.match(readTextContent(result), /Input validation error[\s\S]*document\.mime_type[\s\S]*application\/pdf/);
  assert.equal(calls.length, 0);
});

test('submit_outlet_authorization explains when the file name is not a PDF, DOC, or DOCX', async () => {
  const { result, calls } = await callTool('submit_outlet_authorization', {
    team_slug: TEAM_SLUG,
    outlet_id: OUTLET_ID,
    document: {
      file_name: 'authorization-letter.png',
      mime_type: 'application/pdf',
      content_base64: PDF_BASE64,
    },
    authorizer_name: 'Jane Smith',
    authorizer_email: 'jane@outlet.example',
    authorizer_role: 'Editor-in-chief',
  });

  assert.equal(result.isError, true);
  assert.match(readTextContent(result), /\.pdf, \.doc, or \.docx/);
  assert.equal(calls.length, 0);
});

test('submit_outlet_authorization does not submit when the upload returns no document', async () => {
  const { result, calls } = await callTool(
    'submit_outlet_authorization',
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      document: {
        file_name: 'authorization-letter.pdf',
        mime_type: 'application/pdf',
        content_base64: PDF_BASE64,
      },
      authorizer_name: 'Jane Smith',
      authorizer_email: 'jane@outlet.example',
      authorizer_role: 'Editor-in-chief',
    },
    () => jsonResponse({ files: [] }, 201)
  );

  assert.equal(result.isError, true);
  assert.equal(calls.length, 1);
});

test('set_product_active switches only the product status', async () => {
  const { result, calls } = await callTool(
    'set_product_active',
    { team_slug: TEAM_SLUG, product_id: PRODUCT_ID, active: false },
    () => jsonResponse({ message: 'Product status updated', active: false })
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls[0]?.method, 'PATCH');
  assert.equal(calls[0]?.url.pathname, `/teams/${TEAM_SLUG}/products/${PRODUCT_ID}/status`);
  assert.deepEqual(getJsonBody(calls[0]), { active: false });
});

const agreementTemplate = {
  id: '4a1d5f2e-8b3c-4e7a-9f60-1c2d3e4f5a6b',
  key: 'publisher_agreement',
  name: 'Presscart Publisher Agreement',
  title: 'Presscart Publisher Agreement',
  content_markdown: 'Full publisher agreement text.',
  acceptance_label: 'I agree to the Presscart Publisher Agreement.',
};

test('create_product sends null delivery days when the agent leaves them out', async () => {
  const { result, calls } = await callTool('create_product', {
    team_slug: TEAM_SLUG,
    name: 'Feature article',
    type_id: PRODUCT_ID,
    active: false,
    internal_cost: 100,
    outlet_channel_ids: [OUTLET_ID],
  });

  assert.notEqual(result.isError, true);
  const body = getJsonBody(calls[0]);
  assert.equal(body.min_delivery_days, null);
  assert.equal(body.max_delivery_days, null);
});

test('get_publisher_agreement_status reports a signed agreement without signer details', async () => {
  const { result, calls } = await callTool(
    'get_publisher_agreement_status',
    { team_id: TEAM_ID },
    () =>
      jsonResponse({
        template: agreementTemplate,
        acceptance: {
          id: '9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4',
          accepted_at: '2026-10-01T00:00:00.000Z',
          signer_name: 'Jane Smith',
          signer_email: 'jane@outlet.example',
          signer_ip: '203.0.113.25',
          signer_user_agent: 'Mozilla/5.0',
        },
        is_accepted: true,
        pdf_url: null,
      })
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(calls[0]?.url.pathname, '/agreements/publisher_agreement');
  assert.equal(calls[0]?.url.searchParams.get('team_id'), TEAM_ID);
  assert.equal(result.structuredContent?.is_accepted, true);
  assert.equal(result.structuredContent?.accepted_at, '2026-10-01T00:00:00.000Z');

  const text = readTextContent(result);
  assert.doesNotMatch(text, /203\.0\.113\.25/);
  assert.doesNotMatch(text, /Mozilla/);
  assert.doesNotMatch(text, /jane@outlet\.example/);
  assert.doesNotMatch(text, /Full publisher agreement text/);
});

const unsignedAgreement = {
  template: agreementTemplate,
  acceptance: null,
  is_accepted: false,
  pdf_url: null,
};

test('get_publisher_agreement_status hands an unsigned publisher the dashboard link to sign', async () => {
  const { result } = await callTool('get_publisher_agreement_status', { team_id: TEAM_ID }, () =>
    jsonResponse(unsignedAgreement)
  );

  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent?.is_accepted, false);
  assert.equal(result.structuredContent?.signature_check, 'complete');
  assert.equal(result.structuredContent?.accepted_at, null);
  assert.equal(
    result.structuredContent?.agreement_page_url,
    'https://app.presscart.test/publisher/settings'
  );
});

async function getToolDescription(name: string) {
  const { client, close } = await connectInMemoryClient(createPresscartMcpServer({}));
  try {
    const { tools } = await client.listTools();
    return tools.find(tool => tool.name === name)?.description ?? '';
  } finally {
    await close();
  }
}

test('update_outlet tells agents to check the agreement before setting an outlet ACTIVE', async () => {
  assert.match(await getToolDescription('update_outlet'), /get_publisher_agreement_status/);
});

test('set_product_active explains that a product with no linked outlet stays inactive', async () => {
  assert.match(await getToolDescription('set_product_active'), /no linked outlet/i);
});

test('submit_outlet_authorization sends large documents to the dashboard instead', async () => {
  const description = await getToolDescription('submit_outlet_authorization');
  assert.match(description, /70 KB/);
  assert.match(description, /dashboard/);
});

const CHANNEL_ID = '2d7a9c10-3b4e-4f58-a6c1-8e9d0b1c2d3e';

test('get_publisher_agreement_status reports a team Presscart recorded as signed', async () => {
  const { result, calls } = await callTool(
    'get_publisher_agreement_status',
    { team_id: TEAM_ID },
    call =>
      call.url.pathname === `/teams/${TEAM_ID}`
        ? jsonResponse({
            id: TEAM_ID,
            agreement_signed_at: '2026-09-15T12:00:00.000Z',
            billing_email: 'billing@acme.example',
          })
        : jsonResponse(unsignedAgreement)
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.method, 'GET');
  assert.equal(calls[1]?.url.pathname, `/teams/${TEAM_ID}`);
  assert.equal(result.structuredContent?.is_accepted, true);
  assert.equal(result.structuredContent?.signed_via, 'recorded_by_presscart');
  assert.equal(result.structuredContent?.signature_check, 'complete');
  assert.equal(result.structuredContent?.signed_at, '2026-09-15T12:00:00.000Z');
  assert.equal(result.structuredContent?.accepted_at, null);
  assert.equal(result.structuredContent?.next_step, null);
  assert.doesNotMatch(readTextContent(result), /billing@acme\.example/);
});

test('get_publisher_agreement_status makes one request when the click-through acceptance exists', async () => {
  const { result, calls } = await callTool(
    'get_publisher_agreement_status',
    { team_id: TEAM_ID },
    () =>
      jsonResponse({
        template: agreementTemplate,
        acceptance: { accepted_at: '2026-10-01T00:00:00.000Z' },
        is_accepted: true,
        pdf_url: null,
      })
  );

  assert.equal(calls.length, 1);
  assert.equal(result.structuredContent?.signed_via, 'in_app');
  assert.equal(result.structuredContent?.signed_at, '2026-10-01T00:00:00.000Z');
});

test('get_publisher_agreement_status stays unsigned when the team has no recorded date', async () => {
  const { result, calls } = await callTool(
    'get_publisher_agreement_status',
    { team_id: TEAM_ID },
    call =>
      call.url.pathname === `/teams/${TEAM_ID}`
        ? jsonResponse({ id: TEAM_ID, agreement_signed_at: null })
        : jsonResponse(unsignedAgreement)
  );

  assert.equal(calls.length, 2);
  assert.equal(result.structuredContent?.is_accepted, false);
  assert.equal(result.structuredContent?.signed_at, null);
  assert.equal(result.structuredContent?.signed_via, null);
  assert.match(String(result.structuredContent?.next_step), /agreement_page_url/);
});

for (const [label, value] of [
  ['an empty string', ''],
  ['whitespace', '   '],
  ['non-date string false', 'false'],
  ['non-date string pending', 'pending'],
  ['prose with trailing digit', 'not signed 1'],
  ['prose with year', 'signed maybe 2026'],
  ['numeric string 0', '0'],
  ['numeric string 1', '1'],
  ['impossible date 2026-02-31', '2026-02-31T00:00:00Z'],
  ['non-leap Feb 29 (2025)', '2025-02-29'],
  ['non-leap Feb 29 (2026)', '2026-02-29'],
  ['impossible date 2026-04-31', '2026-04-31T00:00:00Z'],
  ['out-of-range 2-digit offset +25', '2026-04-15 14:30:00+25'],
  ['out-of-range 2-digit offset -24', '2026-04-15 14:30:00-24'],
  ['out-of-range offset minutes +12:99', '2026-04-15 14:30:00+12:99'],
  ['out-of-range compact offset minutes +1260', '2026-04-15 14:30:00+1260'],
  ['false', false],
  ['an object', { at: '2026-09-15' }],
  ['null', null],
  ['a missing key', undefined],
] as const) {
  test(`get_publisher_agreement_status does not trust agreement_signed_at that is ${label}`, async () => {
    const team =
      value === undefined ? { id: TEAM_ID } : { id: TEAM_ID, agreement_signed_at: value };
    const { result } = await callTool(
      'get_publisher_agreement_status',
      { team_id: TEAM_ID },
      call =>
        call.url.pathname === `/teams/${TEAM_ID}`
          ? jsonResponse(team)
          : jsonResponse(unsignedAgreement)
    );

    assert.equal(result.structuredContent?.is_accepted, false);
    assert.equal(result.structuredContent?.signed_at, null);
    assert.equal(result.structuredContent?.signed_via, null);
    assert.equal(result.structuredContent?.signature_check, 'complete');
  });
}

for (const [label, timestamp] of [
  ['valid leap-day ISO timestamp', '2024-02-29T00:00:00Z'],
  ['valid leap-day date-only string', '2024-02-29'],
  ['PostgreSQL timestamptz with +00 offset', '2026-04-15 14:30:00+00'],
  ['PostgreSQL timestamptz with microseconds and +00 offset', '2026-04-15 14:30:00.123456+00'],
  ['PostgreSQL timestamptz with negative 2-digit offset', '2026-04-15 14:30:00-05'],
  ['ISO timestamp with 2-digit offset', '2026-04-15T14:30:00+05'],
  ['PostgreSQL timestamptz with compact 4-digit offset', '2026-04-15 14:30:00+0530'],
] as const) {
  test(`get_publisher_agreement_status accepts a ${label} agreement_signed_at`, async () => {
    const { result } = await callTool(
      'get_publisher_agreement_status',
      { team_id: TEAM_ID },
      call =>
        call.url.pathname === `/teams/${TEAM_ID}`
          ? jsonResponse({ id: TEAM_ID, agreement_signed_at: timestamp })
          : jsonResponse(unsignedAgreement)
    );

    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.is_accepted, true);
    assert.equal(result.structuredContent?.signed_at, timestamp);
    assert.equal(result.structuredContent?.signed_via, 'recorded_by_presscart');
    assert.equal(result.structuredContent?.signature_check, 'complete');
  });
}

for (const status of [403, 500]) {
  test(`get_publisher_agreement_status does not call the team unsigned when the team read returns ${status}`, async () => {
    const { result } = await callTool(
      'get_publisher_agreement_status',
      { team_id: TEAM_ID },
      call =>
        call.url.pathname === `/teams/${TEAM_ID}`
          ? jsonResponse({ message: 'internal details' }, status)
          : jsonResponse(unsignedAgreement)
    );

    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.is_accepted, false);
    assert.equal(result.structuredContent?.signed_at, null);
    assert.equal(result.structuredContent?.signed_via, null);
    assert.equal(result.structuredContent?.signature_check, 'incomplete');
    const nextStep = String(result.structuredContent?.next_step);
    assert.match(nextStep, /could not be checked/);
    assert.match(nextStep, /do not tell the publisher/i);
    assert.doesNotMatch(nextStep, /ask the publisher to (read and )?sign/i);
    assert.doesNotMatch(readTextContent(result), /internal details/);
    assert.doesNotMatch(readTextContent(result), new RegExp(String(status)));
  });
}

test('get_publisher_agreement_status description covers both ways of signing', async () => {
  assert.match(
    await getToolDescription('get_publisher_agreement_status'),
    /recorded.*Presscart|Presscart.*recorded/i
  );
});

const channelCalls = {
  create_outlet_channel: { channel_type: 'WEBSITE' },
  update_outlet_channel: {
    channel_id: CHANNEL_ID,
    channel_url: 'https://example.com',
  },
} as const;

for (const [name, extra] of Object.entries(channelCalls)) {
  test(`${name} never sends DR or DA`, async () => {
    const { result, calls } = await callTool(name, {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      ...extra,
      domain_authority: 80,
      domain_ranking: 70,
    });

    assert.notEqual(result.isError, true);
    const body = getJsonBody(calls[0]);
    for (const [key, value] of Object.entries(extra)) {
      if (key !== 'channel_id') assert.equal(body[key], value);
    }
    assert.equal('domain_authority' in body, false);
    assert.equal('domain_ranking' in body, false);
  });
}

test('channel tool descriptions say Presscart measures DR and DA itself', async () => {
  for (const name of ['create_outlet_channel', 'update_outlet_channel']) {
    assert.match(await getToolDescription(name), /Presscart measures DR and DA itself/, name);
  }
});

test('update_outlet and create_outlet say ACTIVE submits for review and is not live', async () => {
  const update = await getToolDescription('update_outlet');
  assert.match(update, /submit it for review/);
  assert.match(update, /PENDING_REVIEW/);
  assert.match(update, /a submit returns PENDING_REVIEW/);
  assert.match(update, /PENDING_AGREEMENT is set later/);
  assert.doesNotMatch(update, /PENDING_AGREEMENT when the agreement is unsigned/);
  assert.match(update, /not live until Presscart approves/);
  assert.match(update, /do not say it is live/i);
  assert.match(update, /every linked product is switched on/);
  assert.match(update, /set_product_active/);
  assert.match(update, /get_publisher_agreement_status/);
  assert.doesNotMatch(await getToolDescription('create_outlet'), /publishing/);
});

test('create_product description tells agents to ask for turnaround', async () => {
  const description = await getToolDescription('create_product');
  assert.match(description, /ask the publisher for the turnaround/i);
  assert.match(description, /min_delivery_days and max_delivery_days/);
  assert.match(description, /no delivery time/);
});

test('create_order description warns about the card fee and the credit rule', async () => {
  const description = await getToolDescription('create_order');
  assert.match(description, /3% processing fee/);
  assert.match(description, /no fee/i);
  assert.match(description, /paid at creation with no checkout step/);
  assert.match(description, /confirm the purchase with the user/);
  assert.match(description, /credits_applied: 0 does not mean the team has no credits/);
  assert.match(description, /If payment is still due/);
  assert.match(description, /If payment_status is PAID/);
  assert.doesNotMatch(description, /Give the user the returned checkout_link right away so they can pay/);
  assert.match(description, /Never retry the same purchase as a new order/);
  assert.match(description, /DUPLICATE_CREDIT_ORDER/);
  assert.match(description, /order_id and reference_number/);
  assert.match(description, /If a call times out/);
});

test('products location and product-type tools revalidate against Presscart API on repeated calls', async () => {
  let revoked = false;
  const server = createPresscartMcpServer({
    getSessionAuthInfo: () => ({
      token: 'tenant-a-token',
      extra: { source: 'api_token', presscart_api_token: 'tenant-a-token' },
    }),
  });
  const { client, close } = await connectInMemoryClient(server);

  try {
    await withStubbedFetch(
      call => {
        if (revoked) {
          return jsonResponse({ message: 'Unauthorized' }, 401);
        }
        if (call.url.pathname === '/product-types') {
          return jsonResponse({ records: [{ id: 'type-1' }] });
        }
        return jsonResponse({
          countries: ['US'],
          states: ['NY'],
          cities: ['New York'],
        });
      },
      async calls => {
        const countries = await client.callTool({
          name: 'list_countries',
          arguments: { team_slug: TEAM_SLUG },
        });
        const states = await client.callTool({
          name: 'list_states',
          arguments: { team_slug: TEAM_SLUG },
        });
        const productTypes1 = await client.callTool({ name: 'list_product_types', arguments: {} });
        const productTypes2 = await client.callTool({ name: 'list_product_types', arguments: {} });

        assert.equal(calls.length, 4);
        assert.deepEqual(countries.structuredContent, { countries: ['US'] });
        assert.deepEqual(states.structuredContent, { states: ['NY'] });
        assert.deepEqual(productTypes1.structuredContent, { records: [{ id: 'type-1' }] });
        assert.deepEqual(productTypes2.structuredContent, { records: [{ id: 'type-1' }] });

        revoked = true;
        const revokedLocations = await client.callTool({
          name: 'list_cities',
          arguments: { team_slug: TEAM_SLUG },
        });
        const revokedTypes = await client.callTool({ name: 'list_product_types', arguments: {} });
        assert.equal(calls.length, 6);
        assert.equal(revokedLocations.isError, true);
        assert.equal(revokedTypes.isError, true);
      }
    );
  } finally {
    await close();
  }
});

const TAG_ID = '9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
const TYPE_ID = '11111111-2222-4333-8444-555555555555';

const validSubmissionRequirements = {
  version: 1 as const,
  lifespan: {
    months: 12,
    permanent: false,
    guaranteed: true,
  },
  availability: {
    on_hold: false,
    slight_delay: null,
  },
  content: {
    min_words: 500,
    max_words: 1500,
    max_links: 2,
    original_only: true,
    ai_content_allowed: false,
    first_person_allowed: null,
    subheadings_required: true,
    title: {
      min_characters: 20,
      max_characters: 80,
      no_special_symbols: true,
      case: 'title' as const,
    },
    subtitle: {
      required: false,
      min_characters: null,
      max_characters: 120,
    },
    images: {
      min: 1,
      max: 3,
      width: 1200,
      height: 630,
      credit_required: true,
      ai_generated_allowed: false,
      allowed_sources: ['Unsplash', 'Original photography'],
      stock_link_required: false,
    },
  },
  other_requirements: ['Include author bio at end'],
};

const baseOutletPayload = {
  team_slug: TEAM_SLUG,
  outlet_id: OUTLET_ID,
  name: 'Acme Daily',
  description: 'Independent tech publication',
  logo: null,
  website_url: 'https://acmedaily.example',
  country: 'US',
  state: 'NY',
  city: 'New York',
  is_indexed: true,
  has_author: true,
  has_date: true,
  tags: [{ tag_id: TAG_ID }],
};

test('create_outlet_channel and update_outlet_channel accept OTHER channel_type with BROADCAST_TV/DIGITAL_TV and reject LISTICLE', async () => {
  const createRes = await callTool('create_outlet_channel', {
    team_slug: TEAM_SLUG,
    outlet_id: OUTLET_ID,
    channel_type: 'OTHER',
    placement_type: 'BROADCAST_TV',
    channel_url: 'https://acmedaily.example/tv',
  });

  assert.notEqual(createRes.result.isError, true);
  assert.equal(createRes.calls[0]?.method, 'POST');
  assert.equal(createRes.calls[0]?.url.pathname, `/teams/${TEAM_SLUG}/outlets/${OUTLET_ID}/channels`);
  assert.deepEqual(getJsonBody(createRes.calls[0]), {
    channel_type: 'OTHER',
    placement_type: 'BROADCAST_TV',
    channel_url: 'https://acmedaily.example/tv',
  });

  const updateRes = await callTool('update_outlet_channel', {
    team_slug: TEAM_SLUG,
    outlet_id: OUTLET_ID,
    channel_id: CHANNEL_ID,
    channel_type: 'OTHER',
    placement_type: 'DIGITAL_TV',
  });

  assert.notEqual(updateRes.result.isError, true);
  assert.equal(updateRes.calls[0]?.method, 'PATCH');
  assert.equal(
    updateRes.calls[0]?.url.pathname,
    `/teams/${TEAM_SLUG}/outlets/${OUTLET_ID}/channels/${CHANNEL_ID}`
  );
  assert.deepEqual(getJsonBody(updateRes.calls[0]), {
    channel_type: 'OTHER',
    placement_type: 'DIGITAL_TV',
  });

  const invalidCreateRes = await callTool('create_outlet_channel', {
    team_slug: TEAM_SLUG,
    outlet_id: OUTLET_ID,
    channel_type: 'WEBSITE',
    placement_type: 'LISTICLE',
  });
  assert.equal(invalidCreateRes.result.isError, true);
  assert.equal(invalidCreateRes.calls.length, 0);

  const invalidUpdateRes = await callTool('update_outlet_channel', {
    team_slug: TEAM_SLUG,
    outlet_id: OUTLET_ID,
    channel_id: CHANNEL_ID,
    placement_type: 'LISTICLE',
  });
  assert.equal(invalidUpdateRes.result.isError, true);
  assert.equal(invalidUpdateRes.calls.length, 0);
});

test('list_outlet_channels reads outlet channels from the publisher route', async () => {
  const { result, calls } = await callTool(
    'list_outlet_channels',
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
    },
    () => jsonResponse([])
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(calls[0]?.url.pathname, `/teams/${TEAM_SLUG}/outlets/${OUTLET_ID}/channels`);
});

test('update_product sends a partial PATCH with only provided fields and preserves explicit null', async () => {
  const { result, calls } = await callTool(
    'update_product',
    {
      team_slug: TEAM_SLUG,
      product_id: PRODUCT_ID,
      name: 'Updated Feature',
      description: null,
      internal_cost: 350,
      min_delivery_days: 3,
      max_delivery_days: 7,
      llm_aeo: 'DISCRETE',
      example_links: [{ id: 'link-1', url: 'https://acmedaily.example/sample-1' }],
    },
    () => jsonResponse({ id: PRODUCT_ID, name: 'Updated Feature' })
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'PATCH');
  assert.equal(calls[0]?.url.pathname, `/teams/${TEAM_SLUG}/products/listings/${PRODUCT_ID}`);
  assert.deepEqual(getJsonBody(calls[0]), {
    name: 'Updated Feature',
    description: null,
    internal_cost: 350,
    min_delivery_days: 3,
    max_delivery_days: 7,
    llm_aeo: 'DISCRETE',
    example_links: [{ id: 'link-1', url: 'https://acmedaily.example/sample-1' }],
  });
});

test('update_product rejects an empty update body before calling the API', async () => {
  const { result, calls } = await callTool('update_product', {
    team_slug: TEAM_SLUG,
    product_id: PRODUCT_ID,
  });

  assert.equal(result.isError, true);
  assert.equal(calls.length, 0);
  assert.match(readTextContent(result), /at least one editable product field/i);
});

test('update_product validates delivery day bounds and ordering locally', async () => {
  const inverted = await callTool('update_product', {
    team_slug: TEAM_SLUG,
    product_id: PRODUCT_ID,
    min_delivery_days: 10,
    max_delivery_days: 5,
  });
  assert.equal(inverted.result.isError, true);
  assert.equal(inverted.calls.length, 0);
  assert.match(readTextContent(inverted.result), /min_delivery_days cannot exceed max_delivery_days/);

  const negativeMin = await callTool('update_product', {
    team_slug: TEAM_SLUG,
    product_id: PRODUCT_ID,
    min_delivery_days: -1,
  });
  assert.equal(negativeMin.result.isError, true);
  assert.equal(negativeMin.calls.length, 0);

  const negativeMax = await callTool('update_product', {
    team_slug: TEAM_SLUG,
    product_id: PRODUCT_ID,
    max_delivery_days: -1,
  });
  assert.equal(negativeMax.result.isError, true);
  assert.equal(negativeMax.calls.length, 0);

  const sameDay = await callTool('update_product', {
    team_slug: TEAM_SLUG,
    product_id: PRODUCT_ID,
    min_delivery_days: 0,
    max_delivery_days: 0,
  });
  assert.notEqual(sameDay.result.isError, true);
  assert.equal(sameDay.calls.length, 1);
  assert.deepEqual(getJsonBody(sameDay.calls[0]), {
    min_delivery_days: 0,
    max_delivery_days: 0,
  });
});

test('update_product supports valid v1 submission_requirements, null clearing, and rejects invalid shapes', async () => {
  const withObject = await callTool('update_product', {
    team_slug: TEAM_SLUG,
    product_id: PRODUCT_ID,
    submission_requirements: validSubmissionRequirements,
  });
  assert.notEqual(withObject.result.isError, true);
  assert.equal(withObject.calls[0]?.method, 'PATCH');
  assert.deepEqual(getJsonBody(withObject.calls[0]), {
    submission_requirements: validSubmissionRequirements,
  });

  const cleared = await callTool('update_product', {
    team_slug: TEAM_SLUG,
    product_id: PRODUCT_ID,
    submission_requirements: null,
  });
  assert.notEqual(cleared.result.isError, true);
  assert.deepEqual(getJsonBody(cleared.calls[0]), { submission_requirements: null });

  const permanentWithMonths = await callTool('update_product', {
    team_slug: TEAM_SLUG,
    product_id: PRODUCT_ID,
    submission_requirements: {
      ...validSubmissionRequirements,
      lifespan: { months: 6, permanent: true, guaranteed: true },
    },
  });
  assert.equal(permanentWithMonths.result.isError, true);
  assert.equal(permanentWithMonths.calls.length, 0);

  const invalidWordRange = await callTool('update_product', {
    team_slug: TEAM_SLUG,
    product_id: PRODUCT_ID,
    submission_requirements: {
      ...validSubmissionRequirements,
      content: {
        ...validSubmissionRequirements.content,
        min_words: 1500,
        max_words: 500,
      },
    },
  });
  assert.equal(invalidWordRange.result.isError, true);
  assert.equal(invalidWordRange.calls.length, 0);
});

test('update_product accepts zero internal_cost and rejects null or negative internal_cost locally', async () => {
  for (const invalidCost of [null, -1, -50]) {
    const { result, calls } = await callTool('update_product', {
      team_slug: TEAM_SLUG,
      product_id: PRODUCT_ID,
      type_id: TYPE_ID,
      internal_cost: invalidCost,
    });
    assert.equal(result.isError, true, `internal_cost=${String(invalidCost)}`);
    assert.equal(calls.length, 0, `internal_cost=${String(invalidCost)}`);
  }

  const zeroCost = await callTool('update_product', {
    team_slug: TEAM_SLUG,
    product_id: PRODUCT_ID,
    internal_cost: 0,
  });
  assert.notEqual(zeroCost.result.isError, true);
  assert.equal(zeroCost.calls.length, 1);
  assert.deepEqual(getJsonBody(zeroCost.calls[0]), { internal_cost: 0 });
});

test('update_product description states partial PATCH semantics, paired delivery bounds, and USD dollars internal_cost', async () => {
  const { client, close } = await connectInMemoryClient(createPresscartMcpServer({}));
  try {
    const { tools } = await client.listTools();
    const tool = tools.find(entry => entry.name === 'update_product');
    assert.ok(tool);
    const description = tool.description ?? '';
    assert.match(description, /PATCH/);
    assert.match(description, /only the fields you want to change/i);
    assert.match(description, /min_delivery_days and max_delivery_days together/i);
    assert.match(description, /internal_cost/);
    assert.match(description, /USD dollars/);

    const props = (tool.inputSchema as { properties?: Record<string, { description?: string }> })
      .properties;
    assert.match(props?.min_delivery_days?.description ?? '', /max_delivery_days together/i);
    assert.match(props?.max_delivery_days?.description ?? '', /min_delivery_days together/i);
  } finally {
    await close();
  }
});

test('update_outlet handles editorial_requirements object, null, omission, and strict validation', async () => {
  const withRules = await callTool('update_outlet', {
    ...baseOutletPayload,
    editorial_requirements: {
      version: 1,
      prohibited_topics: ['Gambling', 'Unverified health claims'],
    },
  });
  assert.notEqual(withRules.result.isError, true);
  assert.equal(withRules.calls[0]?.method, 'PUT');
  assert.equal(withRules.calls[0]?.url.pathname, `/teams/${TEAM_SLUG}/outlets/${OUTLET_ID}`);
  assert.deepEqual(getJsonBody(withRules.calls[0]).editorial_requirements, {
    version: 1,
    prohibited_topics: ['Gambling', 'Unverified health claims'],
  });

  const cleared = await callTool('update_outlet', {
    ...baseOutletPayload,
    editorial_requirements: null,
  });
  assert.notEqual(cleared.result.isError, true);
  assert.equal(Object.hasOwn(getJsonBody(cleared.calls[0]), 'editorial_requirements'), true);
  assert.equal(getJsonBody(cleared.calls[0]).editorial_requirements, null);

  const omitted = await callTool('update_outlet', baseOutletPayload);
  assert.notEqual(omitted.result.isError, true);
  assert.equal(Object.hasOwn(getJsonBody(omitted.calls[0]), 'editorial_requirements'), false);

  const invalid = await callTool('update_outlet', {
    ...baseOutletPayload,
    editorial_requirements: {
      version: 1,
      prohibited_topics: ['Gambling'],
      unexpected_field: true,
    },
  });
  assert.equal(invalid.result.isError, true);
  assert.equal(invalid.calls.length, 0);
});

test('update_outlet description warns that PUT replaces tags and documents editorial_requirements', async () => {
  const description = await getToolDescription('update_outlet');
  assert.match(description, /PUT replaces tags if omitted/i);
  assert.match(description, /editorial_requirements/);
  assert.match(description, /null to clear/i);
});

test('update_outlet_niche sends only acceptance and notes (including null) and sanitizes sensitive response fields', async () => {
  const validCases: Array<{
    niche: string;
    acceptance: 'YES' | 'MAYBE' | 'NO' | null;
    notes: string | null;
    expectedNotes: string | null;
  }> = [
    {
      niche: 'CRYPTO',
      acceptance: 'YES',
      notes: '  Must disclose sponsored crypto content  ',
      expectedNotes: 'Must disclose sponsored crypto content',
    },
    {
      niche: 'GRAY_AREA_SERVICES',
      acceptance: 'MAYBE',
      notes: 'Requires editorial pre-approval',
      expectedNotes: 'Requires editorial pre-approval',
    },
    {
      niche: 'GAMBLING',
      acceptance: 'NO',
      notes: null,
      expectedNotes: null,
    },
    {
      niche: 'CBD',
      acceptance: null,
      notes: null,
      expectedNotes: null,
    },
  ];

  for (const testCase of validCases) {
    const { result, calls } = await callTool(
      'update_outlet_niche',
      {
        team_slug: TEAM_SLUG,
        outlet_id: OUTLET_ID,
        niche: testCase.niche,
        acceptance: testCase.acceptance,
        notes: testCase.notes,
      },
      () =>
        jsonResponse({
          id: '8a1f3d20-4c5e-4b7a-9e12-34567890abcd',
          niche: testCase.niche,
          acceptance: testCase.acceptance,
          notes: testCase.expectedNotes,
          stripe_price_id: 'price_secret_123',
        })
    );

    assert.notEqual(result.isError, true, testCase.niche);
    assert.equal(calls.length, 1, testCase.niche);
    assert.equal(calls[0]?.method, 'PATCH', testCase.niche);
    assert.equal(
      calls[0]?.url.pathname,
      `/teams/${TEAM_SLUG}/outlets/${OUTLET_ID}/niches/${testCase.niche}`,
      testCase.niche
    );

    const body = getJsonBody(calls[0]);
    assert.deepEqual(
      body,
      {
        acceptance: testCase.acceptance,
        notes: testCase.expectedNotes,
      },
      testCase.niche
    );
    assert.equal('offered' in body, false, testCase.niche);
    assert.equal(result.structuredContent?.acceptance, testCase.acceptance, testCase.niche);
    assert.equal(result.structuredContent?.notes, testCase.expectedNotes, testCase.niche);
    assert.doesNotMatch(readTextContent(result), /price_secret_123/, testCase.niche);
  }
});

test('update_outlet_niche omits offered from its schema, documents informational-only rules, and never forwards offered', async () => {
  const { client, close } = await connectInMemoryClient(createPresscartMcpServer({}));
  try {
    const { tools } = await client.listTools();
    const tool = tools.find(entry => entry.name === 'update_outlet_niche');
    assert.ok(tool);
    assert.equal(tool.title, 'Update Outlet Niche Topic Restriction');

    const description = tool.description ?? '';
    assert.match(description, /informational editorial topic restriction/i);
    assert.match(description, /cannot offer paid niche add-ons or change pricing via MCP/i);
    assert.match(description, /NO or null/i);
    assert.match(description, /offered:\s*false/i);
    assert.match(description, /repricing.*unpaid orders/i);

    const schema = tool.inputSchema as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    const props = schema.properties ?? {};
    assert.equal('offered' in tool.inputSchema, false);
    assert.equal('offered' in props, false);
    assert.deepEqual(
      Object.keys(props).sort(),
      ['acceptance', 'niche', 'notes', 'outlet_id', 'team_slug']
    );
    assert.deepEqual(
      [...(schema.required ?? [])].sort(),
      ['acceptance', 'niche', 'notes', 'outlet_id', 'team_slug']
    );
  } finally {
    await close();
  }

  const withExtraOffered = await callTool('update_outlet_niche', {
    team_slug: TEAM_SLUG,
    outlet_id: OUTLET_ID,
    niche: 'CRYPTO',
    acceptance: 'YES',
    notes: 'Editorial disclosure required',
    offered: true,
  });
  assert.notEqual(withExtraOffered.result.isError, true);
  assert.equal(withExtraOffered.calls.length, 1);
  const body = getJsonBody(withExtraOffered.calls[0]);
  assert.deepEqual(body, {
    acceptance: 'YES',
    notes: 'Editorial disclosure required',
  });
  assert.equal('offered' in body, false);

  const offeredOnly = await callTool('update_outlet_niche', {
    team_slug: TEAM_SLUG,
    outlet_id: OUTLET_ID,
    niche: 'CRYPTO',
    offered: true,
  });
  assert.equal(offeredOnly.result.isError, true);
  assert.equal(offeredOnly.calls.length, 0);
});

test('update_outlet_niche rejects incomplete, empty/whitespace, and null-byte payloads before calling API', async () => {
  const invalidPayloads: Array<Record<string, unknown>> = [
    {},
    { acceptance: 'YES' },
    { notes: 'Editor review needed' },
    { offered: false, acceptance: 'NO' },
    { offered: false, notes: null },
    { acceptance: 'YES', notes: '' },
    { acceptance: 'YES', notes: '   \t\n  ' },
    { acceptance: 'YES', notes: 'Bad\u0000note' },
  ];

  for (const extra of invalidPayloads) {
    const { result, calls } = await callTool('update_outlet_niche', {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      niche: 'CRYPTO',
      ...extra,
    });
    assert.equal(result.isError, true, JSON.stringify(extra));
    assert.equal(calls.length, 0, JSON.stringify(extra));
  }
});

test('get_publisher_onboarding_status reports an unsigned publisher with agreement_page_url and strips PII', async () => {
  const { result, calls } = await callTool(
    'get_publisher_onboarding_status',
    { team_slug: TEAM_SLUG },
    call => {
      if (call.url.pathname === `/teams/slug/${TEAM_SLUG}`) {
        return jsonResponse({
          id: TEAM_ID,
          slug: TEAM_SLUG,
          name: 'Acme Media',
          is_publisher: true,
          applied_at: '2026-09-01T10:00:00.000Z',
          agreement_signed_at: null,
          publisher_pending_outlet_cap: 5,
          billing_email: 'billing@acme.example',
          stripe_customer_id: 'cus_secret_123',
        });
      }
      if (call.url.pathname === '/agreements/publisher_agreement') {
        return jsonResponse(unsignedAgreement);
      }
      if (call.url.pathname === `/teams/${TEAM_SLUG}/outlets/stats`) {
        return jsonResponse({
          total_records: 0,
          status_counts: { DRAFT: 0, ACTIVE: 0, PENDING_REVIEW: 0 },
        });
      }
      return jsonResponse({ message: 'unexpected' }, 404);
    }
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[0]?.url.pathname, `/teams/slug/${TEAM_SLUG}`);
  assert.equal(result.structuredContent?.is_publisher, true);
  assert.equal(result.structuredContent?.application_status, 'approved');
  assert.equal(result.structuredContent?.publisher_pending_outlet_cap, 5);
  assert.deepEqual(result.structuredContent?.incomplete_checks, []);

  const agreement = result.structuredContent?.agreement as Record<string, unknown>;
  assert.equal(agreement.is_accepted, false);
  assert.equal(agreement.status, 'unsigned');
  assert.equal(agreement.signature_check, 'complete');
  assert.equal(agreement.agreement_page_url, 'https://app.presscart.test/publisher/settings');
  assert.match(String(result.structuredContent?.next_step), /agreement_page_url/);

  const text = readTextContent(result);
  assert.doesNotMatch(text, /billing@acme\.example/);
  assert.doesNotMatch(text, /cus_secret_123/);
});

test('get_publisher_onboarding_status reports a signed publisher with active outlets as ready', async () => {
  const { result, calls } = await callTool(
    'get_publisher_onboarding_status',
    { team_slug: TEAM_SLUG },
    call => {
      if (call.url.pathname === `/teams/slug/${TEAM_SLUG}`) {
        return jsonResponse({
          id: TEAM_ID,
          slug: TEAM_SLUG,
          name: 'Acme Media',
          is_publisher: true,
          applied_at: '2026-09-01T10:00:00.000Z',
          agreement_signed_at: '2026-09-10T12:00:00.000Z',
          publisher_pending_outlet_cap: 10,
        });
      }
      if (call.url.pathname === '/agreements/publisher_agreement') {
        return jsonResponse(unsignedAgreement);
      }
      if (call.url.pathname === `/teams/${TEAM_SLUG}/outlets/stats`) {
        return jsonResponse({
          total_records: 2,
          status_counts: { ACTIVE: 2, DRAFT: 0, PENDING_REVIEW: 0 },
        });
      }
      return jsonResponse({ message: 'unexpected' }, 404);
    }
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 3);
  const agreement = result.structuredContent?.agreement as Record<string, unknown>;
  assert.equal(agreement.is_accepted, true);
  assert.equal(agreement.status, 'accepted');
  assert.equal(agreement.signed_via, 'recorded_by_presscart');
  assert.equal(agreement.signed_at, '2026-09-10T12:00:00.000Z');
  assert.deepEqual(result.structuredContent?.outlets, {
    total_records: 2,
    status_counts: { ACTIVE: 2, DRAFT: 0, PENDING_REVIEW: 0 },
  });
  assert.deepEqual(result.structuredContent?.incomplete_checks, []);
  assert.match(String(result.structuredContent?.next_step), /complete and outlets are live/i);
});

test('get_publisher_onboarding_status reports incomplete_checks on parallel failures without false unsigned or zero-outlet claims', async () => {
  const { result } = await callTool(
    'get_publisher_onboarding_status',
    { team_slug: TEAM_SLUG },
    call => {
      if (call.url.pathname === `/teams/slug/${TEAM_SLUG}`) {
        return jsonResponse({
          id: TEAM_ID,
          slug: TEAM_SLUG,
          name: 'Acme Media',
          is_publisher: true,
          applied_at: null,
          agreement_signed_at: null,
          publisher_pending_outlet_cap: 5,
        });
      }
      return jsonResponse({ message: 'internal boom secret' }, 500);
    }
  );

  assert.notEqual(result.isError, true);
  assert.deepEqual(result.structuredContent?.incomplete_checks, [
    'publisher_agreement',
    'outlet_stats',
  ]);
  assert.equal(result.structuredContent?.outlets, null);

  const agreement = result.structuredContent?.agreement as Record<string, unknown>;
  assert.equal(agreement.is_accepted, null);
  assert.equal(agreement.status, 'unknown');
  assert.equal(agreement.signature_check, 'incomplete');
  assert.match(String(result.structuredContent?.next_step), /could not be confirmed/i);
  assert.match(String(result.structuredContent?.next_step), /agreement_page_url/);
  assert.doesNotMatch(readTextContent(result), /internal boom secret/);
});

test('get_publisher_onboarding_status skips outlet stats for a non-publisher team', async () => {
  const { result, calls } = await callTool(
    'get_publisher_onboarding_status',
    { team_slug: TEAM_SLUG },
    call => {
      if (call.url.pathname === `/teams/slug/${TEAM_SLUG}`) {
        return jsonResponse({
          id: TEAM_ID,
          slug: TEAM_SLUG,
          name: 'Buyer Agency',
          is_publisher: false,
          applied_at: null,
          agreement_signed_at: null,
          publisher_pending_outlet_cap: null,
        });
      }
      if (call.url.pathname === '/agreements/publisher_agreement') {
        return jsonResponse(unsignedAgreement);
      }
      return jsonResponse({ message: 'should not be called' }, 500);
    }
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 2);
  assert.equal(
    calls.some(call => call.url.pathname.endsWith('/outlets/stats')),
    false
  );
  assert.equal(result.structuredContent?.is_publisher, false);
  assert.equal(result.structuredContent?.application_status, 'not_applied');
  assert.equal(result.structuredContent?.outlets, null);
  assert.deepEqual(result.structuredContent?.incomplete_checks, []);
  assert.match(String(result.structuredContent?.next_step), /not a publisher yet/i);
});

test('get_publisher_onboarding_status reports pending application, zero outlets, and outlet-stats-only failures accurately', async () => {
  const pendingApp = await callTool(
    'get_publisher_onboarding_status',
    { team_slug: TEAM_SLUG },
    call =>
      call.url.pathname === `/teams/slug/${TEAM_SLUG}`
        ? jsonResponse({
            id: TEAM_ID,
            slug: TEAM_SLUG,
            name: 'Pending Pub',
            is_publisher: false,
            applied_at: '2026-10-01T00:00:00.000Z',
            agreement_signed_at: null,
            publisher_pending_outlet_cap: null,
          })
        : jsonResponse(unsignedAgreement)
  );
  assert.notEqual(pendingApp.result.isError, true);
  assert.equal(pendingApp.result.structuredContent?.application_status, 'pending');
  assert.match(String(pendingApp.result.structuredContent?.next_step), /awaiting Presscart review/i);

  const signedZeroOutlets = await callTool(
    'get_publisher_onboarding_status',
    { team_slug: TEAM_SLUG },
    call => {
      if (call.url.pathname === `/teams/slug/${TEAM_SLUG}`) {
        return jsonResponse({
          id: TEAM_ID,
          slug: TEAM_SLUG,
          name: 'New Pub',
          is_publisher: true,
          applied_at: '2026-10-01T00:00:00.000Z',
          agreement_signed_at: null,
          publisher_pending_outlet_cap: 5,
        });
      }
      if (call.url.pathname === '/agreements/publisher_agreement') {
        return jsonResponse({
          template: agreementTemplate,
          acceptance: { accepted_at: '2026-10-02T00:00:00.000Z' },
          is_accepted: true,
        });
      }
      return jsonResponse({
        total_records: 0,
        status_counts: { DRAFT: 0, ACTIVE: 0, PENDING_REVIEW: 0 },
      });
    }
  );
  assert.notEqual(signedZeroOutlets.result.isError, true);
  assert.deepEqual(signedZeroOutlets.result.structuredContent?.incomplete_checks, []);
  assert.match(
    String(signedZeroOutlets.result.structuredContent?.next_step),
    /create_outlet[\s\S]*create_outlet_channel[\s\S]*create_product/
  );

  const statsFailedOnly = await callTool(
    'get_publisher_onboarding_status',
    { team_slug: TEAM_SLUG },
    call => {
      if (call.url.pathname === `/teams/slug/${TEAM_SLUG}`) {
        return jsonResponse({
          id: TEAM_ID,
          slug: TEAM_SLUG,
          name: 'Signed Pub',
          is_publisher: true,
          applied_at: null,
          agreement_signed_at: '2026-10-02T00:00:00.000Z',
          publisher_pending_outlet_cap: 5,
        });
      }
      if (call.url.pathname === '/agreements/publisher_agreement') {
        return jsonResponse(unsignedAgreement);
      }
      return jsonResponse({ message: 'stats unavailable' }, 503);
    }
  );
  assert.notEqual(statsFailedOnly.result.isError, true);
  assert.deepEqual(statsFailedOnly.result.structuredContent?.incomplete_checks, ['outlet_stats']);
  assert.equal(statsFailedOnly.result.structuredContent?.outlets, null);
  assert.match(
    String(statsFailedOnly.result.structuredContent?.next_step),
    /outlet statistics could not be loaded/i
  );
});

test('update_product accepts schemeless example_links while rejecting empty or whitespace URLs locally', async () => {
  for (const invalidUrl of ['', '   ']) {
    const { result, calls } = await callTool('update_product', {
      team_slug: TEAM_SLUG,
      product_id: PRODUCT_ID,
      example_links: [{ url: invalidUrl }],
    });

    assert.equal(result.isError, true, JSON.stringify(invalidUrl));
    assert.equal(calls.length, 0, JSON.stringify(invalidUrl));
  }

  const { result, calls } = await callTool(
    'update_product',
    {
      team_slug: TEAM_SLUG,
      product_id: PRODUCT_ID,
      example_links: [
        { id: 'link-1', url: '  example.com/article  ' },
        { url: 'example.com/feature' },
      ],
    },
    () => jsonResponse({ id: PRODUCT_ID })
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'PATCH');
  assert.deepEqual(getJsonBody(calls[0]), {
    example_links: [
      { id: 'link-1', url: 'example.com/article' },
      { url: 'example.com/feature' },
    ],
  });
});

test('update_product rejects one-sided numeric delivery bounds locally while allowing paired, null, and omitted combinations', async () => {
  for (const invalidArgs of [
    { min_delivery_days: 5 },
    { max_delivery_days: 3 },
    { name: 'Updated', min_delivery_days: 0 },
    { name: 'Updated', max_delivery_days: 0 },
  ]) {
    const { result, calls } = await callTool('update_product', {
      team_slug: TEAM_SLUG,
      product_id: PRODUCT_ID,
      ...invalidArgs,
    });
    assert.equal(result.isError, true, JSON.stringify(invalidArgs));
    assert.equal(calls.length, 0, JSON.stringify(invalidArgs));
    assert.match(
      readTextContent(result),
      /Provide both min_delivery_days and max_delivery_days together/i
    );
  }

  const validCases: Array<{ args: Record<string, unknown>; expectedBody: Record<string, unknown> }> = [
    {
      args: { min_delivery_days: 3, max_delivery_days: 5 },
      expectedBody: { min_delivery_days: 3, max_delivery_days: 5 },
    },
    {
      args: { min_delivery_days: null },
      expectedBody: { min_delivery_days: null },
    },
    {
      args: { max_delivery_days: null },
      expectedBody: { max_delivery_days: null },
    },
    {
      args: { min_delivery_days: null, max_delivery_days: null },
      expectedBody: { min_delivery_days: null, max_delivery_days: null },
    },
    {
      args: { min_delivery_days: 3, max_delivery_days: null },
      expectedBody: { min_delivery_days: 3, max_delivery_days: null },
    },
    {
      args: { min_delivery_days: null, max_delivery_days: 5 },
      expectedBody: { min_delivery_days: null, max_delivery_days: 5 },
    },
    {
      args: { name: 'Name Only Update' },
      expectedBody: { name: 'Name Only Update' },
    },
  ];

  for (const testCase of validCases) {
    const { result, calls } = await callTool('update_product', {
      team_slug: TEAM_SLUG,
      product_id: PRODUCT_ID,
      ...testCase.args,
    });
    assert.notEqual(result.isError, true, JSON.stringify(testCase.args));
    assert.equal(calls.length, 1, JSON.stringify(testCase.args));
    assert.equal(calls[0]?.method, 'PATCH');
    assert.deepEqual(getJsonBody(calls[0]), testCase.expectedBody);
  }
});

test('get_publisher_onboarding_status returns explicit unknown agreement state when agreement lookup fails', async () => {
  const { result } = await callTool(
    'get_publisher_onboarding_status',
    { team_slug: TEAM_SLUG },
    call => {
      if (call.url.pathname === `/teams/slug/${TEAM_SLUG}`) {
        return jsonResponse({
          id: TEAM_ID,
          slug: TEAM_SLUG,
          name: 'Acme Media',
          is_publisher: true,
          applied_at: '2026-09-01T10:00:00.000Z',
          agreement_signed_at: null,
          publisher_pending_outlet_cap: 5,
        });
      }
      if (call.url.pathname === '/agreements/publisher_agreement') {
        return jsonResponse({ message: 'agreement service down' }, 503);
      }
      return jsonResponse({ total_records: 0, status_counts: { DRAFT: 0 } });
    }
  );

  assert.notEqual(result.isError, true);
  assert.deepEqual(result.structuredContent?.incomplete_checks, ['publisher_agreement']);
  const agreement = result.structuredContent?.agreement as Record<string, unknown>;
  assert.equal(agreement.is_accepted, null);
  assert.equal(agreement.status, 'unknown');
  assert.equal(agreement.signature_check, 'incomplete');
  assert.match(String(result.structuredContent?.next_step), /could not be confirmed/i);
  assert.doesNotMatch(String(result.structuredContent?.next_step), /ask the publisher to read and sign/i);
});

test('agreement tools treat a 200 payload missing boolean is_accepted as incomplete and never confirmed unsigned', async () => {
  const malformedPayload = { template: { name: 'Publisher Agreement' } };

  const onboarding = await callTool(
    'get_publisher_onboarding_status',
    { team_slug: TEAM_SLUG },
    call => {
      if (call.url.pathname === `/teams/slug/${TEAM_SLUG}`) {
        return jsonResponse({
          id: TEAM_ID,
          slug: TEAM_SLUG,
          name: 'Acme Media',
          is_publisher: true,
          applied_at: '2026-09-01T10:00:00.000Z',
          agreement_signed_at: null,
          publisher_pending_outlet_cap: 5,
        });
      }
      if (call.url.pathname === '/agreements/publisher_agreement') {
        return jsonResponse(malformedPayload);
      }
      return jsonResponse({ total_records: 0, status_counts: { DRAFT: 0 } });
    }
  );

  assert.notEqual(onboarding.result.isError, true);
  assert.deepEqual(onboarding.result.structuredContent?.incomplete_checks, ['publisher_agreement']);
  const onboardingAgreement = onboarding.result.structuredContent?.agreement as Record<string, unknown>;
  assert.equal(onboardingAgreement.is_accepted, null);
  assert.equal(onboardingAgreement.status, 'unknown');
  assert.equal(onboardingAgreement.signature_check, 'incomplete');
  assert.match(String(onboardingAgreement.next_step), /could not be checked/i);
  assert.match(String(onboarding.result.structuredContent?.next_step), /could not be confirmed/i);
  assert.doesNotMatch(
    String(onboarding.result.structuredContent?.next_step),
    /ask the publisher to read and sign/i
  );

  const directUnsignedTeam = await callTool(
    'get_publisher_agreement_status',
    { team_id: TEAM_ID },
    call =>
      call.url.pathname === `/teams/${TEAM_ID}`
        ? jsonResponse({ id: TEAM_ID, agreement_signed_at: null })
        : jsonResponse(malformedPayload)
  );

  assert.notEqual(directUnsignedTeam.result.isError, true);
  assert.equal(directUnsignedTeam.result.structuredContent?.is_accepted, null);
  assert.equal(directUnsignedTeam.result.structuredContent?.status, 'unknown');
  assert.equal(directUnsignedTeam.result.structuredContent?.signature_check, 'incomplete');
  assert.match(String(directUnsignedTeam.result.structuredContent?.next_step), /could not be checked/i);
  assert.doesNotMatch(
    String(directUnsignedTeam.result.structuredContent?.next_step),
    /ask the publisher to read and sign/i
  );

  const directStaffSignedTeam = await callTool(
    'get_publisher_agreement_status',
    { team_id: TEAM_ID },
    call =>
      call.url.pathname === `/teams/${TEAM_ID}`
        ? jsonResponse({ id: TEAM_ID, agreement_signed_at: '2026-09-15T12:00:00.000Z' })
        : jsonResponse(malformedPayload)
  );

  assert.notEqual(directStaffSignedTeam.result.isError, true);
  assert.equal(directStaffSignedTeam.result.structuredContent?.is_accepted, true);
  assert.equal(directStaffSignedTeam.result.structuredContent?.status, 'accepted');
  assert.equal(directStaffSignedTeam.result.structuredContent?.signed_via, 'recorded_by_presscart');
  assert.equal(directStaffSignedTeam.result.structuredContent?.signature_check, 'complete');
});

test('get_publisher_onboarding_status requires explicit null or valid ISO agreement_signed_at to confirm unsigned', async () => {
  const incompleteTeamCases: Array<{ label: string; teamPatch: Record<string, unknown> }> = [
    { label: 'missing agreement_signed_at key', teamPatch: {} },
    { label: 'malformed string not-a-date', teamPatch: { agreement_signed_at: 'not-a-date' } },
    { label: 'numeric value 123', teamPatch: { agreement_signed_at: 123 } },
    { label: 'boolean false', teamPatch: { agreement_signed_at: false } },
    { label: 'empty string', teamPatch: { agreement_signed_at: '' } },
  ];

  for (const testCase of incompleteTeamCases) {
    const { result } = await callTool(
      'get_publisher_onboarding_status',
      { team_slug: TEAM_SLUG },
      call => {
        if (call.url.pathname === `/teams/slug/${TEAM_SLUG}`) {
          return jsonResponse({
            id: TEAM_ID,
            slug: TEAM_SLUG,
            name: 'Acme Media',
            is_publisher: true,
            applied_at: '2026-09-01T10:00:00.000Z',
            publisher_pending_outlet_cap: 5,
            ...testCase.teamPatch,
          });
        }
        if (call.url.pathname === '/agreements/publisher_agreement') {
          return jsonResponse(unsignedAgreement);
        }
        return jsonResponse({ total_records: 0, status_counts: { DRAFT: 0 } });
      }
    );

    assert.notEqual(result.isError, true, testCase.label);
    assert.deepEqual(
      result.structuredContent?.incomplete_checks,
      ['team_agreement_signature'],
      testCase.label
    );
    const agreement = result.structuredContent?.agreement as Record<string, unknown>;
    assert.equal(agreement.signature_check, 'incomplete', testCase.label);
    assert.equal(agreement.is_accepted, null, testCase.label);
    assert.equal(agreement.status, 'unknown', testCase.label);
    assert.match(String(result.structuredContent?.next_step), /could not be confirmed/i, testCase.label);
  }

  // Click-through acceptance succeeds without marking team_agreement_signature incomplete even if agreement_signed_at is missing.
  const acceptedInApp = await callTool(
    'get_publisher_onboarding_status',
    { team_slug: TEAM_SLUG },
    call => {
      if (call.url.pathname === `/teams/slug/${TEAM_SLUG}`) {
        return jsonResponse({
          id: TEAM_ID,
          slug: TEAM_SLUG,
          name: 'Acme Media',
          is_publisher: true,
          applied_at: '2026-09-01T10:00:00.000Z',
          publisher_pending_outlet_cap: 5,
        });
      }
      if (call.url.pathname === '/agreements/publisher_agreement') {
        return jsonResponse({
          template: agreementTemplate,
          acceptance: { accepted_at: '2026-10-02T00:00:00.000Z' },
          is_accepted: true,
        });
      }
      return jsonResponse({ total_records: 0, status_counts: { DRAFT: 0 } });
    }
  );
  assert.notEqual(acceptedInApp.result.isError, true);
  assert.deepEqual(acceptedInApp.result.structuredContent?.incomplete_checks, []);
  const acceptedAgreement = acceptedInApp.result.structuredContent?.agreement as Record<string, unknown>;
  assert.equal(acceptedAgreement.signature_check, 'complete');
  assert.equal(acceptedAgreement.is_accepted, true);
  assert.equal(acceptedAgreement.status, 'accepted');

  // Explicit null agreement_signed_at confirms unsigned.
  const explicitNull = await callTool(
    'get_publisher_onboarding_status',
    { team_slug: TEAM_SLUG },
    call => {
      if (call.url.pathname === `/teams/slug/${TEAM_SLUG}`) {
        return jsonResponse({
          id: TEAM_ID,
          slug: TEAM_SLUG,
          name: 'Acme Media',
          is_publisher: true,
          applied_at: '2026-09-01T10:00:00.000Z',
          agreement_signed_at: null,
          publisher_pending_outlet_cap: 5,
        });
      }
      if (call.url.pathname === '/agreements/publisher_agreement') {
        return jsonResponse(unsignedAgreement);
      }
      return jsonResponse({ total_records: 0, status_counts: { DRAFT: 0 } });
    }
  );
  assert.notEqual(explicitNull.result.isError, true);
  assert.deepEqual(explicitNull.result.structuredContent?.incomplete_checks, []);
  const unsigned = explicitNull.result.structuredContent?.agreement as Record<string, unknown>;
  assert.equal(unsigned.signature_check, 'complete');
  assert.equal(unsigned.is_accepted, false);
  assert.equal(unsigned.status, 'unsigned');
});

test('get_publisher_onboarding_status does not mark onboarding complete when an active publisher still has PENDING_AGREEMENT outlets', async () => {
  const { result } = await callTool(
    'get_publisher_onboarding_status',
    { team_slug: TEAM_SLUG },
    call => {
      if (call.url.pathname === `/teams/slug/${TEAM_SLUG}`) {
        return jsonResponse({
          id: TEAM_ID,
          slug: TEAM_SLUG,
          name: 'Acme Media',
          is_publisher: true,
          applied_at: '2026-09-01T10:00:00.000Z',
          agreement_signed_at: '2026-09-10T12:00:00.000Z',
          publisher_pending_outlet_cap: 10,
        });
      }
      if (call.url.pathname === '/agreements/publisher_agreement') {
        return jsonResponse(unsignedAgreement);
      }
      if (call.url.pathname === `/teams/${TEAM_SLUG}/outlets/stats`) {
        return jsonResponse({
          total_records: 2,
          status_counts: {
            ACTIVE: 1,
            PENDING_AGREEMENT: 1,
            DRAFT: 0,
            PENDING_REVIEW: 0,
            PENDING_VERIFICATION: 0,
          },
        });
      }
      return jsonResponse({ message: 'unexpected' }, 404);
    }
  );

  assert.notEqual(result.isError, true);
  const nextStep = String(result.structuredContent?.next_step);
  assert.match(nextStep, /active with live outlets/i);
  assert.match(nextStep, /remaining draft or pending outlets/i);
  assert.doesNotMatch(nextStep, /onboarding is complete/i);
});

test('get_outlet_publishing_schedule reads configured and unconfigured schedules from the publisher route', async () => {
  const configured = {
    hold_ability: 'set_time',
    time_zone: 'America/New_York',
    weekly_days_off: [0, 6],
    dates_off: ['2026-12-25'],
  };
  const { result, calls } = await callTool(
    'get_outlet_publishing_schedule',
    { team_slug: TEAM_SLUG, outlet_id: OUTLET_ID },
    () => jsonResponse({ ...configured, stripe_account_id: 'acct_secret_123' })
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(
    calls[0]?.url.pathname,
    `/teams/${TEAM_SLUG}/outlets/${OUTLET_ID}/publishing-schedule`
  );
  assert.deepEqual(result.structuredContent, configured);
  assert.doesNotMatch(readTextContent(result), /acct_secret_123/);

  const unconfigured = {
    hold_ability: null,
    time_zone: null,
    weekly_days_off: [],
    dates_off: [],
  };
  const emptyRes = await callTool(
    'get_outlet_publishing_schedule',
    { team_slug: TEAM_SLUG, outlet_id: OUTLET_ID },
    () => jsonResponse(unconfigured)
  );
  assert.notEqual(emptyRes.result.isError, true);
  assert.deepEqual(emptyRes.result.structuredContent, unconfigured);
});

test('update_outlet_publishing_schedule sends PUT with deduplicated/sorted fields and normalizes cannot_hold time_zone to null', async () => {
  const { result, calls } = await callTool(
    'update_outlet_publishing_schedule',
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: 'set_time',
      time_zone: 'America/New_York',
      weekly_days_off: [6, 0, 6],
      dates_off: ['2026-12-25', '2026-07-04', '2026-12-25'],
    },
    call => jsonResponse(getJsonBody(call))
  );

  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'PUT');
  assert.equal(
    calls[0]?.url.pathname,
    `/teams/${TEAM_SLUG}/outlets/${OUTLET_ID}/publishing-schedule`
  );
  assert.deepEqual(getJsonBody(calls[0]), {
    hold_ability: 'set_time',
    time_zone: 'America/New_York',
    weekly_days_off: [0, 6],
    dates_off: ['2026-07-04', '2026-12-25'],
  });
  assert.deepEqual(result.structuredContent, {
    hold_ability: 'set_time',
    time_zone: 'America/New_York',
    weekly_days_off: [0, 6],
    dates_off: ['2026-07-04', '2026-12-25'],
  });

  const cannotHold = await callTool(
    'update_outlet_publishing_schedule',
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: 'cannot_hold',
      time_zone: 'America/New_York',
      weekly_days_off: [0],
      dates_off: [],
    },
    call => jsonResponse(getJsonBody(call))
  );
  assert.notEqual(cannotHold.result.isError, true);
  assert.deepEqual(getJsonBody(cannotHold.calls[0]), {
    hold_ability: 'cannot_hold',
    time_zone: null,
    weekly_days_off: [0],
    dates_off: [],
  });

  const cannotHoldArbitraryTz = await callTool(
    'update_outlet_publishing_schedule',
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: 'cannot_hold',
      time_zone: 'EST',
      weekly_days_off: [],
      dates_off: [],
    },
    call => jsonResponse(getJsonBody(call))
  );
  assert.notEqual(cannotHoldArbitraryTz.result.isError, true);
  assert.deepEqual(getJsonBody(cannotHoldArbitraryTz.calls[0]), {
    hold_ability: 'cannot_hold',
    time_zone: null,
    weekly_days_off: [],
    dates_off: [],
  });

  // 366 distinct dates + a duplicate (367 total items) deduplicate to 366 on the wire.
  const distinct366: string[] = [];
  const cursor = new Date(Date.UTC(2028, 0, 1));
  for (let i = 0; i < 366; i += 1) {
    distinct366.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  const deduplicatedMax = await callTool(
    'update_outlet_publishing_schedule',
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: 'day_only',
      time_zone: 'UTC',
      weekly_days_off: [],
      dates_off: [...distinct366, distinct366[0]!],
    },
    call => jsonResponse(getJsonBody(call))
  );
  assert.notEqual(deduplicatedMax.result.isError, true);
  assert.deepEqual(getJsonBody(deduplicatedMax.calls[0]), {
    hold_ability: 'day_only',
    time_zone: 'UTC',
    weekly_days_off: [],
    dates_off: distinct366,
  });
});

test('update_outlet_publishing_schedule rejects invalid schedules before calling API', async () => {
  const tooManyDates: string[] = [];
  const d = new Date(Date.UTC(2028, 0, 1));
  for (let i = 0; i < 367; i += 1) {
    tooManyDates.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }

  const invalidPayloads: Array<Record<string, unknown>> = [
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: 'set_time',
      time_zone: null,
      weekly_days_off: [],
      dates_off: [],
    },
    ...(['EST', 'GMT', 'US/Eastern', 'america/new_york', 'Invalid/Zone'] as const).map(
      time_zone => ({
        team_slug: TEAM_SLUG,
        outlet_id: OUTLET_ID,
        hold_ability: 'day_only',
        time_zone,
        weekly_days_off: [],
        dates_off: [],
      })
    ),
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: 'set_time',
      time_zone: 'EST',
      weekly_days_off: [],
      dates_off: [],
    },
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: null,
      time_zone: 'US/Eastern',
      weekly_days_off: [],
      dates_off: [],
    },
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: 'day_only',
      time_zone: null,
      weekly_days_off: [0, 1, 2, 3, 4, 5, 6],
      dates_off: [],
    },
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: 'day_only',
      time_zone: null,
      weekly_days_off: [-1],
      dates_off: [],
    },
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: 'day_only',
      time_zone: null,
      weekly_days_off: [7],
      dates_off: [],
    },
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: 'day_only',
      time_zone: null,
      weekly_days_off: [],
      dates_off: ['2027-02-31'],
    },
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: 'day_only',
      time_zone: null,
      weekly_days_off: [],
      dates_off: ['0050-01-15'],
    },
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: 'day_only',
      time_zone: null,
      weekly_days_off: [],
      dates_off: tooManyDates,
    },
    {
      team_slug: TEAM_SLUG,
      outlet_id: 'not-a-uuid',
      hold_ability: 'day_only',
      time_zone: null,
      weekly_days_off: [],
      dates_off: [],
    },
    {
      team_slug: TEAM_SLUG,
      outlet_id: OUTLET_ID,
      hold_ability: 'day_only',
      time_zone: 'America/New_York\u0000',
      weekly_days_off: [],
      dates_off: [],
    },
  ];

  for (const args of invalidPayloads) {
    const { result, calls } = await callTool('update_outlet_publishing_schedule', args);
    assert.equal(result.isError, true, JSON.stringify(args).slice(0, 120));
    assert.match(readTextContent(result), /Input validation error/, JSON.stringify(args).slice(0, 120));
    assert.equal(calls.length, 0, JSON.stringify(args).slice(0, 120));
  }
});

test('buyer-only mode (hasPublisherTeam=false) omits both outlet publishing schedule tools while publisher mode exposes them', async () => {
  const buyerConn = await connectInMemoryClient(createPresscartMcpServer({ hasPublisherTeam: false }));
  const publisherConn = await connectInMemoryClient(createPresscartMcpServer({ hasPublisherTeam: true }));
  try {
    const buyerNames = new Set((await buyerConn.client.listTools()).tools.map(t => t.name));
    const publisherNames = new Set((await publisherConn.client.listTools()).tools.map(t => t.name));

    for (const toolName of [
      'get_outlet_publishing_schedule',
      'update_outlet_publishing_schedule',
    ]) {
      assert.equal(buyerNames.has(toolName), false, `buyer mode must omit ${toolName}`);
      assert.equal(publisherNames.has(toolName), true, `publisher mode must include ${toolName}`);
    }
  } finally {
    await buyerConn.close();
    await publisherConn.close();
  }
});
