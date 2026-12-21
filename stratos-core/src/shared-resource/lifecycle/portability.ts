import { formatSpaceUri, parseRecordUri } from '../../spaces/domain.js'
import {
  canAllocateResource,
  isPositiveSafeInteger,
  lifecyclePolicy,
  sameGrant,
  sameResource,
} from './transitions.js'
import type {
  Grant,
  ResourceKey,
  ResourceLifecycle,
  Revision,
  ScopedPermission,
  TombstoneSnapshot,
} from './types.js'

export interface ResourcePin {
  readonly resource: ResourceKey
  readonly revision: Revision
}

interface PublishedSelection {
  readonly pin: ResourcePin
  readonly state: string
  readonly attachmentIds: readonly string[]
}

interface ConfirmedPublication extends ResourcePin {
  readonly placement: {
    readonly spaceUri: string
    readonly placementUri: string
  }
  readonly grant: Grant
}

export interface ForkSource {
  readonly lifecycle: ResourceLifecycle
  readonly tombstones: TombstoneSnapshot | undefined
  readonly selected: PublishedSelection
  readonly confirmed: ConfirmedPublication | undefined
  // Current authorization for this exact selection, supplied by the read policy.
  readonly readable:
    | (ConfirmedPublication & {
        readonly attachmentIds: readonly string[]
        readonly sourceAttributionVisible: boolean
      })
    | undefined
  readonly permission: ScopedPermission<'fork'> | undefined
}

export interface ForkDestination {
  readonly resource: ResourceKey
  readonly firstToken: string
  // The destination authority reserves this unused key in the serialized workflow.
  readonly reservation: ScopedPermission<'create-fork'> | undefined
  readonly tombstones: TombstoneSnapshot | undefined
}

export interface ForkedResource {
  readonly kind: 'fork-created'
  readonly pin: ResourcePin
  readonly state: string
  readonly attachmentIds: readonly string[]
  readonly grants: readonly Grant[]
  /** Internal lineage. Use publicAttribution when rendering a public view. */
  readonly privateProvenance: ResourcePin
  readonly publicAttribution?: ResourcePin
}

function samePin(left: ResourcePin, right: ResourcePin): boolean {
  return (
    isPositiveSafeInteger(left.revision.ordinal) &&
    sameResource(left.resource, right.resource) &&
    left.revision.token === right.revision.token &&
    left.revision.ordinal === right.revision.ordinal
  )
}

function placementBelongsToSpace(
  placement: ConfirmedPublication['placement'],
): boolean {
  const record = parseRecordUri(placement.placementUri)
  if (!record.ok) return false
  const space = formatSpaceUri(record.value)
  return space.ok && space.value === placement.spaceUri
}

export function forkResource(
  source: ForkSource,
  destination: ForkDestination,
  attribution: 'private' | 'public',
): ForkedResource | { readonly kind: 'fork-refused' } {
  const { selected, readable, confirmed, permission } = source
  if (
    !confirmed ||
    !samePin(confirmed, selected.pin) ||
    !placementBelongsToSpace(confirmed.placement) ||
    !readable ||
    !samePin(readable, selected.pin) ||
    readable.placement.spaceUri !== confirmed.placement.spaceUri ||
    readable.placement.placementUri !== confirmed.placement.placementUri ||
    !sameGrant(readable.grant, confirmed.grant) ||
    permission?.action !== 'fork' ||
    !sameResource(permission.resource, selected.pin.resource) ||
    lifecyclePolicy(selected.pin.resource, source.lifecycle, source.tombstones)
      .serving !== 'eligible' ||
    sameResource(selected.pin.resource, destination.resource) ||
    destination.reservation?.action !== 'create-fork' ||
    !sameResource(destination.reservation.resource, destination.resource) ||
    !canAllocateResource(destination.resource, destination.tombstones)
  ) {
    return { kind: 'fork-refused' }
  }
  return {
    kind: 'fork-created',
    pin: {
      resource: destination.resource,
      revision: { token: destination.firstToken, ordinal: 1 },
    },
    state: selected.state,
    attachmentIds: selected.attachmentIds.filter((id) =>
      readable.attachmentIds.includes(id),
    ),
    grants: [],
    privateProvenance: selected.pin,
    ...(attribution === 'public' && readable.sourceAttributionVisible
      ? { publicAttribution: selected.pin }
      : {}),
  }
}

export interface RepositoryHead {
  readonly sharedDid: string
  readonly writableHost: string
  readonly generation: number
  readonly pins: readonly ResourcePin[]
}

export interface FencedHostHandover {
  readonly kind: 'source-fenced-destination-ready'
  readonly sharedDid: string
  readonly sourceHost: string
  readonly sourceGeneration: number
  readonly destinationHost: string
}

export type HostChangeOutcome =
  | { readonly kind: 'host-unchanged'; readonly head: RepositoryHead }
  | { readonly kind: 'host-changed'; readonly head: RepositoryHead }

export function changeRepositoryHost(
  head: RepositoryHead,
  handover: FencedHostHandover | undefined,
): HostChangeOutcome {
  if (
    handover?.kind !== 'source-fenced-destination-ready' ||
    handover.sharedDid !== head.sharedDid ||
    handover.sourceHost !== head.writableHost ||
    handover.sourceGeneration !== head.generation ||
    handover.destinationHost === head.writableHost ||
    !Number.isSafeInteger(head.generation + 1)
  ) {
    return { kind: 'host-unchanged', head }
  }
  return {
    kind: 'host-changed',
    head: {
      ...head,
      writableHost: handover.destinationHost,
      generation: head.generation + 1,
    },
  }
}

interface SuccessionScope {
  readonly original: ResourcePin
  readonly destination: ResourceKey
}

interface SuccessionAcceptance<Action extends string> {
  readonly kind: 'executed'
  readonly sharedDid: string
  readonly action: SuccessionScope & { readonly kind: Action }
}

export interface SuccessionEvidence {
  readonly sourceAcceptance?: SuccessionAcceptance<'accept-source-succession'>
  readonly destinationAcceptance?: SuccessionAcceptance<'accept-destination-succession'>
  readonly grantReview?: SuccessionScope
  readonly verifiedPrivateContinuity?: SuccessionScope
}

export type SuccessionRequirement =
  | 'source-acceptance'
  | 'destination-acceptance'
  | 'grant-review'
  | 'verified-private-continuity'

function matchesSuccession(
  scope: SuccessionScope,
  evidence: SuccessionScope | undefined,
): boolean {
  return (
    !!evidence &&
    samePin(scope.original, evidence.original) &&
    sameResource(scope.destination, evidence.destination)
  )
}

function acceptedSuccession<Action extends string>(
  scope: SuccessionScope,
  sharedDid: string,
  action: Action,
  acceptance: SuccessionAcceptance<Action> | undefined,
): boolean {
  return (
    acceptance?.kind === 'executed' &&
    acceptance.sharedDid === sharedDid &&
    acceptance.action.kind === action &&
    matchesSuccession(scope, acceptance.action)
  )
}

export interface SuccessionOutcome {
  readonly kind: 'same-did' | 'succession-gated'
  readonly original: ResourcePin
  readonly missing: readonly SuccessionRequirement[]
}

export function assessSuccession(
  original: ResourcePin,
  destination: ResourceKey,
  evidence: SuccessionEvidence,
): SuccessionOutcome {
  if (original.resource.sharedDid === destination.sharedDid) {
    return { kind: 'same-did', original, missing: [] }
  }
  const scope = { original, destination }
  const missing: SuccessionRequirement[] = []
  if (
    !acceptedSuccession(
      scope,
      original.resource.sharedDid,
      'accept-source-succession',
      evidence.sourceAcceptance,
    )
  ) {
    missing.push('source-acceptance')
  }
  if (
    !acceptedSuccession(
      scope,
      destination.sharedDid,
      'accept-destination-succession',
      evidence.destinationAcceptance,
    )
  ) {
    missing.push('destination-acceptance')
  }
  if (!matchesSuccession(scope, evidence.grantReview))
    missing.push('grant-review')
  if (!matchesSuccession(scope, evidence.verifiedPrivateContinuity)) {
    missing.push('verified-private-continuity')
  }
  return { kind: 'succession-gated', original, missing }
}
