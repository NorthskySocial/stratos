import type {
  AudienceGrant,
  ConfirmedPublication,
  DeliveryKey,
  DeliveryStatus,
  LifecycleDecision,
  Placement,
  PlacementAuthority,
  PublicationState,
  ResourceKey,
  Revision,
} from './types.js'

export function sameResource(left: ResourceKey, right: ResourceKey): boolean {
  return (
    left.sharedDid === right.sharedDid && left.resourceId === right.resourceId
  )
}

export function samePlacement(left: Placement, right: Placement): boolean {
  return (
    left.spaceUri === right.spaceUri && left.placementUri === right.placementUri
  )
}

export function sameRevision(left: Revision, right: Revision): boolean {
  return left.token === right.token && left.ordinal === right.ordinal
}

export function sameAudienceGrant(
  left: AudienceGrant,
  right: AudienceGrant,
): boolean {
  return (
    samePlacement(left.placement, right.placement) &&
    left.grant.grantId === right.grant.grantId &&
    left.grant.generation === right.grant.generation
  )
}

function sameDelivery(left: DeliveryKey, right: DeliveryKey): boolean {
  return (
    sameResource(left.resource, right.resource) &&
    sameAudienceGrant(left, right) &&
    sameRevision(left.revision, right.revision)
  )
}

export function publicationOpen(
  resource: ResourceKey,
  lifecycle: LifecycleDecision | undefined,
): boolean {
  return (
    lifecycle?.publication === 'open' &&
    sameResource(resource, lifecycle.resource)
  )
}

export function hasPlacementAuthority(
  resource: ResourceKey,
  placement: Placement,
  operation: PlacementAuthority['operation'],
  authority: PlacementAuthority | undefined,
): boolean {
  return (
    authority?.operation === operation &&
    sameResource(resource, authority.resource) &&
    samePlacement(placement, authority.placement)
  )
}

export type DeliveryEligibility =
  | 'ready'
  | 'discarded-stale'
  | 'frozen'
  | 'out-of-order'
  | 'already-delivered'
  | 'unknown-intent'

export function checkDelivery(
  state: PublicationState,
  key: DeliveryKey,
  lifecycle?: LifecycleDecision,
): DeliveryEligibility {
  if (
    !sameResource(state.resource, key.resource) ||
    !state.audience.some((audience) => sameAudienceGrant(audience, key))
  ) {
    return 'discarded-stale'
  }
  if (!publicationOpen(state.resource, lifecycle)) return 'frozen'

  const intent = state.intents.find((intent) => sameDelivery(intent.key, key))
  if (!intent) return 'unknown-intent'
  if (intent.status === 'successful') return 'already-delivered'

  const firstOutstanding = state.intents.find(
    (intent) =>
      intent.status !== 'successful' && sameAudienceGrant(intent.key, key),
  )
  return firstOutstanding === intent ? 'ready' : 'out-of-order'
}

export type DeliveryResult =
  | { readonly kind: Exclude<DeliveryEligibility, 'ready'> }
  | {
      readonly kind: 'failed'
      readonly state: PublicationState
    }
  | {
      readonly kind: 'successful'
      readonly state: PublicationState
      readonly confirmed: ConfirmedPublication
    }

// A discarded stale receipt has no local effect. A host could already hold a copy.
export function recordDelivery(
  state: PublicationState,
  key: DeliveryKey,
  outcome: 'successful' | 'failed',
  lifecycle?: LifecycleDecision,
): DeliveryResult {
  const eligibility = checkDelivery(state, key, lifecycle)
  if (eligibility !== 'ready') return { kind: eligibility }

  const intents = state.intents.map((intent) =>
    sameDelivery(intent.key, key)
      ? { key: intent.key, status: outcome }
      : intent,
  )
  if (outcome === 'failed') {
    return { kind: 'failed', state: { ...state, intents } }
  }

  const confirmed: ConfirmedPublication = {
    resource: key.resource,
    revision: key.revision,
    placement: key.placement,
    grant: key.grant,
  }
  return {
    kind: 'successful',
    state: { ...state, intents, confirmed: [...state.confirmed, confirmed] },
    confirmed,
  }
}

export interface PlacementDeliveryStatus {
  readonly revision: Revision
  readonly status: DeliveryStatus
}

export function viewPlacementStatus(
  state: PublicationState,
  placement: Placement,
  authority?: PlacementAuthority,
): readonly PlacementDeliveryStatus[] {
  if (
    !hasPlacementAuthority(state.resource, placement, 'view-status', authority)
  )
    return []

  const active = state.audience.find((audience) =>
    samePlacement(audience.placement, placement),
  )
  if (!active) return []

  return state.intents
    .filter((intent) => sameAudienceGrant(intent.key, active))
    .map(({ key, status }) => ({ revision: key.revision, status }))
}
