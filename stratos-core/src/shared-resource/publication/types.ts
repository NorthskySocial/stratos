export interface ResourceKey {
  readonly sharedDid: string
  readonly resourceId: string
}

export interface Revision {
  readonly token: string
  readonly ordinal: number
}

export interface Placement {
  readonly spaceUri: string
  readonly placementUri: string
}

export interface Grant {
  readonly grantId: string
  readonly generation: number
}

export interface AudienceGrant {
  readonly placement: Placement
  readonly grant: Grant
}

export interface ConfirmedPublication extends AudienceGrant {
  readonly resource: ResourceKey
  readonly revision: Revision
}

export type Actor =
  | { readonly kind: 'human'; readonly did: string; readonly subjectId: string }
  | { readonly kind: 'application'; readonly appId: string }
  | { readonly kind: 'service'; readonly did: string }

export type Attribution = { readonly representedDid: string } & (
  | {
      readonly actor: Extract<Actor, { kind: 'application' }>
      readonly issuerDid: string
    }
  | {
      readonly actor: Exclude<Actor, { kind: 'application' }>
      readonly issuerDid?: string
    }
)

export interface LifecycleDecision {
  readonly resource: ResourceKey
  readonly serving: 'eligible' | 'withheld'
  readonly editing: 'open' | 'frozen'
  readonly publication: 'open' | 'frozen'
}

export interface EditAuthority {
  readonly resource: ResourceKey
  readonly attribution: Attribution
}

export interface AudienceReview {
  readonly resource: ResourceKey
  readonly attribution: Attribution
  readonly audienceVersion: number
  // Authority evidence of the audiences sufficiently disclosed to this editor.
  readonly reviewed: readonly AudienceGrant[]
}

export interface EditDecisions {
  readonly authority?: EditAuthority
  readonly lifecycle?: LifecycleDecision
  readonly review?: AudienceReview
}

export interface PlacementAuthority {
  readonly resource: ResourceKey
  readonly placement: Placement
  readonly operation: 'share' | 'unshare' | 'view-status'
}

export interface EditDraft {
  readonly expectedHead: Revision
  readonly audienceVersion: number
  readonly token: string
  readonly content: string
}

export interface AcceptedRevision {
  readonly revision: Revision
  readonly content: string
}

export interface EditEvent {
  readonly resource: ResourceKey
  readonly revision: Revision
  readonly attribution: Attribution
}

export interface DeliveryKey extends AudienceGrant {
  readonly resource: ResourceKey
  readonly revision: Revision
}

export type DeliveryStatus = 'pending' | 'successful' | 'failed'

export interface DeliveryIntent {
  readonly key: DeliveryKey
  readonly status: DeliveryStatus
}

// The transitions and their state are private to the authority.
export interface PublicationState {
  readonly resource: ResourceKey
  readonly audienceVersion: number
  readonly audience: readonly AudienceGrant[]
  readonly head: AcceptedRevision
  readonly revisions: readonly AcceptedRevision[]
  readonly edits: readonly EditEvent[]
  readonly intents: readonly DeliveryIntent[]
  readonly confirmed: readonly ConfirmedPublication[]
}
