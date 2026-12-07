import assert from 'node:assert/strict';
import test from 'node:test';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';
delete process.env.PRESSCART_APP_URL;

const {
  buildCampaignArticlePageUrl,
  buildPublisherArticlePageUrl,
  containsGoogleDocUrl,
  CONTROL_CHAR_PATTERN,
  getArticleLiveUrl,
  getPresscartAppUrl,
  omitInternalArticleUrls,
  parseSafeHttpUrl,
  redactGoogleDocUrls,
  safeBuildCampaignArticlePageUrl,
  safeBuildPublisherArticlePageUrl,
  stripArticleFileFields,
  walkPlainValue,
} = await import('./article-urls.js');
const { jsonResult } = await import('./tool-result.js');

test('buildPublisherArticlePageUrl encodes hostile segments and stays on the app origin', () => {
  for (const id of ['/evil.com', '//evil.com', '\\evil.com', '../admin', 'a?x=1#h', '%2e%2e']) {
    const built = buildPublisherArticlePageUrl(id);
    const parsed = new URL(built);
    assert.equal(parsed.origin, 'https://app.presscart.test');
    assert.equal(parsed.search, '');
    assert.equal(parsed.hash, '');
    assert.equal(parsed.pathname, `/publisher/articles/${encodeURIComponent(id)}`);
  }

  for (const invalid of ['', '.', '..', '...', '\uD800']) {
    assert.throws(() => buildPublisherArticlePageUrl(invalid), /Invalid article_id/);
  }
});

test('buildCampaignArticlePageUrl encodes raw hostile segments once and stays on the app origin', () => {
  for (const hostile of [
    '/evil.com',
    '//evil.com',
    '\\evil.com',
    '../settings',
    'a?x=1#h',
    '%2e',
    '%2e%2e',
    '%2E%2E',
    '.%2e',
  ]) {
    const built = buildCampaignArticlePageUrl({
      teamSlug: hostile,
      profileId: 'profile-1',
      campaignId: 'campaign-1',
      articleId: 'article-1',
    });
    const parsed = new URL(built);
    assert.equal(parsed.origin, 'https://app.presscart.test');
    assert.equal(parsed.search, '');
    assert.equal(parsed.hash, '');
    assert.equal(parsed.pathname.split('/').length, 8);
    assert.equal(parsed.pathname.split('/')[1], encodeURIComponent(hostile));
    assert.equal(decodeURIComponent(parsed.pathname.split('/')[1]), hostile);
  }

  const unicodeAndPunctuation = buildCampaignArticlePageUrl({
    teamSlug: "o'neil.co:team@café",
    profileId: 'profile-1',
    campaignId: 'campaign-1',
    articleId: '../settings',
  });
  const parsedUnicode = new URL(unicodeAndPunctuation);
  assert.equal(parsedUnicode.pathname.split('/')[1], "o'neil.co%3Ateam%40caf%C3%A9");
  assert.equal(parsedUnicode.pathname.split('/')[7], '..%2Fsettings');

  for (const invalid of ['', '.', '..', '...', '\uD800']) {
    assert.throws(
      () =>
        buildCampaignArticlePageUrl({
          teamSlug: invalid,
          profileId: 'profile-1',
          campaignId: 'campaign-1',
          articleId: 'article-1',
        }),
      /Invalid team_slug/
    );
  }
});

test('parseSafeHttpUrl and getArticleLiveUrl return only clean http(s) URLs without userinfo or control chars', () => {
  assert.equal(CONTROL_CHAR_PATTERN.test('abc\u0000def'), true);
  assert.equal(CONTROL_CHAR_PATTERN.test('https://publisher.example/story'), false);
  assert.equal(
    parseSafeHttpUrl('https://publisher.example/story?a=1'),
    'https://publisher.example/story?a=1'
  );
  assert.equal(
    getArticleLiveUrl({ live_url: 'https://publisher.example/story?a=1' }),
    'https://publisher.example/story?a=1'
  );
  assert.equal(
    getArticleLiveUrl({ live_url: '  http://publisher.example/story  ' }),
    'http://publisher.example/story'
  );

  for (const unsafe of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'https:publication.example/story',
    'http:publication.example/story',
    '/relative/path',
    '//evil.example/path',
    'https://user:pass@publisher.example/story',
    'https://user@publisher.example/story',
    'https://publisher.example/story\r\nX-Injected: 1',
    'https://publisher.example/\tstory',
    '   ',
    null,
    42,
  ]) {
    assert.equal(parseSafeHttpUrl(unsafe), null, `parseSafeHttpUrl should reject ${String(unsafe)}`);
    assert.equal(getArticleLiveUrl({ live_url: unsafe }), null, `should reject ${String(unsafe)}`);
  }

  for (const googleDocLiveUrl of [
    'https://docs.google.com/document/d/abc/edit',
    'http://docs.google.com/document/d/abc/edit',
    'https://DOCS.GOOGLE.COM/document/d/abc/edit',
    'https://sub.docs.google.com/document/d/abc/edit',
    'https://docs.google.com./document/d/abc/edit',
    'https://docs.google.com\\document\\d\\secret',
    'https://example.com/open?url=https://docs.google.com/document/d/abc/edit',
    'https://example.com/open?url=docs.google.com/document/d/abc/edit',
    'https://example.com/open?url=https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2Fabc%2Fedit',
    'https://example.com/open?url=https%3A%2F%2F%64ocs.google.com%2Fdocument%2Fd%2Fabc%2Fedit',
    'https://example.com/open?url=https%253A%252F%252Fdocs.google.com%252Fdocument%252Fd%252Fabc%252Fedit',
    'https://example.com/open?pct=100%&url=https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2Fabc',
    'https://example.com/redirect/docs.google.com/document/d/abc/edit',
  ]) {
    assert.equal(
      getArticleLiveUrl({ live_url: googleDocLiveUrl }),
      null,
      `getArticleLiveUrl should reject Google Docs URL ${googleDocLiveUrl}`
    );
  }

  // Legitimate URLs mentioning unrelated subdomains or words still pass
  assert.equal(
    getArticleLiveUrl({ live_url: 'https://example.com/article-about-google-docs?pct=100%' }),
    'https://example.com/article-about-google-docs?pct=100%'
  );
  assert.equal(
    getArticleLiveUrl({ live_url: 'https://notdocs.google.com/story' }),
    'https://notdocs.google.com/story'
  );
});

test('omitInternalArticleUrls strips internal doc keys and google_doc document_name recursively with cycle and __proto__ safety', () => {
  for (const name of [
    'https://docs.google.com/document/d/private/edit',
    'http://docs.google.com/document/d/private/edit',
    '//docs.google.com/document/d/private/edit',
    'docs.google.com/document/d/private/edit',
    '  DOCS.GOOGLE.COM/document/d/private  ',
  ]) {
    const cleaned = omitInternalArticleUrls({
      document_source: 'google_doc',
      document_name: name,
      brief_google_doc_url: 'https://docs.google.com/brief',
      draft_google_doc_url: 'https://docs.google.com/draft',
      google_doc_url: 'https://docs.google.com/doc',
      staged_brief_google_doc_url: 'https://docs.google.com/staged-brief',
      staged_draft_google_doc_url: 'https://docs.google.com/staged-draft',
      nested: {
        draft_google_doc_url: 'https://docs.google.com/nested-draft',
        staged_brief_google_doc_url: 'https://docs.google.com/nested-staged-brief',
        staged_draft_google_doc_url: 'https://docs.google.com/nested-staged-draft',
        document_source: 'google_doc',
        document_name: name,
      },
      items: [
        {
          brief_google_doc_url: 'https://docs.google.com/item-brief',
          staged_draft_google_doc_url: 'https://docs.google.com/item-staged-draft',
          document_source: 'google_doc',
          document_name: name,
        },
      ],
    });
    assert.equal(cleaned.document_name, null, `should null ${name}`);
    assert.equal('brief_google_doc_url' in cleaned, false);
    assert.equal('draft_google_doc_url' in cleaned, false);
    assert.equal('google_doc_url' in cleaned, false);
    assert.equal('staged_brief_google_doc_url' in cleaned, false);
    assert.equal('staged_draft_google_doc_url' in cleaned, false);

    const nested = cleaned.nested as Record<string, unknown>;
    assert.equal('draft_google_doc_url' in nested, false);
    assert.equal('staged_brief_google_doc_url' in nested, false);
    assert.equal('staged_draft_google_doc_url' in nested, false);
    assert.equal(nested.document_name, null, `should null nested ${name}`);

    const [item] = cleaned.items as Array<Record<string, unknown>>;
    assert.equal('brief_google_doc_url' in item, false);
    assert.equal('staged_draft_google_doc_url' in item, false);
    assert.equal(item.document_name, null, `should null array item ${name}`);
  }

  const kept = omitInternalArticleUrls({
    document_source: 'google_doc',
    document_name: 'My Article Draft',
  });
  assert.equal(kept.document_name, 'My Article Draft');

  const withProto = Object.defineProperty(
    {
      id: 'article-1',
      nested: Object.defineProperty({ safe: true }, '__proto__', {
        value: { pollutedNested: true },
        enumerable: true,
      }),
    },
    '__proto__',
    {
      value: { polluted: true },
      enumerable: true,
    }
  );
  const protoResult = omitInternalArticleUrls(withProto);
  assert.equal('polluted' in protoResult, false);
  assert.equal(Object.getPrototypeOf(protoResult), Object.prototype);
  const nestedProto = protoResult.nested as Record<string, unknown>;
  assert.equal('pollutedNested' in nestedProto, false);
  assert.equal(Object.getPrototypeOf(nestedProto), Object.prototype);

  const cyclic: Record<string, unknown> = {
    id: 'article-cyclic',
    staged_draft_google_doc_url: 'https://docs.google.com/document/d/cyclic/edit',
  };
  cyclic.self = cyclic;
  const cyclicArr: unknown[] = [{ draft_google_doc_url: 'https://docs.google.com/document/d/arr/edit', ok: true }];
  cyclicArr.push(cyclicArr);
  cyclic.items = cyclicArr;

  const cyclicResult = omitInternalArticleUrls(cyclic);
  assert.equal(cyclicResult.id, 'article-cyclic');
  assert.equal('staged_draft_google_doc_url' in cyclicResult, false);
  assert.equal(cyclicResult.self, undefined);
  const cyclicItems = cyclicResult.items as Array<unknown>;
  assert.deepEqual(cyclicItems[0], { ok: true });
  assert.equal(cyclicItems[1], undefined);
});

test('omitInternalArticleUrls sanitizes top-level and nested live_url values including live_article_check.live_url', () => {
  const failedLiveCheck = {
    status: 'failed',
    live_url: 'https://docs.google.com/document/d/secret-doc-id/edit',
    audience_messages: { publisher: 'Submitted link is not on the outlet domain.' },
    issues: [{ code: 'OUTLET_MISMATCH', message: 'Wrong domain.' }],
  };

  const sanitized = omitInternalArticleUrls({
    id: 'article-1',
    live_url: 'https://docs.google.com/document/d/top-level-secret/edit',
    live_article_check: failedLiveCheck,
    nested: {
      live_url: 'javascript:alert(1)',
      deeper: [
        { live_url: 'https://user:pass@example.com/secret' },
        { live_url: 'https://example.com/article' },
        { live_url: '  https://example.com/trimmed  ' },
        { live_url: null },
      ],
    },
  });

  assert.equal(sanitized.live_url, null);
  assert.deepEqual(sanitized.live_article_check, {
    status: 'failed',
    live_url: null,
    audience_messages: { publisher: 'Submitted link is not on the outlet domain.' },
    issues: [{ code: 'OUTLET_MISMATCH', message: 'Wrong domain.' }],
  });

  const nested = sanitized.nested as Record<string, unknown>;
  assert.equal(nested.live_url, null);
  const deeper = nested.deeper as Array<Record<string, unknown>>;
  assert.equal(deeper[0]?.live_url, null);
  assert.equal(deeper[1]?.live_url, 'https://example.com/article');
  assert.equal(deeper[2]?.live_url, 'https://example.com/trimmed');
  assert.equal(deeper[3]?.live_url, null);

  // Legitimate live_article_check.live_url is preserved.
  const legit = omitInternalArticleUrls({
    live_article_check: {
      status: 'passed',
      live_url: 'https://example.com/article',
      audience_messages: { publisher: 'Verified.' },
      issues: [],
    },
  });
  assert.deepEqual(legit.live_article_check, {
    status: 'passed',
    live_url: 'https://example.com/article',
    audience_messages: { publisher: 'Verified.' },
    issues: [],
  });
});

test('omitInternalArticleUrls scrubs Google Docs URLs from original_text and live_article_check outletMismatchIssue payloads', () => {
  const outletMismatchCheck = {
    id: 'check-1',
    status: 'failed',
    live_url: 'https://docs.google.com/document/d/secret-doc/edit',
    audience_messages: { publisher: 'Submitted link does not match.' },
    issues: [
      {
        issue_type: 'published_url_outlet_mismatch',
        severity: 'critical',
        title: 'Published URL does not match outlet website',
        description: 'Submitted https://docs.google.com/document/d/secret-doc/edit instead of outlet domain.',
        location: null,
        suggestion: 'Submit a live URL that starts with https://example.com.',
        original_text: 'https://docs.google.com/document/d/secret-doc/edit',
        char_position: null,
        metadata: {
          outlet_website_url: 'https://example.com',
          live_url: 'https://docs.google.com/document/d/secret-doc/edit',
        },
      },
    ],
  };

  const sanitized = omitInternalArticleUrls({
    id: 'article-1',
    live_article_check: outletMismatchCheck,
  });

  const serialized = JSON.stringify(sanitized);
  assert.equal(serialized.includes('docs.google.com'), false, 'must strip all docs.google.com URLs');
  assert.equal(serialized.includes('secret-doc'), false, 'must strip secret-doc id everywhere');

  const liveCheck = sanitized.live_article_check as Record<string, unknown>;
  assert.equal(liveCheck.live_url, null);
  const [issue] = liveCheck.issues as Array<Record<string, unknown>>;
  assert.ok(issue);
  assert.equal(issue.issue_type, 'published_url_outlet_mismatch');
  assert.equal(issue.severity, 'critical');
  assert.equal(issue.title, 'Published URL does not match outlet website');
  assert.equal(issue.description, 'Submitted [redacted] instead of outlet domain.');
  assert.equal(issue.suggestion, 'Submit a live URL that starts with https://example.com.');
  assert.equal(issue.original_text, null);
  const metadata = issue.metadata as Record<string, unknown>;
  assert.equal(metadata.live_url, null);
  assert.equal(metadata.outlet_website_url, 'https://example.com');

  // Standalone original_text defense-in-depth across Google Docs URL variants
  for (const leakedText of [
    'https://docs.google.com/document/d/secret-doc/edit',
    'http://sub.docs.google.com:443/document/d/secret-doc/edit',
    '//docs.google.com/document/d/secret-doc/edit',
    'docs.google.com/document/d/secret-doc/edit',
    'Draft link: https://DOCS.GOOGLE.COM/document/d/secret-doc/edit?usp=sharing',
  ]) {
    const cleaned = omitInternalArticleUrls({ original_text: leakedText });
    assert.equal(cleaned.original_text, null, `should nullify original_text: ${leakedText}`);
  }

  // Non-Google-Docs original_text is preserved
  const preserved = omitInternalArticleUrls({ original_text: 'Ascend Agency' });
  assert.equal(preserved.original_text, 'Ascend Agency');
});

test('containsGoogleDocUrl and redactGoogleDocUrls handle backslash variants and stay linear-time on 60 KB ReDoS payloads', () => {
  for (const variant of [
    'https://docs.google.com\\document\\d\\secret',
    'docs.google.com\\document\\d\\secret',
    '//sub.docs.google.com\\document\\d\\secret',
    'https://example.com/open?url=https://docs.google.com/document/d/abc/edit',
  ]) {
    assert.equal(containsGoogleDocUrl(variant), true, `should detect ${variant}`);
    const redacted = redactGoogleDocUrls(`See ${variant} now`);
    assert.equal(redacted.includes('docs.google.com'), false, `should redact ${variant}`);
    assert.equal(redacted.includes('secret'), false, `should redact path of ${variant}`);
  }

  assert.equal(
    redactGoogleDocUrls('See https://docs.google.com\\document\\d\\secret here'),
    'See [redacted] here'
  );

  // 60 KB pathological non-matching input ("a." repeated 30,000 times) and matching-suffix variant
  const redosNonMatching = 'a.'.repeat(30_000);
  const redosWithDocsSuffix = `${'a.'.repeat(30_000)} https://docs.google.com/document/d/secret/edit`;
  const redosWithFalseHostSuffix = `${'a.'.repeat(30_000)}notdocs.google.com/document/d/public`;

  const start = performance.now();
  assert.equal(containsGoogleDocUrl(redosNonMatching), false);
  assert.equal(redactGoogleDocUrls(redosNonMatching), redosNonMatching);
  assert.equal(containsGoogleDocUrl(redosWithDocsSuffix), true);
  assert.equal(redactGoogleDocUrls(redosWithDocsSuffix), `${'a.'.repeat(30_000)} [redacted]`);
  assert.equal(containsGoogleDocUrl(redosWithFalseHostSuffix), false);
  assert.equal(redactGoogleDocUrls(redosWithFalseHostSuffix), redosWithFalseHostSuffix);
  const elapsedMs = performance.now() - start;

  assert.ok(elapsedMs < 100, `Expected linear-time execution (<100ms), got ${elapsedMs.toFixed(2)}ms`);
});

test('containsGoogleDocUrl and redactGoogleDocUrls handle percent-encoded Google Docs URLs safely in linear time', () => {
  const encodedCases = [
    {
      label: 'single-encoded wrapped URL',
      input: 'See https://example.com/open?url=https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2Fsecret now',
      expected: 'See [redacted] now',
    },
    {
      label: 'double-encoded wrapped URL',
      input:
        'See https://example.com/open?url=https%253A%252F%252Fdocs.google.com%252Fdocument%252Fd%252Fsecret now',
      expected: 'See [redacted] now',
    },
    {
      label: 'percent-encoded dots in hostname',
      input: 'Draft: https://docs%2Egoogle%2Ecom/document/d/secret/edit',
      expected: 'Draft: [redacted]',
    },
    {
      label: 'literal docs.google.com with percent-encoded path',
      input: 'Link https://docs.google.com%2Fdocument%2Fd%2Fsecret and https://example.com/open?url=docs.google.com%2Fdocument%2Fd%2Fsecret',
      expected: 'Link [redacted] and [redacted]',
    },
    {
      label: 'stray percent alongside encoded Google Docs URL',
      input: '100% done see https://example.com/?u=https%3A%2F%2Fdocs.google.com%2Fd%2F1',
      expected: '100% done see [redacted]',
    },
  ];

  for (const { label, input, expected } of encodedCases) {
    assert.equal(containsGoogleDocUrl(input), true, `containsGoogleDocUrl should detect ${label}`);
    const redacted = redactGoogleDocUrls(input);
    assert.equal(redacted, expected, `redactGoogleDocUrls should redact ${label}`);
    assert.equal(redacted.toLowerCase().includes('docs.google.com'), false, `${label}: leaked host`);
    assert.equal(redacted.toLowerCase().includes('docs%2egoogle%2ecom'), false, `${label}: leaked encoded host`);
    assert.equal(redacted.includes('secret'), false, `${label}: leaked secret`);
  }

  const legitimate = 'Save 50% at https://example.com/sale%20now';
  assert.equal(containsGoogleDocUrl(legitimate), false);
  assert.equal(redactGoogleDocUrls(legitimate), legitimate);

  // 60 KB ReDoS payloads with percent-encoding and adjacent non-percent runs
  const redosPercent = 'a.%20'.repeat(12_000);
  const redosLeadingPercent = `% ${'a.'.repeat(30_000)}`;
  const redosTrailingPercent = `${'a.'.repeat(30_000)} %`;

  const start = performance.now();
  assert.equal(containsGoogleDocUrl(redosPercent), false);
  assert.equal(redactGoogleDocUrls(redosPercent), redosPercent);
  assert.equal(containsGoogleDocUrl(redosLeadingPercent), false);
  assert.equal(redactGoogleDocUrls(redosLeadingPercent), redosLeadingPercent);
  assert.equal(containsGoogleDocUrl(redosTrailingPercent), false);
  assert.equal(redactGoogleDocUrls(redosTrailingPercent), redosTrailingPercent);
  const elapsedMs = performance.now() - start;

  assert.ok(elapsedMs < 100, `Expected linear-time percent decoding (<100ms), got ${elapsedMs.toFixed(2)}ms`);
});

test('stripArticleFileFields strips disallowed article file keys and compact variants recursively', () => {
  const cleaned = stripArticleFileFields({
    id: 'article-1',
    name: 'Keep me',
    brief_file: { id: 'b1' },
    draft_file: { id: 'd1' },
    staged_brief_file: { id: 'sb1' },
    staged_draft_file: { id: 'sd1' },
    files: [{ id: 'f1' }],
    file_attachments: [{ id: 'fa1' }],
    nested: {
      ok: true,
      briefFile: { id: 'b2' },
      draftFile: { id: 'd2' },
      stagedBriefFile: { id: 'sb2' },
      stagedDraftFile: { id: 'sd2' },
      fileAttachments: [{ id: 'fa2' }],
    },
  });

  assert.deepEqual(cleaned, {
    id: 'article-1',
    name: 'Keep me',
    nested: { ok: true },
  });
});

test('safeBuildPublisherArticlePageUrl, safeBuildCampaignArticlePageUrl, and walkPlainValue behave safely', () => {
  assert.equal(
    safeBuildPublisherArticlePageUrl('article-1'),
    'https://app.presscart.test/publisher/articles/article-1'
  );
  assert.equal(safeBuildPublisherArticlePageUrl('..'), null);
  assert.equal(safeBuildPublisherArticlePageUrl(''), null);
  assert.equal(safeBuildPublisherArticlePageUrl(null), null);

  assert.equal(
    safeBuildCampaignArticlePageUrl({
      teamSlug: 'acme',
      profileId: 'p1',
      campaignId: 'c1',
      articleId: 'a1',
    }),
    'https://app.presscart.test/acme/profiles/p1/campaigns/c1/articles/a1'
  );
  assert.equal(
    safeBuildCampaignArticlePageUrl({
      teamSlug: 'acme',
      profileId: undefined,
      campaignId: 'c1',
      articleId: 'a1',
    }),
    null
  );
  assert.equal(
    safeBuildCampaignArticlePageUrl({
      teamSlug: '..',
      profileId: 'p1',
      campaignId: 'c1',
      articleId: 'a1',
    }),
    null
  );

  const cyclic: Record<string, unknown> = { keep: 'hi', drop: 'secret' };
  cyclic.self = cyclic;
  const walked = walkPlainValue(cyclic, {
    shouldSkipKey: key => key === 'drop',
    transformString: value => value.toUpperCase(),
  }) as Record<string, unknown>;
  assert.deepEqual(walked, { keep: 'HI', self: undefined });
});

test('jsonResult produces compact JSON text while preserving structuredContent', () => {
  const payload = { id: 'a1', nested: { ok: true, count: 2 } };
  const result = jsonResult(payload);
  assert.equal(result.content[0].text, '{"id":"a1","nested":{"ok":true,"count":2}}');
  assert.deepEqual(result.structuredContent, payload);
});

test('explicit AppUrlConfig injection overrides process.env and never serves stale cached origins', () => {
  const stagingConfig = { presscartApiUrl: 'https://staging-api.presscart.com' };
  const customConfig = {
    presscartApiUrl: 'https://api.presscart.com',
    presscartAppUrl: 'https://custom-app.presscart.test',
  };

  assert.equal(getPresscartAppUrl(stagingConfig), 'https://staging.presscart.com');
  assert.equal(
    buildPublisherArticlePageUrl('article-1', stagingConfig),
    'https://staging.presscart.com/publisher/articles/article-1',
  );
  assert.equal(
    safeBuildPublisherArticlePageUrl('article-1', customConfig),
    'https://custom-app.presscart.test/publisher/articles/article-1',
  );

  // Rapidly switching origins on identical campaign segments must not hit a stale prefix cache.
  const campaignParams = {
    teamSlug: 'acme',
    profileId: 'p1',
    campaignId: 'c1',
    articleId: 'a1',
  };
  assert.equal(
    buildCampaignArticlePageUrl(campaignParams, stagingConfig),
    'https://staging.presscart.com/acme/profiles/p1/campaigns/c1/articles/a1',
  );
  assert.equal(
    buildCampaignArticlePageUrl(campaignParams, customConfig),
    'https://custom-app.presscart.test/acme/profiles/p1/campaigns/c1/articles/a1',
  );
  assert.equal(
    safeBuildCampaignArticlePageUrl(campaignParams, stagingConfig),
    'https://staging.presscart.com/acme/profiles/p1/campaigns/c1/articles/a1',
  );
  // Falling back to process.env (omitted config) still resolves to the env-derived origin.
  assert.equal(
    buildCampaignArticlePageUrl(campaignParams),
    'https://app.presscart.test/acme/profiles/p1/campaigns/c1/articles/a1',
  );
});
