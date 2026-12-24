import { formatSpaceUri, parseRecordUri } from '../../spaces/domain.js'
import { StratosValidationError } from '../../types.js'
import {
  hasPlacementAuthority,
  publicationOpen,
  sameAudienceGrant,
  samePlacement,
  sameResource,
  sameRevision,
} from './delivery.js'
import type {
  AcceptedRevision,
  Attribution,
  AudienceGrant,
  AudienceReview,
  DeliveryIntent,
  EditDecisions,
  EditDraft,
  LifecycleDecision,
  PlacementAuthority,
  PublicationState,
  ResourceKey,
} from './types.js'

function positiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

function sameEditor(left: Attribution, right: Attribution): boolean {
  if (
    left.representedDid !== right.representedDid ||
    left.issuerDid !== right.issuerDid
  ) {
    return false
  }

  const editor = left.actor
  const reviewer = right.actor
  switch (editor.kind) {
    case 'human':
      return (
        reviewer.kind === 'human' &&
        editor.did === reviewer.did &&
        editor.subjectId === reviewer.subjectId
      )
    case 'application':
      return reviewer.kind === 'application' && editor.appId === reviewer.appId
    case 'service':
      return reviewer.kind === 'service' && editor.did === reviewer.did
  }
}

export function startPublication(
  resource: ResourceKey,
  head: AcceptedRevision,
): PublicationState {
  if (!positiveSafeInteger(head.revision.ordinal)) {
    throw new StratosValidationError(
      'Invalid revision ordinal',
      'InvalidRevisionOrdinal',
    )
  }
  return {
    resource,
    audienceVersion: 1,
    audience: [],
    head,
    revisions: [head],
    edits: [],
    intents: [],
    confirmed: [],
  }
}

function pendingIntent(
  state: PublicationState,
  audience: AudienceGrant,
  accepted: AcceptedRevision,
): DeliveryIntent {
  return {
    key: {
      resource: state.resource,
      placement: audience.placement,
      grant: audience.grant,
      revision: accepted.revision,
    },
    status: 'pending',
  }
}

export type EditResult =
  | { readonly kind: 'accepted'; readonly state: PublicationState }
  | {
      readonly kind:
        | 'denied'
        | 'frozen'
        | 'review-required'
        | 'conflict'
        | 'invalid-revision'
    }

function hasIssuerDid(issuerDid: unknown): boolean {
  return typeof issuerDid === 'string' && issuerDid.trim().length > 0
}

function hasCurrentAudienceReview(
  state: PublicationState,
  editor: Attribution,
  review: AudienceReview | undefined,
): boolean {
  return (
    review?.audienceVersion === state.audienceVersion &&
    sameResource(state.resource, review.resource) &&
    sameEditor(editor, review.attribution) &&
    review.reviewed.length === state.audience.length &&
    state.audience.every((audience) =>
      review.reviewed.some((reviewed) => sameAudienceGrant(audience, reviewed)),
    )
  )
}

export function saveEdit(
  state: PublicationState,
  draft: EditDraft,
  { authority, lifecycle, review }: EditDecisions,
): EditResult {
  if (!authority || !sameResource(state.resource, authority.resource)) {
    return { kind: 'denied' }
  }
  const { attribution } = authority
  if (
    attribution.actor.kind === 'application' &&
    !hasIssuerDid(attribution.issuerDid)
  ) {
    return { kind: 'denied' }
  }
  if (
    lifecycle?.editing !== 'open' ||
    !sameResource(state.resource, lifecycle.resource)
  ) {
    return { kind: 'frozen' }
  }
  if (!hasCurrentAudienceReview(state, attribution, review)) {
    return { kind: 'review-required' }
  }
  if (
    !sameRevision(state.head.revision, draft.expectedHead) ||
    draft.audienceVersion !== state.audienceVersion
  ) {
    return { kind: 'conflict' }
  }

  const ordinal = state.head.revision.ordinal + 1
  if (
    !positiveSafeInteger(ordinal) ||
    state.revisions.some(({ revision }) => revision.token === draft.token)
  ) {
    return { kind: 'invalid-revision' }
  }

  const revision = { token: draft.token, ordinal }
  const head = { revision, content: draft.content }
  const edit = {
    resource: state.resource,
    revision,
    attribution,
  }
  return {
    kind: 'accepted',
    state: {
      ...state,
      head,
      revisions: [...state.revisions, head],
      edits: [...state.edits, edit],
      intents: [
        ...state.intents,
        ...state.audience.map((audience) =>
          pendingIntent(state, audience, head),
        ),
      ],
    },
  }
}

export type AudienceChange =
  | { readonly kind: 'shared' | 'unshared'; readonly state: PublicationState }
  | {
      readonly kind:
        | 'denied'
        | 'frozen'
        | 'invalid-grant'
        | 'stale-grant'
        | 'invalid-version'
    }

export function sharePlacement(
  state: PublicationState,
  audience: AudienceGrant,
  authority?: PlacementAuthority,
  lifecycle?: LifecycleDecision,
): AudienceChange {
  const { placement, grant } = audience
  if (!hasPlacementAuthority(state.resource, placement, 'share', authority))
    return { kind: 'denied' }
  if (!publicationOpen(state.resource, lifecycle)) return { kind: 'frozen' }

  const record = parseRecordUri(placement.placementUri)
  const space = record.ok ? formatSpaceUri(record.value) : record
  if (
    !space.ok ||
    space.value !== placement.spaceUri ||
    !positiveSafeInteger(grant.generation) ||
    state.audience.some((active) =>
      samePlacement(active.placement, placement),
    ) ||
    state.intents.some(
      ({ key }) =>
        samePlacement(key.placement, placement) &&
        key.grant.generation >= grant.generation,
    )
  ) {
    return { kind: 'invalid-grant' }
  }

  const audienceVersion = state.audienceVersion + 1
  if (!positiveSafeInteger(audienceVersion)) return { kind: 'invalid-version' }
  return {
    kind: 'shared',
    state: {
      ...state,
      audienceVersion,
      audience: [...state.audience, audience],
      intents: [...state.intents, pendingIntent(state, audience, state.head)],
    },
  }
}

export function unsharePlacement(
  state: PublicationState,
  audience: AudienceGrant,
  authority?: PlacementAuthority,
): AudienceChange {
  if (
    !hasPlacementAuthority(
      state.resource,
      audience.placement,
      'unshare',
      authority,
    )
  ) {
    return { kind: 'denied' }
  }
  if (!state.audience.some((active) => sameAudienceGrant(active, audience)))
    return { kind: 'stale-grant' }

  const audienceVersion = state.audienceVersion + 1
  if (!positiveSafeInteger(audienceVersion)) return { kind: 'invalid-version' }
  return {
    kind: 'unshared',
    state: {
      ...state,
      audienceVersion,
      audience: state.audience.filter(
        (active) => !sameAudienceGrant(active, audience),
      ),
    },
  }
}
