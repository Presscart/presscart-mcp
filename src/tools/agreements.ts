import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { PresscartApiError } from '../api.js';
import { getPresscartAppUrl, type AppUrlConfig } from '../utils/article-urls.js';
import { isRecord } from '../utils/is-record.js';
import { sanitizeSensitiveFields } from '../utils/sensitive-fields.js';
import { teamBySlugRoute, teamRoute } from '../utils/team-routes.js';
import {
  createPresscartApiClient,
  requirePermission,
  resolveTeamId,
  resolveTeamSlug,
  type ServerOptions,
} from '../utils/tool-context.js';
import { jsonResult } from '../utils/tool-result.js';
import { readOnlyTool } from './metadata.js';
import { CANONICAL_TOOL_OUTPUT_SCHEMAS } from './output-schemas.js';
import { teamSlugSchema, uuidSchema } from './schemas.js';

const PUBLISHER_AGREEMENT_KEY = 'publisher_agreement';
const ISO_8601_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:(Z)|([+-])(\d{2})(?::?(\d{2}))?)?)?$/i;

type TeamSignatureRead = { checked: boolean; signedAt: string | null };

const SIGNATURE_UNCHECKED_STEP =
  "Presscart's own record of a staff-recorded signature could not be checked, so do not tell the publisher the agreement is unsigned. Ask them to check the agreement status at agreement_page_url, or try again.";

const AGREEMENT_UNCHECKED_STEP =
  'The publisher agreement status could not be checked, so do not tell the publisher the agreement is unsigned. Ask them to check the agreement status at agreement_page_url, or try again.';

type AgreementStatusResponse = {
  template?: { name?: string };
  acceptance?: { accepted_at?: string } | null;
  is_accepted: boolean;
};

type AgreementStatus = 'accepted' | 'unsigned' | 'unknown';

type AgreementStatusSummary = {
  agreement_name: string | null;
  status: AgreementStatus;
  is_accepted: boolean | null;
  accepted_at: string | null;
  signed_at: string | null;
  signed_via: 'in_app' | 'recorded_by_presscart' | null;
  agreement_page_url: string;
  signature_check: 'complete' | 'incomplete';
  next_step: string | null;
};

type OutletStatsSummary = {
  total_records: number;
  status_counts: Record<string, number>;
};

export function registerAgreementTools(server: McpServer, options: ServerOptions) {
  server.registerTool(
    'get_publisher_agreement_status',
    {
      title: 'Get Publisher Agreement Status',
      description:
        'Check whether a publisher team has signed the Presscart publisher agreement. status is "accepted", "unsigned", or "unknown". is_accepted is true both when the publisher accepted it in the dashboard and when Presscart staff recorded it as signed (signed_via says which); signature_check is incomplete when the agreement response is invalid or the team record could not be read, in which case status is "unknown" and the agreement must not be treated as unsigned (is_accepted is null when the agreement payload itself could not be verified, or unconfirmed false when only the team record could not be read). Agents cannot sign it for the publisher: when it is unsigned, give them agreement_page_url so they can read and sign it in the Presscart dashboard. Check this before setting an outlet to ACTIVE. Use list_teams first if team_id is unknown.',
      inputSchema: z.object({
        team_id: uuidSchema.optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_publisher_agreement_status,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'agreements.read');
      const api = createPresscartApiClient(extra, options);
      const teamId = await resolveTeamId(api, input.team_id, extra, options);
      const rawResponse = await api.get<unknown>(`/agreements/${PUBLISHER_AGREEMENT_KEY}`, {
        team_id: teamId,
      });
      const response = parseAgreementStatusResponse(rawResponse);
      const clickThroughAccepted = response?.is_accepted === true;
      // Presscart's own gates read the team's agreement_signed_at, which staff can set, so an
      // unaccepted or unchecked click-through is not enough to call the team unsigned.
      const team: TeamSignatureRead = clickThroughAccepted
        ? { checked: true, signedAt: null }
        : await readTeamAgreementSignedAt(api, teamId);

      // Only status fields are returned; the acceptance record also holds the signer's IP and user agent.
      return jsonResult(
        buildAgreementStatus(response, team, { runtimeEnv: options.runtimeEnv })
      );
    }
  );

  server.registerTool(
    'get_publisher_onboarding_status',
    {
      title: 'Get Publisher Onboarding Status',
      description:
        "Inspect a publisher team's complete onboarding status in one call: publisher flag, application status, publisher agreement acceptance (status: accepted/unsigned/unknown, with is_accepted=null when unchecked and agreement_page_url if unsigned), outlet counts by status, pending outlet cap, any incomplete_checks, and the concrete next_step. Use this before guiding a publisher through onboarding or checking why outlets are not live yet. team_slug is optional when the account has a single team (auto-resolved); use list_teams first if multiple teams exist.",
      inputSchema: z.object({
        team_slug: teamSlugSchema.optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_publisher_onboarding_status,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'teams.read');
      const api = createPresscartApiClient(extra, options);
      const requestedTeamSlug = await resolveTeamSlug(api, input.team_slug, extra, options);
      const team = await api.get<unknown>(teamBySlugRoute(requestedTeamSlug));
      const teamRecord = isRecord(team) ? team : {};

      const teamId =
        typeof teamRecord.id === 'string' && teamRecord.id.trim().length > 0
          ? teamRecord.id.trim()
          : null;
      const slug =
        typeof teamRecord.slug === 'string' && teamRecord.slug.trim().length > 0
          ? teamRecord.slug.trim()
          : requestedTeamSlug;
      const name = typeof teamRecord.name === 'string' ? teamRecord.name : null;
      const isPublisher = teamRecord.is_publisher === true;
      const appliedAt = parseOptionalIsoTimestamp(teamRecord.applied_at);
      const teamSignature = readStrictTeamAgreementSignature(team);
      const pendingOutletCap =
        typeof teamRecord.publisher_pending_outlet_cap === 'number' &&
        Number.isFinite(teamRecord.publisher_pending_outlet_cap)
          ? teamRecord.publisher_pending_outlet_cap
          : null;

      const applicationStatus = isPublisher
        ? ('approved' as const)
        : appliedAt !== null
          ? ('pending' as const)
          : ('not_applied' as const);

      const [agreementOutcome, outletStatsOutcome] = await Promise.allSettled([
        teamId !== null
          ? api.get<unknown>(`/agreements/${PUBLISHER_AGREEMENT_KEY}`, {
              team_id: teamId,
            })
          : Promise.resolve(null),
        isPublisher
          ? api.get<unknown>(teamRoute(requestedTeamSlug, '/outlets/stats'))
          : Promise.resolve(null),
      ]);

      const incompleteChecks: string[] = [];

      let agreementResponse: AgreementStatusResponse | null = null;
      if (teamId === null) {
        incompleteChecks.push('publisher_agreement');
      } else {
        const parsedAgreement =
          agreementOutcome.status === 'fulfilled'
            ? parseAgreementStatusResponse(agreementOutcome.value)
            : null;
        if (parsedAgreement !== null) {
          agreementResponse = parsedAgreement;
        } else {
          incompleteChecks.push('publisher_agreement');
        }
      }

      const clickThroughAccepted = agreementResponse?.is_accepted === true;
      if (!teamSignature.checked && !clickThroughAccepted) {
        incompleteChecks.push('team_agreement_signature');
      }

      let outletStats: OutletStatsSummary | null = null;
      if (isPublisher) {
        const parsedStats =
          outletStatsOutcome.status === 'fulfilled'
            ? parseOutletStats(outletStatsOutcome.value)
            : null;
        if (parsedStats !== null) {
          outletStats = parsedStats;
        } else {
          incompleteChecks.push('outlet_stats');
        }
      }

      const agreement = buildAgreementStatus(
        agreementResponse,
        teamSignature,
        { nullWhenIncomplete: true, runtimeEnv: options.runtimeEnv }
      );

      const nextStep = resolveOnboardingNextStep({
        isPublisher,
        applicationStatus,
        agreement,
        outletStats,
        runtimeEnv: options.runtimeEnv,
      });

      return jsonResult(
        sanitizeSensitiveFields({
          team: {
            id: teamId,
            slug,
            name,
          },
          is_publisher: isPublisher,
          application_status: applicationStatus,
          applied_at: appliedAt,
          publisher_pending_outlet_cap: pendingOutletCap,
          agreement,
          outlets: outletStats,
          incomplete_checks: incompleteChecks,
          next_step: nextStep,
        })
      );
    }
  );
}

function getPublisherAgreementPageUrl(runtimeEnv?: AppUrlConfig): string {
  return new URL('/publisher/settings', getPresscartAppUrl(runtimeEnv)).toString();
}

function parseAgreementStatusResponse(value: unknown): AgreementStatusResponse | null {
  if (!isRecord(value) || typeof value.is_accepted !== 'boolean') {
    return null;
  }

  const template =
    isRecord(value.template) && typeof value.template.name === 'string'
      ? { name: value.template.name }
      : undefined;
  const acceptance =
    isRecord(value.acceptance) && typeof value.acceptance.accepted_at === 'string'
      ? { accepted_at: value.acceptance.accepted_at }
      : null;

  return {
    template,
    acceptance,
    is_accepted: value.is_accepted,
  };
}

function buildAgreementStatus(
  response: AgreementStatusResponse | null,
  team: TeamSignatureRead,
  options?: { nullWhenIncomplete?: boolean; runtimeEnv?: AppUrlConfig }
): AgreementStatusSummary {
  const clickThroughAccepted = response?.is_accepted === true;
  const recordedAt = team.signedAt;
  const isAccepted = clickThroughAccepted || recordedAt !== null;
  const clickThroughAt = response?.acceptance?.accepted_at ?? null;
  const checkComplete = isAccepted || (response !== null && team.checked);
  const status: AgreementStatus = isAccepted
    ? 'accepted'
    : checkComplete
      ? 'unsigned'
      : 'unknown';
  const isAcceptedValue = isAccepted
    ? true
    : !checkComplete && (options?.nullWhenIncomplete || response === null)
      ? null
      : false;

  return {
    agreement_name: response?.template?.name ?? null,
    status,
    is_accepted: isAcceptedValue,
    accepted_at: clickThroughAt,
    signed_at: clickThroughAccepted ? clickThroughAt : recordedAt,
    signed_via: clickThroughAccepted
      ? 'in_app'
      : recordedAt !== null
        ? 'recorded_by_presscart'
        : null,
    agreement_page_url: getPublisherAgreementPageUrl(options?.runtimeEnv),
    signature_check: checkComplete ? 'complete' : 'incomplete',
    next_step: isAccepted
      ? null
      : !checkComplete
        ? response === null
          ? AGREEMENT_UNCHECKED_STEP
          : SIGNATURE_UNCHECKED_STEP
        : 'Ask the publisher to read and sign the agreement at agreement_page_url. Do not accept it on their behalf.',
  };
}

function parseOutletStats(value: unknown): OutletStatsSummary | null {
  if (!isRecord(value)) return null;
  if (typeof value.total_records !== 'number' || !Number.isFinite(value.total_records)) {
    return null;
  }

  const rawCounts = isRecord(value.status_counts) ? value.status_counts : {};
  const statusCounts: Record<string, number> = {};
  for (const [key, count] of Object.entries(rawCounts)) {
    if (typeof count === 'number' && Number.isFinite(count)) {
      statusCounts[key] = count;
    }
  }

  return {
    total_records: value.total_records,
    status_counts: statusCounts,
  };
}

function resolveOnboardingNextStep(params: {
  isPublisher: boolean;
  applicationStatus: 'approved' | 'pending' | 'not_applied';
  agreement: AgreementStatusSummary;
  outletStats: OutletStatsSummary | null;
  runtimeEnv?: AppUrlConfig;
}): string {
  const { isPublisher, applicationStatus, agreement, outletStats, runtimeEnv } = params;

  if (!isPublisher) {
    if (applicationStatus === 'pending') {
      return 'This team has applied to become a publisher and is awaiting Presscart review. Check back once the publisher application is approved.';
    }
    return `This team is not a publisher yet. Ask the user to apply to become a publisher in the Presscart dashboard (${getPresscartAppUrl(runtimeEnv)}) before setting up outlets.`;
  }

  if (agreement.is_accepted !== true) {
    if (agreement.signature_check === 'incomplete') {
      return 'Publisher agreement status could not be confirmed. Do not tell the publisher it is unsigned — ask them to verify at agreement.agreement_page_url or try again.';
    }
    return 'Ask the publisher to read and sign the publisher agreement at agreement.agreement_page_url before submitting outlets for review. Do not accept it on their behalf.';
  }

  if (outletStats === null) {
    return 'Publisher agreement is signed, but outlet statistics could not be loaded. Call get_outlet_statistics or list_outlets to inspect outlet setup.';
  }

  if (outletStats.total_records === 0) {
    return 'Publisher agreement is signed and no outlets exist yet. Create a draft outlet with create_outlet, add distribution channels with create_outlet_channel, and create products with create_product.';
  }

  const counts = outletStats.status_counts;
  const active = counts.ACTIVE ?? 0;
  const pendingVerification = counts.PENDING_VERIFICATION ?? 0;
  const pendingReview = counts.PENDING_REVIEW ?? 0;
  const pendingAgreement = counts.PENDING_AGREEMENT ?? 0;
  const draft = counts.DRAFT ?? 0;

  if (active > 0) {
    if (pendingVerification > 0 || pendingReview > 0 || pendingAgreement > 0 || draft > 0) {
      return 'Publisher onboarding is active with live outlets. Continue managing live listings or finish verifying and submitting remaining draft or pending outlets.';
    }
    return 'Publisher onboarding is complete and outlets are live.';
  }

  if (pendingVerification > 0) {
    return 'Outlets are awaiting ownership verification. Use start_outlet_domain_verification and verify_outlet_domain, or submit_outlet_authorization for pending outlets.';
  }

  if (pendingReview > 0 || pendingAgreement > 0) {
    return 'Outlets are submitted and awaiting Presscart review. Wait for approval or add additional outlets if under publisher_pending_outlet_cap.';
  }

  if (draft > 0) {
    return 'Draft outlets exist. Add channels with create_outlet_channel and products with create_product, then submit each outlet for review via update_outlet with status=ACTIVE.';
  }

  return 'Publisher agreement is signed, but no outlets are currently active or pending review. Use list_outlets to inspect existing outlets or create_outlet to add a new publication.';
}

async function readTeamAgreementSignedAt(
  api: ReturnType<typeof createPresscartApiClient>,
  teamId: string
): Promise<TeamSignatureRead> {
  try {
    const team: unknown = await api.get<unknown>(`/teams/${encodeURIComponent(teamId)}`);
    return { checked: isRecord(team), signedAt: parseTeamAgreementSignedAt(team) };
  } catch (error) {
    // Any API failure (including 401/403) means we cannot tell; never turn that into "unsigned".
    if (error instanceof PresscartApiError) return { checked: false, signedAt: null };
    throw error;
  }
}

function readStrictTeamAgreementSignature(team: unknown): TeamSignatureRead {
  if (!isRecord(team)) {
    return { checked: false, signedAt: null };
  }
  const signedAt = parseTeamAgreementSignedAt(team);
  if (signedAt !== null) {
    return { checked: true, signedAt };
  }
  if (Object.hasOwn(team, 'agreement_signed_at') && team.agreement_signed_at === null) {
    return { checked: true, signedAt: null };
  }
  return { checked: false, signedAt: null };
}

function parseTeamAgreementSignedAt(team: unknown): string | null {
  const value = isRecord(team) ? team.agreement_signed_at : undefined;
  return parseOptionalIsoTimestamp(value);
}

function parseOptionalIsoTimestamp(value: unknown): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return isValidIsoTimestamp(trimmed) ? trimmed : null;
}

function isValidIsoTimestamp(value: string): boolean {
  const match = ISO_8601_TIMESTAMP_PATTERN.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;

  const calendarDate = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() !== month - 1 ||
    calendarDate.getUTCDate() !== day
  ) {
    return false;
  }

  const offsetSign = match[9];
  if (offsetSign !== undefined) {
    const offsetHours = Number(match[10]);
    const offsetMinutes = match[11] === undefined ? 0 : Number(match[11]);
    if (offsetHours > 23 || offsetMinutes > 59) return false;
  }

  let normalized = value;
  if (match[4] !== undefined) {
    const secondsPart =
      match[6] === undefined ? '' : `:${match[6]}${match[7] === undefined ? '' : `.${match[7]}`}`;
    const tzPart =
      match[8] !== undefined
        ? 'Z'
        : offsetSign !== undefined
          ? `${offsetSign}${match[10]}:${match[11] ?? '00'}`
          : '';
    normalized = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}${secondsPart}${tzPart}`;
  }

  return !Number.isNaN(Date.parse(normalized));
}
