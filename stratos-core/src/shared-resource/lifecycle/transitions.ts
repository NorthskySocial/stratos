import type {
  AccessChange,
  DeletionCleanup,
  DeletionRecord,
  DeletionScope,
  Grant,
  GrantSnapshot,
  LifecyclePolicy,
  MemberReadPath,
  PersonalPrivacyRequest,
  RepositoryDeletionDecision,
  ResourceKey,
  ResourceLifecycle,
  RetentionPolicy,
  ScopedPermission,
  Tombstone,
  TombstoneSnapshot,
} from './types.js'

const CLOSED: LifecyclePolicy = {
  serving: 'withheld',
  editing: 'frozen',
  publication: 'frozen',
}
const ARCHIVED: LifecyclePolicy = { ...CLOSED, serving: 'eligible' }
const ACTIVE: LifecyclePolicy = {
  serving: 'eligible',
  editing: 'open',
  publication: 'open',
}
const PENDING_CLEANUP: DeletionCleanup = {
  placements: 'pending',
  attachments: 'pending',
  backups: 'pending',
  foreign: 'pending',
}

export const sameResource = (left: ResourceKey, right: ResourceKey): boolean =>
  left.sharedDid === right.sharedDid && left.resourceId === right.resourceId

export function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

function validGrant(grant: Grant): boolean {
  return isPositiveSafeInteger(grant.generation)
}

export const sameGrant = (left: Grant, right: Grant): boolean =>
  validGrant(left) &&
  left.grantId === right.grantId &&
  left.generation === right.generation

function validGrantSnapshot(
  resource: ResourceKey,
  snapshot: GrantSnapshot | undefined,
): snapshot is GrantSnapshot {
  return (
    !!snapshot &&
    sameResource(resource, snapshot.resource) &&
    isPositiveSafeInteger(snapshot.audienceVersion) &&
    snapshot.grants.every(validGrant)
  )
}

function sameReadPath(left: MemberReadPath, right: MemberReadPath): boolean {
  return (
    sameResource(left.resource, right.resource) &&
    left.subjectId === right.subjectId &&
    left.spaceUri === right.spaceUri &&
    left.entitlementId === right.entitlementId &&
    sameGrant(left.grant, right.grant)
  )
}

function hasCurrentDeletionState(
  resource: ResourceKey,
  snapshot: TombstoneSnapshot | undefined,
): snapshot is TombstoneSnapshot {
  return snapshot?.sharedDid === resource.sharedDid
}

function deleted(resource: ResourceKey, snapshot: TombstoneSnapshot): boolean {
  return snapshot.deletions.some(({ tombstone }) =>
    tombstone.kind === 'repository'
      ? tombstone.sharedDid === resource.sharedDid
      : sameResource(tombstone.resource, resource),
  )
}

export function lifecyclePolicy(
  resource: ResourceKey,
  state: ResourceLifecycle | undefined,
  current: TombstoneSnapshot | undefined,
): LifecyclePolicy {
  if (
    !state ||
    !sameResource(resource, state.resource) ||
    !hasCurrentDeletionState(resource, current) ||
    deleted(resource, current)
  ) {
    return CLOSED
  }
  return state.status === 'archived' ? ARCHIVED : ACTIVE
}

export function consumeAccessChange(
  resource: ResourceKey,
  current: GrantSnapshot | undefined,
  paths: readonly MemberReadPath[],
  change: AccessChange,
): {
  readonly grants: readonly Grant[]
  readonly paths: readonly MemberReadPath[]
} {
  const changedGrant =
    change.kind === 'grant-revoked' ? change.grant : change.withdrawnPath.grant
  if (!validGrantSnapshot(resource, current) || !validGrant(changedGrant)) {
    return { grants: [], paths: [] }
  }
  // A matching revoked grant in an alleged current snapshot is stale.
  if (
    change.kind === 'grant-revoked' &&
    sameResource(change.resource, resource) &&
    current.grants.some((grant) => sameGrant(grant, change.grant))
  ) {
    return { grants: [], paths: [] }
  }
  const remainingPaths = paths.filter((path) => {
    if (!sameResource(resource, path.resource)) return false
    if (
      change.kind === 'member-departed' &&
      sameReadPath(path, change.withdrawnPath)
    ) {
      return false
    }
    return current.grants.some((grant) => sameGrant(grant, path.grant))
  })
  return { grants: current.grants, paths: remainingPaths }
}

export type ArchiveOutcome =
  | { readonly kind: 'unchanged'; readonly state: ResourceLifecycle }
  | {
      readonly kind: 'archived' | 'restored'
      readonly state: ResourceLifecycle
    }

export function archiveResource(
  state: ResourceLifecycle,
  permission: ScopedPermission<'manage-archive'> | undefined,
  current: TombstoneSnapshot | undefined,
): ArchiveOutcome {
  if (
    permission?.action !== 'manage-archive' ||
    !sameResource(permission.resource, state.resource) ||
    lifecyclePolicy(state.resource, state, current).editing !== 'open'
  ) {
    return { kind: 'unchanged', state }
  }
  return { kind: 'archived', state: { ...state, status: 'archived' } }
}

export function restoreArchive(
  state: ResourceLifecycle,
  permission: ScopedPermission<'manage-archive'> | undefined,
  current: TombstoneSnapshot | undefined,
  grants: GrantSnapshot | undefined,
): ArchiveOutcome {
  if (
    state.status !== 'archived' ||
    permission?.action !== 'manage-archive' ||
    !sameResource(permission.resource, state.resource) ||
    !validGrantSnapshot(state.resource, grants) ||
    lifecyclePolicy(state.resource, state, current).serving !== 'eligible'
  ) {
    return { kind: 'unchanged', state }
  }
  return { kind: 'restored', state: { ...state, status: 'active' } }
}

export function requestPersonalPrivacy(
  resource: ResourceKey,
  subjectId: string,
): PersonalPrivacyRequest {
  return { kind: 'personal-privacy-requested', resource, subjectId }
}

function sameScope(left: DeletionScope, right: DeletionScope): boolean {
  if (left.kind === 'resource') {
    return (
      right.kind === 'resource' && sameResource(left.resource, right.resource)
    )
  }
  return right.kind === 'repository' && left.sharedDid === right.sharedDid
}

export type RetentionDisclosure =
  | { readonly kind: 'retention-unavailable' }
  | { readonly kind: 'retention-disclosed'; readonly policy: RetentionPolicy }

export function discloseRetention(
  scope: DeletionScope,
  policy: RetentionPolicy | undefined,
): RetentionDisclosure {
  if (!policy || !sameScope(scope, policy.scope))
    return { kind: 'retention-unavailable' }
  return {
    kind: 'retention-disclosed',
    policy: {
      scope,
      version: policy.version,
      obligations: [...policy.obligations],
    },
  }
}

function currentDisclosure(
  scope: DeletionScope,
  reviewed: RetentionDisclosure | undefined,
  policy: RetentionPolicy | undefined,
): boolean {
  if (reviewed?.kind !== 'retention-disclosed' || !policy) return false
  return (
    sameScope(scope, reviewed.policy.scope) &&
    sameScope(scope, policy.scope) &&
    reviewed.policy.version === policy.version &&
    reviewed.policy.obligations.length === policy.obligations.length &&
    reviewed.policy.obligations.every(
      (obligation, index) => obligation === policy.obligations[index],
    )
  )
}

export type DeletionOutcome =
  | {
      readonly kind: 'unchanged'
      readonly current: TombstoneSnapshot | undefined
    }
  | {
      readonly kind: 'deletion-accepted'
      readonly current: TombstoneSnapshot
      readonly record: DeletionRecord
    }

function acceptDeletion(
  current: TombstoneSnapshot,
  tombstone: Tombstone,
): DeletionOutcome {
  const record = { tombstone, cleanup: PENDING_CLEANUP }
  return {
    kind: 'deletion-accepted',
    current: { ...current, deletions: [...current.deletions, record] },
    record,
  }
}

export function deleteResource(
  resource: ResourceKey,
  permission: ScopedPermission<'delete-resource'> | undefined,
  current: TombstoneSnapshot | undefined,
  reviewed: RetentionDisclosure | undefined,
  policy: RetentionPolicy | undefined,
): DeletionOutcome {
  const scope = { kind: 'resource', resource } as const
  if (
    permission?.action !== 'delete-resource' ||
    !sameResource(permission.resource, resource) ||
    !hasCurrentDeletionState(resource, current) ||
    deleted(resource, current) ||
    !currentDisclosure(scope, reviewed, policy)
  ) {
    return { kind: 'unchanged', current }
  }
  return acceptDeletion(current, scope)
}

export function deleteRepository(
  sharedDid: string,
  decision: RepositoryDeletionDecision | undefined,
  current: TombstoneSnapshot | undefined,
  reviewed: RetentionDisclosure | undefined,
  policy: RetentionPolicy | undefined,
): DeletionOutcome {
  const scope = { kind: 'repository', sharedDid } as const
  if (
    decision?.kind !== 'executed' ||
    decision.sharedDid !== sharedDid ||
    decision.action.kind !== 'delete-repository' ||
    current?.sharedDid !== sharedDid ||
    current.deletions.some(
      ({ tombstone }) =>
        tombstone.kind === 'repository' && tombstone.sharedDid === sharedDid,
    ) ||
    !currentDisclosure(scope, reviewed, policy)
  ) {
    return { kind: 'unchanged', current }
  }
  return acceptDeletion(current, { ...scope, decisionId: decision.decisionId })
}

export function canAllocateResource(
  resource: ResourceKey,
  current: TombstoneSnapshot | undefined,
): boolean {
  return (
    hasCurrentDeletionState(resource, current) && !deleted(resource, current)
  )
}

export function recordCleanup(
  current: TombstoneSnapshot,
  scope: DeletionScope,
  cleanup: DeletionCleanup,
): TombstoneSnapshot {
  const index = current.deletions.findIndex(({ tombstone }) =>
    sameScope(tombstone, scope),
  )
  const existing = current.deletions[index]
  if (!existing) return current
  const deletions = current.deletions.slice()
  deletions[index] = { tombstone: existing.tombstone, cleanup }
  return { ...current, deletions }
}

export function restoreCapturedResource(
  capture: ResourceLifecycle,
  tombstones: TombstoneSnapshot | undefined,
  current: ResourceLifecycle | undefined,
): ResourceLifecycle | undefined {
  if (
    lifecyclePolicy(capture.resource, current, tombstones).serving ===
    'withheld'
  )
    return undefined
  return current
}
