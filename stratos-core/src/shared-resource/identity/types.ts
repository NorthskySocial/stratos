export interface ResourceKey {
  readonly sharedDid: string
  readonly resourceId: string
}

export interface RevisionIdentity {
  readonly token: string
  readonly ordinal: number
}

export interface RevisionReference {
  readonly resource: ResourceKey
  readonly revision: RevisionIdentity
}

export interface Placement {
  readonly spaceUri: string
  readonly placementUri: string
}

export interface GrantIdentity {
  readonly grantId: string
  readonly generation: number
}

export interface PlacementGrant {
  readonly placement: Placement
  readonly grant: GrantIdentity
}

export interface ConfirmedPublication
  extends RevisionReference, PlacementGrant {}

export interface Attachment {
  readonly reference: string
  readonly content: string
  readonly preview?: string
}

export interface ContentCandidate extends RevisionReference, PlacementGrant {
  readonly body: string
  readonly attachments: readonly Attachment[]
}

export interface PublicationFacts {
  readonly accepted: readonly RevisionReference[]
  readonly confirmed: readonly ConfirmedPublication[]
}

export interface PublicationAuthority {
  /** Supplies privately accepted lineage and confirmed bindings for this key. */
  readonly readPublicationFacts: (resource: ResourceKey) => PublicationFacts
}

export interface LifecycleDecision {
  readonly serving: 'eligible' | 'withheld'
  readonly editing: 'open' | 'frozen'
  readonly publication: 'open' | 'frozen'
}

export interface ResolutionInputs extends PublicationAuthority {
  readonly readLifecycle: (
    resource: ResourceKey,
  ) => LifecycleDecision | undefined
  readonly readCurrentGrants: (
    resource: ResourceKey,
    readerDid: string,
  ) => readonly PlacementGrant[]
  readonly readCandidates: (
    resource: ResourceKey,
  ) => readonly ContentCandidate[]
}

export interface VisibleRevision {
  readonly revision: RevisionIdentity
  readonly body: string
}

export type ReadResult<T> =
  { readonly kind: 'found'; readonly value: T } | { readonly kind: 'missing' }

export type LinkedRevisionResult =
  | { readonly kind: 'found'; readonly value: VisibleRevision }
  | { readonly kind: 'unavailable-dependency' }
