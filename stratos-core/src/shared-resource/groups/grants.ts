export type { GroupView, RoleChange } from './types.js'
import type {
  GroupView,
  RoleChange,
  EntitlementChange,
  RoleChangeResult,
} from './types.js'
import { z } from 'zod'
import {
  identifierSchema,
  groupIdSchema,
  humanActorSchema,
  actorSchema,
  grantRefSchema,
  rolesSchema,
  scopedRoleSchema,
  entitlementDecisionSchema,
  withdrawalDecisionSchema,
  notificationDecisionSchema,
  accessActionSchema,
  listSchema,
  entitlementSchema,
  profileSchema,
  membershipSchema,
  membershipIdentitySchema,
  profileIdentitySchema,
  entitlementIdentitySchema,
} from './types.js'
import type {
  AccessPath,
  Action,
  Actor,
  GrantRef,
  GroupGrant,
  GroupId,
  GroupMembership,
  GroupState,
  GroupProfile,
  HumanActor,
  MembershipNotice,
  Role,
  ScopedRole,
  SpaceEntitlement,
} from './types.js'

const ACTIONS_BY_ROLE: Readonly<Record<Role, readonly Action[]>> = {
  reader: ['read'],
  contributor: ['contribute'],
  publisher: ['publish', 'expand-audience'],
  manager: ['manage-membership', 'expand-audience'],
}

// Stored state starts here; only lane operations extend it.
export function emptyGroupState(): GroupState {
  return { groups: [], memberships: [], activeGrants: [] }
}

export function validGrantRef(value: unknown): boolean {
  return grantRefSchema.safeParse(value).success
}
export function copyPermission(value: unknown): ScopedRole | undefined {
  return scopedRoleSchema.safeParse(value).data
}
export function copyList<T, U>(
  values: readonly T[],
  copy: (value: T) => U | undefined,
): readonly U[] | undefined {
  return listSchema(z.custom<T>().transform(copy).nonoptional()).safeParse(
    values,
  ).data
}
// Keep untouched entries by reference when updating a stored collection.
export function indexedRows<T>(rows: readonly T[]): T[] {
  const result: T[] = []
  for (let index = 0; index < rows.length; index++) {
    if (Object.hasOwn(rows, index)) result.push(rows[index])
  }
  return result
}

export function presentRows<T extends object>(
  rows: readonly (T | null)[],
): T[] {
  return indexedRows(rows).filter(
    (row): row is T => typeof row === 'object' && row !== null,
  )
}

export function sameHuman(left: HumanActor, right: HumanActor): boolean {
  const a = humanActorSchema.safeParse(left).data
  const b = humanActorSchema.safeParse(right).data
  return !!a && !!b && a.did === b.did && a.subjectId === b.subjectId
}

export function sameGrant(left: GrantRef, right: GrantRef): boolean {
  const a = grantRefSchema.safeParse(left).data
  const b = grantRefSchema.safeParse(right).data
  return !!a && !!b && a.grantId === b.grantId && a.generation === b.generation
}

export function sameOrderedValues<T>(
  left: readonly T[],
  right: readonly T[],
  sameValue: (left: T, right: T) => boolean,
): boolean {
  if (left.length !== right.length) return false

  for (let index = 0; index < left.length; index += 1) {
    if (
      !Object.hasOwn(left, index) ||
      !Object.hasOwn(right, index) ||
      !sameValue(left[index], right[index])
    ) {
      return false
    }
  }
  return true
}

// Equal rows are one fact. Conflicting rows with the same identity supply no fact.
export function resolveFact<T extends object>(
  rows: readonly T[],
  sameIdentity: (row: T) => boolean,
  sameValue: (left: T, right: T) => boolean,
  schema: z.ZodType<T>,
): T | undefined {
  let first: T | undefined
  for (const row of presentRows(rows)) {
    if (!sameIdentity(row)) continue
    const fact = schema.safeParse(row).data
    if (!fact || (first && !sameValue(first, fact))) return undefined
    first = fact
  }
  return first
}

function distinctFacts<T extends object>(
  rows: readonly T[],
  sameIdentity: (left: T, right: T) => boolean,
  sameValue: (left: T, right: T) => boolean,
  schema: z.ZodType<T>,
): T[] {
  const present = presentRows(rows)
  return present.flatMap((row, index) => {
    const matchesIdentity = (other: T) => sameIdentity(row, other)
    if (present.findIndex(matchesIdentity) !== index) return []
    const fact = resolveFact(present, matchesIdentity, sameValue, schema)
    return fact === undefined ? [] : [fact]
  })
}

function sameEntitlementIdentity(
  left: Pick<SpaceEntitlement, 'grant'>,
  right: Pick<SpaceEntitlement, 'grant'>,
): boolean {
  const a = entitlementIdentitySchema.safeParse(left).data
  const b = entitlementIdentitySchema.safeParse(right).data
  return !!a && !!b && sameGrant(a.grant, b.grant)
}

function sameEntitlement(
  left: SpaceEntitlement,
  right: SpaceEntitlement,
): boolean {
  if (
    left.spaceUri !== right.spaceUri ||
    !sameOrderedValues(left.roles, right.roles, (a, b) => a === b)
  ) {
    return false
  }
  return left.kind === 'direct'
    ? right.kind === 'direct' && sameHuman(left.grantee, right.grantee)
    : right.kind === 'group' && left.groupId === right.groupId
}

function sameMembershipIdentity(
  left: Pick<GroupMembership, 'groupId' | 'member'>,
  right: Pick<GroupMembership, 'groupId' | 'member'>,
): boolean {
  const a = membershipIdentitySchema.safeParse(left).data
  const b = membershipIdentitySchema.safeParse(right).data
  return !!a && !!b && a.groupId === b.groupId && sameHuman(a.member, b.member)
}

function sameMembership(
  left: GroupMembership,
  right: GroupMembership,
): boolean {
  return (
    left.publicOptIn === right.publicOptIn &&
    sameOrderedValues(left.roles, right.roles, sameScopedRole)
  )
}

// Resolve the scope and grantee from the trusted decision for this reference.
const addEntitlementInput = z.object({
  reference: grantRefSchema,
  authorize: z.custom<(reference: GrantRef) => SpaceEntitlement | undefined>(
    (value) => typeof value === 'function',
  ),
})

export function addEntitlement(
  state: GroupState,
  inputReference: GrantRef,
  inputAuthorize: (reference: GrantRef) => SpaceEntitlement | undefined,
): EntitlementChange {
  const input = addEntitlementInput.safeParse({
    reference: inputReference,
    authorize: inputAuthorize,
  })
  if (!input.success) return { kind: 'rejected', state, intents: [] }
  const { reference, authorize } = input.data

  if (
    presentRows(state.activeGrants).some((entry) =>
      sameEntitlementIdentity(entry, { grant: reference }),
    )
  )
    return { kind: 'rejected', state, intents: [] }

  const authorized = entitlementDecisionSchema.safeParse(
    authorize({ ...reference }),
  ).data
  if (
    !authorized ||
    !sameGrant(authorized.grant, reference) ||
    (authorized.kind === 'group' && !findGroup(state, authorized.groupId))
  )
    return { kind: 'rejected', state, intents: [] }

  return {
    kind: 'added',
    state: {
      ...state,
      activeGrants: [...indexedRows(state.activeGrants), authorized],
    },
    intents: [],
  }
}

const withdrawEntitlementInput = z.object({
  reference: grantRefSchema,
  authorize: z.custom<(entitlement: SpaceEntitlement) => boolean | undefined>(
    (value) => typeof value === 'function',
  ),
})

export function withdrawEntitlement(
  state: GroupState,
  inputReference: GrantRef,
  inputAuthorize: (entitlement: SpaceEntitlement) => boolean | undefined,
): EntitlementChange {
  const input = withdrawEntitlementInput.safeParse({
    reference: inputReference,
    authorize: inputAuthorize,
  })
  if (!input.success) return { kind: 'rejected', state, intents: [] }
  const { reference, authorize } = input.data

  const entitlement = resolveFact(
    state.activeGrants,
    (entry) => sameEntitlementIdentity(entry, { grant: reference }),
    sameEntitlement,
    entitlementSchema,
  )
  if (
    !entitlement ||
    withdrawalDecisionSchema.safeParse(authorize(entitlement)).data !== true
  ) {
    return { kind: 'rejected', state, intents: [] }
  }
  return {
    kind: 'withdrawn',
    state: {
      ...state,
      activeGrants: indexedRows(state.activeGrants).filter(
        (entry) => !sameEntitlementIdentity(entry, { grant: reference }),
      ),
    },
    intents: [],
  }
}

const findMembershipInput = z.object({
  groupId: groupIdSchema,
  actor: humanActorSchema,
})

export function findMembership(
  state: GroupState,
  inputGroupId: GroupId,
  inputActor: HumanActor,
): GroupMembership | undefined {
  const input = findMembershipInput.safeParse({
    groupId: inputGroupId,
    actor: inputActor,
  })
  if (!input.success) return undefined
  const { groupId, actor } = input.data

  if (!findGroup(state, groupId)) return undefined
  return resolveFact(
    state.memberships,
    (membership) =>
      sameMembershipIdentity(membership, { groupId, member: actor }),
    sameMembership,
    membershipSchema,
  )
}

export function findGroup(
  state: GroupState,
  inputGroupId: GroupId,
): GroupProfile | undefined {
  const groupId = groupIdSchema.safeParse(inputGroupId).data
  if (!groupId) return undefined
  return resolveFact(
    state.groups,
    (row) => profileIdentitySchema.safeParse(row).data?.groupId === groupId,
    (left, right) =>
      left.name === right.name &&
      left.listed === right.listed &&
      left.membershipVisibility === right.membershipVisibility &&
      left.meaningVersion === right.meaningVersion,
    profileSchema,
  )
}

function hasGroupRole(
  membership: GroupMembership,
  grant: GroupGrant,
  role: Role,
): boolean {
  return (
    grant.roles.includes(role) &&
    membership.roles.some(
      (entry) => entry.spaceUri === grant.spaceUri && entry.role === role,
    )
  )
}

const currentAccessPathsInput = z.object({
  actor: actorSchema,
  spaceUri: identifierSchema,
  action: accessActionSchema,
})

export function currentAccessPaths(
  state: GroupState,
  inputActor: Actor,
  inputSpaceUri: string,
  inputAction: Exclude<Action, 'manage-membership'>,
): AccessPath[] {
  const input = currentAccessPathsInput.safeParse({
    actor: inputActor,
    spaceUri: inputSpaceUri,
    action: inputAction,
  })
  if (!input.success) return []
  const { actor, spaceUri, action } = input.data

  if (actor.kind !== 'human') return []

  const paths: AccessPath[] = []
  for (const grant of distinctFacts(
    state.activeGrants,
    sameEntitlementIdentity,
    sameEntitlement,
    entitlementSchema,
  )) {
    if (grant.spaceUri !== spaceUri) continue
    const roles = grant.roles.filter((role) =>
      ACTIONS_BY_ROLE[role].includes(action),
    )
    if (grant.kind === 'direct') {
      if (roles.length > 0 && sameHuman(grant.grantee, actor)) {
        paths.push({ kind: 'direct', grant: grant.grant })
      }
      continue
    }
    const membership = findMembership(state, grant.groupId, actor)
    if (
      membership &&
      roles.some((role) => hasGroupRole(membership, grant, role))
    ) {
      paths.push({
        kind: 'group',
        groupId: grant.groupId,
        grant: grant.grant,
      })
    }
  }
  return paths
}

function managedGrants(
  state: GroupState,
  actor: HumanActor,
  groupId: GroupId,
  spaceUri: string,
): GroupGrant[] {
  const membership = findMembership(state, groupId, actor)
  if (!membership) return []
  return distinctFacts(
    state.activeGrants,
    sameEntitlementIdentity,
    sameEntitlement,
    entitlementSchema,
  ).filter(
    (grant): grant is GroupGrant =>
      grant.kind === 'group' &&
      grant.groupId === groupId &&
      grant.spaceUri === spaceUri &&
      hasGroupRole(membership, grant, 'manager'),
  )
}

const canManageMembershipInput = z.object({
  actor: humanActorSchema,
  groupId: groupIdSchema,
  spaceUri: identifierSchema,
})

export function canManageMembership(
  state: GroupState,
  inputActor: HumanActor,
  inputGroupId: GroupId,
  inputSpaceUri: string,
): boolean {
  const input = canManageMembershipInput.safeParse({
    actor: inputActor,
    groupId: inputGroupId,
    spaceUri: inputSpaceUri,
  })
  if (!input.success) return false
  const { actor, groupId, spaceUri } = input.data

  return managedGrants(state, actor, groupId, spaceUri).length > 0
}

const grantablePathsInput = z.object({
  actor: humanActorSchema,
  groupId: groupIdSchema,
  permission: scopedRoleSchema,
})

export function grantablePaths(
  state: GroupState,
  inputActor: HumanActor,
  inputGroupId: GroupId,
  inputPermission: ScopedRole,
): GrantRef[] {
  const input = grantablePathsInput.safeParse({
    actor: inputActor,
    groupId: inputGroupId,
    permission: inputPermission,
  })
  if (!input.success) return []
  const { actor, groupId, permission } = input.data

  return managedGrants(state, actor, groupId, permission.spaceUri)
    .filter((grant) => grant.roles.includes(permission.role))
    .map((grant) => grant.grant)
}

const leaveGroupInput = z.object({
  actor: humanActorSchema,
  groupId: groupIdSchema,
})

export function leaveGroup(
  state: GroupState,
  inputActor: HumanActor,
  inputGroupId: GroupId,
): GroupState {
  const input = leaveGroupInput.safeParse({
    actor: inputActor,
    groupId: inputGroupId,
  })
  if (!input.success) return state
  const { actor, groupId } = input.data

  const membership = findMembership(state, groupId, actor)
  if (!membership) return state
  return {
    ...state,
    memberships: indexedRows(state.memberships).filter(
      (entry) => !sameMembershipIdentity(entry, membership),
    ),
  }
}

export function sameScopedRole(left: ScopedRole, right: ScopedRole): boolean {
  const a = scopedRoleSchema.safeParse(left).data
  const b = scopedRoleSchema.safeParse(right).data
  return !!a && !!b && a.spaceUri === b.spaceUri && a.role === b.role
}

const changeMembershipRolesInput = z.object({
  manager: humanActorSchema,
  groupId: groupIdSchema,
  member: humanActorSchema,
  spaceUri: identifierSchema,
  roles: rolesSchema,
  shouldNotify: z.custom<(change: RoleChange) => boolean>(
    (value) => typeof value === 'function',
  ),
})

export function changeMembershipRoles(
  state: GroupState,
  inputManager: HumanActor,
  inputGroupId: GroupId,
  inputMember: HumanActor,
  inputSpaceUri: string,
  inputRoles: readonly Role[],
  inputShouldNotify: (change: RoleChange) => boolean,
): RoleChangeResult {
  const input = changeMembershipRolesInput.safeParse({
    manager: inputManager,
    groupId: inputGroupId,
    member: inputMember,
    spaceUri: inputSpaceUri,
    roles: inputRoles,
    shouldNotify: inputShouldNotify,
  })
  if (!input.success) return { kind: 'rejected', state, intents: [] }
  const { manager, groupId, member, spaceUri, roles, shouldNotify } = input.data

  const membership = findMembership(state, groupId, member)
  if (!membership || !canManageMembership(state, manager, groupId, spaceUri)) {
    return { kind: 'rejected', state, intents: [] }
  }
  const previous = membership.roles
    .filter((entry) => entry.spaceUri === spaceUri)
    .map((entry) => entry.role)
  const next = [...new Set(roles)]
  const added = next.filter((role) => !previous.includes(role))
  if (
    added.some(
      (role) =>
        grantablePaths(state, manager, groupId, { spaceUri, role }).length ===
        0,
    )
  ) {
    return { kind: 'rejected', state, intents: [] }
  }
  if (added.length === 0 && previous.every((role) => next.includes(role))) {
    return { kind: 'unchanged', state, intents: [] }
  }

  const updated = {
    groupId: membership.groupId,
    member: membership.member,
    publicOptIn: membership.publicOptIn,
    roles: [
      ...membership.roles
        .filter((entry) => entry.spaceUri !== spaceUri)
        .map(({ spaceUri, role }) => ({ spaceUri, role })),
      ...next.map((role) => ({ spaceUri, role })),
    ],
  }
  const decision = notificationDecisionSchema.safeParse(
    shouldNotify({
      groupId,
      member: { ...member },
      spaceUri,
      previous,
      next,
    }),
  )
  if (!decision.success) return { kind: 'rejected', state, intents: [] }
  const intents: MembershipNotice[] = decision.data
    ? [{ kind: 'roles-changed', groupId, recipientDid: member.did, spaceUri }]
    : []
  const rows = indexedRows(state.memberships)
  const firstMatch = rows.findIndex((entry) =>
    sameMembershipIdentity(entry, membership),
  )
  return {
    kind: 'changed',
    state: {
      ...state,
      memberships: rows.flatMap((entry, index) => {
        if (index === firstMatch) return [updated]
        return sameMembershipIdentity(entry, membership) ? [] : [entry]
      }),
    },
    intents,
  }
}

const viewGroupInput = z.object({
  viewer: actorSchema,
  groupId: groupIdSchema,
})

export function viewGroup(
  state: GroupState,
  inputViewer: Actor,
  inputGroupId: GroupId,
): GroupView | undefined {
  const input = viewGroupInput.safeParse({
    viewer: inputViewer,
    groupId: inputGroupId,
  })
  if (!input.success) return undefined
  const { viewer, groupId } = input.data

  const group = findGroup(state, groupId)
  if (!group) return undefined

  const inside =
    viewer.kind === 'human' &&
    findMembership(state, groupId, viewer) !== undefined
  if (!inside && !group.listed) return undefined

  return {
    profile: { groupId, name: group.name },
    memberDids: distinctFacts(
      state.memberships,
      sameMembershipIdentity,
      sameMembership,
      membershipSchema,
    )
      .filter(
        (entry) =>
          entry.groupId === groupId &&
          (inside ||
            (group.membershipVisibility === 'public' && entry.publicOptIn)),
      )
      .map((entry) => entry.member.did),
  }
}
