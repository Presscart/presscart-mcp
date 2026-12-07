import test from 'node:test';
import assert from 'node:assert/strict';

import { teamBySlugRoute, teamIdRoute, teamRoute } from './team-routes.js';
import { teamSlugSchema } from '../tools/schemas.js';
import { directoryTeamSlugSchema } from '../directory/tools/definition.js';

test('builds encoded team-scoped route paths and trims surrounding whitespace', () => {
  assert.equal(teamRoute('team one', '/orders'), '/teams/team%20one/orders');
  assert.equal(teamBySlugRoute('team one'), '/teams/slug/team%20one');
  assert.equal(teamRoute('  acme-media  ', '/orders'), '/teams/acme-media/orders');
  assert.equal(teamBySlugRoute('  team one  '), '/teams/slug/team%20one');
});

test('teamIdRoute encodes team_id, normalizes optional path, and rejects invalid segments', () => {
  const teamId = '11111111-1111-4111-8111-111111111111';
  assert.equal(teamIdRoute(teamId), `/teams/${teamId}`);
  assert.equal(teamIdRoute(teamId, '/credits'), `/teams/${teamId}/credits`);
  assert.equal(teamIdRoute(teamId, 'credits'), `/teams/${teamId}/credits`);
  assert.equal(teamIdRoute(`  ${teamId}  `, '/profiles'), `/teams/${teamId}/profiles`);
  assert.equal(teamIdRoute('team/one', '/credits'), '/teams/team%2Fone/credits');
  assert.equal(teamIdRoute('team one', '/credits'), '/teams/team%20one/credits');

  for (const invalid of ['', '   ', '.', '..', '...', ' .. ', '\uD800']) {
    assert.throws(() => teamIdRoute(invalid, '/credits'), /Invalid team_id/);
  }
});

test('teamRoute and teamBySlugRoute reject empty, dot-only, and lone surrogate slugs', () => {
  for (const invalid of ['', '   ', '.', '..', '...', ' .. ', '\uD800']) {
    assert.throws(() => teamRoute(invalid, '/orders'), /Invalid team slug/);
    assert.throws(() => teamBySlugRoute(invalid), /Invalid team slug/);
  }
});

test('teamSlugSchema rejects path traversal, structural chars, control chars, and lone surrogates', () => {
  assert.equal(directoryTeamSlugSchema, teamSlugSchema);
  assert.equal(teamSlugSchema.safeParse('acme-media').success, true);
  assert.equal(teamSlugSchema.safeParse("o'neil.co~1").success, true);
  assert.equal(teamSlugSchema.safeParse('studio-𠮷').success, true);

  for (const invalid of [
    '',
    '   ',
    '.',
    '..',
    '...',
    'a/b',
    'a\\b',
    'a?x=1',
    'a#hash',
    'a%2Fb',
    'a&b=1',
    'team one',
    'team\nname',
    'team\uD800slug',
    'team\uDC00slug',
    '\uDC00\uD800',
  ]) {
    assert.equal(teamSlugSchema.safeParse(invalid).success, false, `should reject ${JSON.stringify(invalid)}`);
  }
});
