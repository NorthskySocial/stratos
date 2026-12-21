export interface ResourceKey {
  readonly sharedDid: string
  readonly resourceId: string
}

export interface Revision {
  readonly token: string
  readonly ordinal: number
}

export interface Grant {
  readonly grantId: string
  readonly generation: number
}

export interface LifecyclePolicy {
  readonly serving: 'eligible' | 'withheld'
  readonly editing: 'open' | 'frozen'
  readonly publication: 'open' | 'frozen'
}

export interface ResourceLifecycle {
  readonly resource: ResourceKey
  readonly status: 'active' | 'archived'
}

export interface PersonalPrivacyRequest {
  readonly kind: 'personal-privacy-requested'
  readonly resource: ResourceKey
  readonly subjectId: string
}

export interface ScopedPermission<Action extends string> {
  readonly resource: ResourceKey
  readonly action: Action
}

export interface GrantSnapshot {
  readonly resource: ResourceKey
  readonly audienceVersion: number
  readonly grants: readonly Grant[]
}

export interface MemberReadPath {
  readonly resource: ResourceKey
  readonly subjectId: string
  readonly spaceUri: string
  /** Identifies the direct or group entitlement supplied by membership policy. */
  readonly entitlementId: string
  readonly grant: Grant
}

export type AccessChange =
  | {
      readonly kind: 'member-departed'
      readonly withdrawnPath: MemberReadPath
    }
  | {
      readonly kind: 'grant-revoked'
      readonly resource: ResourceKey
      readonly grant: Grant
    }

export type DeletionScope =
  | { readonly kind: 'resource'; readonly resource: ResourceKey }
  | { readonly kind: 'repository'; readonly sharedDid: string }

export interface RetentionPolicy {
  readonly scope: DeletionScope
  readonly version: string
  readonly obligations: readonly string[]
}

/** Status of a cleanup task. Completion does not attest erasure or recall. */
export type CleanupStatus = 'pending' | 'failed' | 'complete' | 'retained'

export interface DeletionCleanup {
  readonly placements: CleanupStatus
  readonly attachments: CleanupStatus
  readonly backups: CleanupStatus
  readonly foreign: CleanupStatus
}

export type Tombstone =
  | { readonly kind: 'resource'; readonly resource: ResourceKey }
  | {
      readonly kind: 'repository'
      readonly sharedDid: string
      readonly decisionId: string
    }

export interface DeletionRecord {
  readonly tombstone: Tombstone
  readonly cleanup: DeletionCleanup
}

/**
 * Supplied by current authority, outside the restored capture. Tombstones must
 * govern every restorable capture. A shorter horizon requires separate policy.
 */
export interface TombstoneSnapshot {
  readonly sharedDid: string
  readonly deletions: readonly DeletionRecord[]
}

export interface RepositoryDeletionDecision {
  readonly kind: 'executed'
  readonly decisionId: string
  readonly sharedDid: string
  readonly action: { readonly kind: 'delete-repository' }
}
