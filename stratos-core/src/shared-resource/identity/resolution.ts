import { parseRecordUri, parseSpaceUri } from '../../spaces/domain.js'
import type {
  ConfirmedPublication,
  ContentCandidate,
  LinkedRevisionResult,
  Placement,
  PlacementGrant,
  PublicationAuthority,
  PublicationFacts,
  ReadResult,
  ResolutionInputs,
  ResourceKey,
  RevisionIdentity,
  RevisionReference,
  VisibleRevision,
} from './types.js'

const MISSING = Object.freeze({ kind: 'missing' } as const)
const UNAVAILABLE_DEPENDENCY = Object.freeze({
  kind: 'unavailable-dependency',
} as const)

function sameResource(left: ResourceKey, right: ResourceKey): boolean {
  return (
    left.sharedDid === right.sharedDid && left.resourceId === right.resourceId
  )
}

function sameRevision(
  left: RevisionIdentity,
  right: RevisionIdentity,
): boolean {
  return left.token === right.token && left.ordinal === right.ordinal
}

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

function placementMatchesSpace(placement: Placement): boolean {
  const space = parseSpaceUri(placement.spaceUri)
  const record = parseRecordUri(placement.placementUri)
  return (
    space.ok &&
    record.ok &&
    space.value.spaceDid === record.value.spaceDid &&
    space.value.spaceType === record.value.spaceType &&
    space.value.skey === record.value.skey
  )
}

function indexByResource<T extends RevisionReference>(
  entries: readonly T[],
): Map<string, Map<string, T[]>> {
  const index = new Map<string, Map<string, T[]>>()
  for (const entry of entries) {
    const { sharedDid, resourceId } = entry.resource
    let resources = index.get(sharedDid)
    if (!resources) {
      resources = new Map()
      index.set(sharedDid, resources)
    }
    const matches = resources.get(resourceId)
    if (matches) matches.push(entry)
    else resources.set(resourceId, [entry])
  }
  return index
}

/** Rebuild a lookup from a private authority snapshot supplied by the caller. */
export function buildPublicationView(
  facts: PublicationFacts,
): PublicationAuthority {
  const snapshot = structuredClone(facts)
  const accepted = indexByResource(snapshot.accepted)
  const confirmed = indexByResource(snapshot.confirmed)
  return {
    readPublicationFacts: ({ sharedDid, resourceId }) => ({
      accepted: accepted.get(sharedDid)?.get(resourceId) ?? [],
      confirmed: confirmed.get(sharedDid)?.get(resourceId) ?? [],
    }),
  }
}

export function resolveConfirmedPublications(
  resource: ResourceKey,
  facts: PublicationFacts,
): readonly ConfirmedPublication[] {
  const acceptedByToken = new Map<string, RevisionIdentity>()
  const acceptedByOrdinal = new Map<number, RevisionIdentity>()
  for (const entry of facts.accepted) {
    if (!sameResource(resource, entry.resource)) continue
    const { token, ordinal } = entry.revision
    const tokenMatch = acceptedByToken.get(token)
    const ordinalMatch = acceptedByOrdinal.get(ordinal)
    if (!isPositiveSafeInteger(ordinal)) return []
    if (tokenMatch && !sameRevision(tokenMatch, entry.revision)) return []
    if (ordinalMatch && !sameRevision(ordinalMatch, entry.revision)) return []
    acceptedByToken.set(token, entry.revision)
    acceptedByOrdinal.set(ordinal, entry.revision)
  }

  const confirmed: ConfirmedPublication[] = []
  for (const binding of facts.confirmed) {
    if (!sameResource(resource, binding.resource)) continue
    const accepted = acceptedByToken.get(binding.revision.token)
    if (!accepted || !sameRevision(accepted, binding.revision)) return []
    if (!isPositiveSafeInteger(binding.grant.generation)) return []
    if (!placementMatchesSpace(binding.placement)) return []
    confirmed.push(binding)
  }
  return confirmed
}

function sameGrantPath(left: PlacementGrant, right: PlacementGrant): boolean {
  return (
    left.placement.spaceUri === right.placement.spaceUri &&
    left.placement.placementUri === right.placement.placementUri &&
    left.grant.grantId === right.grant.grantId
  )
}

function samePlacementGrant(
  left: PlacementGrant,
  right: PlacementGrant,
): boolean {
  return (
    sameGrantPath(left, right) &&
    left.grant.generation === right.grant.generation
  )
}

function hasCurrentGrant(
  binding: ConfirmedPublication,
  grants: readonly PlacementGrant[],
): boolean {
  const current = grants.filter((grant) => sameGrantPath(binding, grant))
  // Conflicting generations invalidate this path while other grants can still apply.
  return (
    current.length > 0 &&
    current.every(
      (grant) => binding.grant.generation === grant.grant.generation,
    )
  )
}

function sameContent(left: ContentCandidate, right: ContentCandidate): boolean {
  return (
    left.body === right.body &&
    left.attachments.length === right.attachments.length &&
    left.attachments.every((attachment, index) => {
      const other = right.attachments[index]
      return (
        attachment.reference === other.reference &&
        attachment.content === other.content &&
        attachment.preview === other.preview
      )
    })
  )
}

function readCandidate(
  inputs: ResolutionInputs,
  readerDid: string,
  resource: ResourceKey,
  acceptsRevision: (revision: RevisionIdentity) => boolean,
): ContentCandidate | undefined {
  if (inputs.readLifecycle(resource)?.serving !== 'eligible') return undefined

  const confirmed = resolveConfirmedPublications(
    resource,
    inputs.readPublicationFacts(resource),
  ).filter((binding) => acceptsRevision(binding.revision))
  if (confirmed.length === 0) return undefined

  const grants = inputs.readCurrentGrants(resource, readerDid)
  const readable = confirmed.filter((binding) =>
    hasCurrentGrant(binding, grants),
  )
  if (readable.length === 0) return undefined

  const highestOrdinal = readable.reduce(
    (highest, binding) => Math.max(highest, binding.revision.ordinal),
    0,
  )
  const latest = readable.filter(
    (binding) => binding.revision.ordinal === highestOrdinal,
  )

  const candidates = inputs
    .readCandidates(resource)
    .filter(
      (candidate) =>
        sameResource(candidate.resource, resource) &&
        latest.some(
          (binding) =>
            sameRevision(binding.revision, candidate.revision) &&
            samePlacementGrant(binding, candidate),
        ),
    )
  const first = candidates.at(0)
  if (!first) return undefined

  // Multiple readable placements for a revision must describe the same content.
  const conflicting = candidates.some(
    (candidate) => !sameContent(candidate, first),
  )
  return conflicting ? undefined : first
}

function visibleRevision(
  candidate: ContentCandidate | undefined,
): ReadResult<VisibleRevision> {
  if (!candidate) return MISSING
  const { token, ordinal } = candidate.revision
  return {
    kind: 'found',
    value: { revision: { token, ordinal }, body: candidate.body },
  }
}

function readExactCandidate(
  inputs: ResolutionInputs,
  readerDid: string,
  reference: RevisionReference,
): ContentCandidate | undefined {
  return readCandidate(inputs, readerDid, reference.resource, (revision) =>
    sameRevision(revision, reference.revision),
  )
}

export function readExactRevision(
  inputs: ResolutionInputs,
  readerDid: string,
  reference: RevisionReference,
): ReadResult<VisibleRevision> {
  return visibleRevision(readExactCandidate(inputs, readerDid, reference))
}

export function readLatestRevision(
  inputs: ResolutionInputs,
  readerDid: string,
  resource: ResourceKey,
): ReadResult<VisibleRevision> {
  return visibleRevision(readCandidate(inputs, readerDid, resource, () => true))
}

function readMedia(
  inputs: ResolutionInputs,
  readerDid: string,
  reference: RevisionReference,
  attachmentReference: string,
  field: 'content' | 'preview',
): ReadResult<string> {
  const candidate = readExactCandidate(inputs, readerDid, reference)
  const matches = candidate?.attachments.filter(
    (attachment) => attachment.reference === attachmentReference,
  )
  if (matches?.length !== 1) return MISSING
  const value = matches[0][field]
  return value === undefined ? MISSING : { kind: 'found', value }
}

export function readAttachment(
  inputs: ResolutionInputs,
  readerDid: string,
  reference: RevisionReference,
  attachmentReference: string,
): ReadResult<string> {
  return readMedia(inputs, readerDid, reference, attachmentReference, 'content')
}

export function readPreview(
  inputs: ResolutionInputs,
  readerDid: string,
  reference: RevisionReference,
  attachmentReference: string,
): ReadResult<string> {
  return readMedia(inputs, readerDid, reference, attachmentReference, 'preview')
}

export function readLinkedRevision(
  inputs: ResolutionInputs,
  readerDid: string,
  target: RevisionReference,
): LinkedRevisionResult {
  const result = readExactRevision(inputs, readerDid, target)
  return result.kind === 'found' ? result : UNAVAILABLE_DEPENDENCY
}
