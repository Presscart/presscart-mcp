import test from 'node:test';
import assert from 'node:assert/strict';

import { toTeamDetailsResponse } from './team-details.js';

test('returns only public team detail fields', () => {
  assert.deepEqual(
    toTeamDetailsResponse({
      id: 'team-1',
      slug: 'raintech',
      name: 'RainTech',
      type: 'AGENCY',
      billing_email: 'billing@example.com',
      contact_email: 'contact@example.com',
      user_id: 'user-1',
      is_publisher: true,
      pro_pricing_enabled: true,
    }),
    {
      name: 'RainTech',
      type: 'AGENCY',
      billing_email: 'billing@example.com',
      contact_email: 'contact@example.com',
    }
  );
});

const APP_URL_CONFIG = {
  presscartApiUrl: 'https://api.presscart.test',
  presscartAppUrl: 'https://app.presscart.test',
};

test('omits has_media_list_access when the API did not report a boolean', () => {
  for (const value of [undefined, null, 'true', 1]) {
    const details = toTeamDetailsResponse({ name: 'RainTech', has_media_list_access: value });
    assert.equal('has_media_list_access' in details, false, String(value));
    assert.equal('media_list_access_guidance' in details, false, String(value));
  }
});

test('preserves has_media_list_access: true without guidance', () => {
  assert.deepEqual(
    toTeamDetailsResponse(
      { name: 'RainTech', type: 'Agency', type_prefix: 'agency', has_media_list_access: true },
      APP_URL_CONFIG
    ),
    {
      name: 'RainTech',
      type: 'Agency',
      billing_email: undefined,
      contact_email: undefined,
      has_media_list_access: true,
    }
  );
});

test('tells an unsigned agency to have a human accept the media-list NDA in Presscart', () => {
  const details = toTeamDetailsResponse(
    { name: 'RainTech', type: 'Agency', type_prefix: 'agency', has_media_list_access: false },
    APP_URL_CONFIG
  );

  assert.equal(details.has_media_list_access, false);
  assert.equal(
    details.media_list_access_guidance,
    'This agency team does not currently have Presscart media list access, so marketplace listings are locked for MCP and API access (has_media_list_access is false). This usually means the media-list NDA has not been accepted yet. An agent cannot grant access or accept the NDA. Ask the user to sign in to Presscart (https://app.presscart.test), open the marketplace (https://app.presscart.test/marketplace) to accept the media-list NDA (or finish team setup / contact Presscart support if no NDA prompt appears), then retry.'
  );
});

test('falls back to the team type name when type_prefix is missing', () => {
  const details = toTeamDetailsResponse(
    { name: 'RainTech', type: ' AGENCY ', has_media_list_access: false },
    APP_URL_CONFIG
  );

  assert.match(String(details.media_list_access_guidance), /media-list NDA/);
});

test('tells unsigned business and individual buyer teams to accept the media-list NDA', () => {
  for (const [team, expectedLabel] of [
    [
      {
        name: 'Biz',
        slug: 'biz-co',
        type: 'Business',
        type_prefix: 'business',
        has_media_list_access: false,
      },
      'business',
    ],
    [
      {
        name: 'Indie',
        slug: 'indie-founder',
        type: 'Individual',
        type_prefix: 'individual',
        has_media_list_access: false,
      },
      'individual',
    ],
  ] as const) {
    const details = toTeamDetailsResponse(team, APP_URL_CONFIG);

    assert.equal(details.has_media_list_access, false);
    assert.match(String(details.media_list_access_guidance), new RegExp(`This ${expectedLabel} team`));
    assert.match(String(details.media_list_access_guidance), /media-list NDA/);
    assert.match(
      String(details.media_list_access_guidance),
      /https:\/\/app\.presscart\.test\/marketplace/
    );
  }
});

test('does not send an untyped or publisher team to the buyer NDA when it lacks media list access', () => {
  for (const team of [
    { name: 'Solo', type: null, type_prefix: null, has_media_list_access: false },
    { name: 'Pub', type: 'Publisher', type_prefix: 'publisher', has_media_list_access: false },
  ]) {
    const details = toTeamDetailsResponse(team, APP_URL_CONFIG);

    assert.equal(details.has_media_list_access, false);
    assert.match(String(details.media_list_access_guidance), /contact Presscart support/);
    assert.doesNotMatch(String(details.media_list_access_guidance), /NDA/);
  }
});

test('never exposes the internal entitlement inputs behind has_media_list_access', () => {
  const details = toTeamDetailsResponse(
    {
      name: 'RainTech',
      type_prefix: 'agency',
      can_access_paid_media_list: true,
      pro_pricing_enabled: true,
      agreement_signed_at: '2026-01-01T00:00:00.000Z',
      has_media_list_access: true,
    },
    APP_URL_CONFIG
  );

  assert.deepEqual(Object.keys(details).sort(), [
    'billing_email',
    'contact_email',
    'has_media_list_access',
    'name',
    'type',
  ]);
});
