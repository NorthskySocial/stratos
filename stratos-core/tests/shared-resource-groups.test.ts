import * as schema from '../src/shared-resource/groups/types.js'
import * as fc from 'fast-check'
import type { ZodType } from 'zod'
import { describe, expect, it } from 'vitest'
import {
  addEntitlement,
  copyList,
  copyPermission,
  emptyGroupState,
  presentRows,
  indexedRows,
  validGrantRef,
  canManageMembership,
  changeMembershipRoles,
  currentAccessPaths,
  findMembership,
  findGroup,
  leaveGroup,
  sameGrant,
  sameHuman,
  sameScopedRole,
  grantablePaths,
  sameOrderedValues,
  viewGroup,
  withdrawEntitlement,
} from '../src/shared-resource/groups/grants.js'
import {
  acceptInvitation,
  issueInvitation,
  previewInvitation,
  revokeInvitation,
  type InvitationOffer,
  type InvitationPreview,
  type InvitationState,
} from '../src/shared-resource/groups/invitations.js'
import type {
  AccessPath,
  Actor,
  DirectGrant,
  GrantRef,
  GroupGrant,
  GroupId,
  GroupMembership,
  GroupProfile,
  GroupState,
  HumanActor,
  Invitation,
  Role,
  RoleChange,
  ScopedRole,
  SpaceEntitlement,
} from '../src/shared-resource/groups/types.js'

const rei: HumanActor = { kind: 'human', did: 'did:plc:rei', subjectId: 'rei' }
const asuka: HumanActor = {
  kind: 'human',
  did: 'did:plc:asuka',
  subjectId: 'asuka',
}
const shinji: HumanActor = {
  kind: 'human',
  did: 'did:plc:shinji',
  subjectId: 'shinji',
}
const nerv = 'group-1' as GroupId
const wille = 'group-2' as GroupId
const tokyo = 'at:space/did:plc:misato/zone.stratos.space.feed/tokyo'
const hakone = 'at:space/did:plc:misato/zone.stratos.space.feed/hakone'

const tokyoGrant: GroupGrant = {
  kind: 'group',
  groupId: nerv,
  grant: { grantId: 'tokyo', generation: 1 },
  spaceUri: tokyo,
  roles: ['reader', 'contributor', 'publisher', 'manager'],
}
const hakoneGrant: GroupGrant = {
  ...tokyoGrant,
  grant: { grantId: 'hakone', generation: 1 },
  spaceUri: hakone,
}
const reiGrant: DirectGrant = {
  kind: 'direct',
  spaceUri: tokyo,
  grantee: rei,
  grant: { grantId: 'rei', generation: 1 },
  roles: ['reader'],
}
const initial: GroupState = {
  groups: [
    {
      groupId: nerv,
      name: 'Nerv',
      listed: true,
      membershipVisibility: 'private',
      meaningVersion: 1,
    },
    {
      groupId: wille,
      name: 'Wille',
      listed: false,
      membershipVisibility: 'private',
      meaningVersion: 1,
    },
  ],
  memberships: [
    {
      groupId: nerv,
      member: rei,
      roles: [
        { spaceUri: tokyo, role: 'reader' },
        { spaceUri: hakone, role: 'reader' },
      ],
      publicOptIn: false,
    },
    {
      groupId: nerv,
      member: asuka,
      roles: [{ spaceUri: tokyo, role: 'reader' }],
      publicOptIn: false,
    },
    {
      groupId: wille,
      member: shinji,
      roles: [{ spaceUri: tokyo, role: 'reader' }],
      publicOptIn: false,
    },
  ],
  activeGrants: [tokyoGrant, hakoneGrant, reiGrant],
}

it('enumerates only own object rows within array bounds', () => {
  const rows = new Array<HumanActor | null>(1)
  Object.setPrototypeOf(rows, [rei])
  rows.push(null, 5 as unknown as HumanActor, asuka)
  const checked = new Proxy(rows, {
    getOwnPropertyDescriptor(target, key) {
      const index = Number(key)
      if (index < 0 || index >= target.length)
        throw new RangeError('outside row bounds')
      return Reflect.getOwnPropertyDescriptor(target, key)
    },
  })
  expect(presentRows(checked)).toStrictEqual([asuka])
})

describe('current group grants', () => {
  it('preserves overlapping paths and scopes a reused group to each space', () => {
    const paths = currentAccessPaths(initial, rei, tokyo, 'read')
    expect(paths).toEqual([
      { kind: 'group', groupId: nerv, grant: tokyoGrant.grant },
      { kind: 'direct', grant: { grantId: 'rei', generation: 1 } },
    ])
    expect(currentAccessPaths(initial, rei, hakone, 'read')).toEqual([
      { kind: 'group', groupId: nerv, grant: hakoneGrant.grant },
    ])
    expect(currentAccessPaths(initial, asuka, hakone, 'read')).toEqual([])
    const withdrawn = withdrawEntitlement(
      initial,
      tokyoGrant.grant,
      (entry) => {
        expect(entry).toEqual(tokyoGrant)
        return sameGrant(entry.grant, tokyoGrant.grant)
      },
    )
    expect(withdrawn).toMatchObject({ kind: 'withdrawn', intents: [] })
    expect(currentAccessPaths(withdrawn.state, rei, tokyo, 'read')).toEqual(
      paths.slice(1),
    )
    expect(currentAccessPaths(initial, rei, tokyo, 'read')).toEqual(paths)
  })

  it('adds only trusted entitlements and keeps the other path on exact direct withdrawal', () => {
    const empty = { ...initial, activeGrants: [] }
    const groupAdded = addEntitlement(empty, tokyoGrant.grant, () => tokyoGrant)
    expect(groupAdded).toMatchObject({ kind: 'added', intents: [] })
    const directAdded = addEntitlement(
      groupAdded.state,
      reiGrant.grant,
      () => reiGrant,
    )
    expect(directAdded).toMatchObject({ kind: 'added', intents: [] })
    expect(currentAccessPaths(directAdded.state, rei, tokyo, 'read')).toEqual([
      { kind: 'group', groupId: nerv, grant: tokyoGrant.grant },
      { kind: 'direct', grant: reiGrant.grant },
    ])
    expect(empty.activeGrants).toEqual([])
    const withdrawn = withdrawEntitlement(
      directAdded.state,
      reiGrant.grant,
      (entry) => entry.kind === 'direct',
    )
    expect(withdrawn.kind).toBe('withdrawn')
    expect(currentAccessPaths(withdrawn.state, rei, tokyo, 'read')).toEqual([
      { kind: 'group', groupId: nerv, grant: tokyoGrant.grant },
    ])
    expect(
      currentAccessPaths(directAdded.state, rei, tokyo, 'read'),
    ).toHaveLength(2)
  })

  it('withdraws every equal entitlement and preserves the independent direct path', () => {
    const copy: GroupGrant = {
      ...tokyoGrant,
      grant: { ...tokyoGrant.grant },
      roles: [...tokyoGrant.roles],
    }
    expect(copy).toEqual(tokyoGrant)
    expect(copy).not.toBe(tokyoGrant)
    for (const duplicate of [copy, tokyoGrant]) {
      const state = {
        ...initial,
        activeGrants: [tokyoGrant, duplicate, reiGrant],
      }
      const before = structuredClone(state)
      expect(currentAccessPaths(state, rei, tokyo, 'read')).toEqual([
        { kind: 'group', groupId: nerv, grant: tokyoGrant.grant },
        { kind: 'direct', grant: reiGrant.grant },
      ])
      const result = withdrawEntitlement(state, tokyoGrant.grant, (entry) => {
        expect(entry).toEqual(tokyoGrant)
        return true
      })
      expect(result).toEqual({
        kind: 'withdrawn',
        state: { ...state, activeGrants: [reiGrant] },
        intents: [],
      })
      expect(
        result.state.activeGrants.some((entry) =>
          sameGrant(entry.grant, tokyoGrant.grant),
        ),
      ).toBe(false)
      expect(currentAccessPaths(result.state, rei, tokyo, 'read')).toEqual([
        { kind: 'direct', grant: reiGrant.grant },
      ])
      expect(state).toEqual(before)
    }
  })

  it('rejects unknown, stale and unauthorized entitlement changes without effects', () => {
    const stale = { ...tokyoGrant.grant, generation: 2 }
    const unknown = { ...tokyoGrant.grant, grantId: 'unknown' }
    const noDecision = () => undefined
    const mustNotAuthorize = () => {
      throw new Error('unexpected authorization request')
    }
    for (const rejected of [
      withdrawEntitlement(initial, stale, mustNotAuthorize),
      withdrawEntitlement(initial, unknown, mustNotAuthorize),
      withdrawEntitlement(initial, tokyoGrant.grant, noDecision),
      withdrawEntitlement(initial, tokyoGrant.grant, () => false),
      addEntitlement(initial, stale, () => tokyoGrant),
      addEntitlement(initial, unknown, () => tokyoGrant),
      addEntitlement(initial, unknown, noDecision),
      addEntitlement(initial, unknown, () => ({
        ...tokyoGrant,
        grant: unknown,
        groupId: 'missing' as GroupId,
      })),
      addEntitlement(initial, tokyoGrant.grant, mustNotAuthorize),
    ]) {
      expect(rejected).toEqual({
        kind: 'rejected',
        state: initial,
        intents: [],
      })
      expect(rejected.state).toBe(initial)
    }
  })

  it.each([0, 1.5, -1, Number.MAX_SAFE_INTEGER + 1])(
    'denies direct and group authority for generation %s',
    (generation) => {
      for (const entitlement of [reiGrant, tokyoGrant]) {
        const invalid: SpaceEntitlement = {
          ...entitlement,
          grant: { ...entitlement.grant, generation },
        }
        const corrupted = { ...initial, activeGrants: [invalid] }
        expect(currentAccessPaths(corrupted, rei, tokyo, 'read')).toEqual([])
        expect(
          addEntitlement(initial, invalid.grant, () => invalid).state,
        ).toBe(initial)
        expect(
          withdrawEntitlement(corrupted, invalid.grant, () => true).state,
        ).toBe(corrupted)
        const valid = { ...initial, activeGrants: [entitlement] }
        expect(currentAccessPaths(valid, rei, tokyo, 'read')).toHaveLength(1)
      }
      const state = {
        ...beforeIssue,
        groups: {
          ...managed,
          activeGrants: [
            { ...tokyoGrant, grant: { ...tokyoGrant.grant, generation } },
          ],
        },
      }
      expect(canManageMembership(state.groups, rei, nerv, tokyo)).toBe(false)
      expect(canManageMembership(managed, rei, nerv, tokyo)).toBe(true)
      expect(issueInvitation(state, rei, offer, nowMs)).toEqual({
        kind: 'rejected',
        state,
      })
    },
  )

  it('removes only the departing member’s group paths', () => {
    const departed = leaveGroup(initial, rei, nerv)
    expect(departed.activeGrants).toBe(initial.activeGrants)
    expect(currentAccessPaths(departed, rei, tokyo, 'read')).toEqual([
      { kind: 'direct', grant: { grantId: 'rei', generation: 1 } },
    ])
    expect(currentAccessPaths(departed, rei, hakone, 'read')).toEqual([])
    expect(currentAccessPaths(departed, asuka, tokyo, 'read')).toEqual([
      { kind: 'group', groupId: nerv, grant: tokyoGrant.grant },
    ])
    expect(leaveGroup(departed, rei, nerv)).toBe(departed)
  })

  it.each([
    ['nested', { ...shinji, nestedGroupIds: [wille, nerv] }],
    ['external', { ...shinji, externalGroupIds: [nerv] }],
  ])('denies a %s group claim', (_claim, actor) => {
    expect(currentAccessPaths(initial, actor, tokyo, 'read')).toEqual([])
  })

  it('matches both fields of a grant reference', () => {
    expect(sameGrant(tokyoGrant.grant, { ...tokyoGrant.grant })).toBe(true)
    expect(
      sameGrant(tokyoGrant.grant, { ...tokyoGrant.grant, generation: 2 }),
    ).toBe(false)
    expect(
      sameGrant(tokyoGrant.grant, { ...tokyoGrant.grant, grantId: 'other' }),
    ).toBe(false)
  })

  it('requires a read path even for a member or service operator', () => {
    const memberOnly = { ...initial, activeGrants: [tokyoGrant, hakoneGrant] }
    const operator: Actor = { kind: 'service', did: rei.did }
    expect(
      currentAccessPaths(
        memberOnly,
        { ...rei, subjectId: 'different' },
        tokyo,
        'read',
      ),
    ).toEqual([])
    expect(currentAccessPaths(memberOnly, operator, tokyo, 'read')).toEqual([])
    expect(
      currentAccessPaths(
        memberOnly,
        { ...rei, did: 'did:plc:other' },
        tokyo,
        'read',
      ),
    ).toEqual([])
    expect(
      currentAccessPaths(
        {
          ...memberOnly,
          activeGrants: [{ ...tokyoGrant, roles: ['publisher'] }],
        },
        rei,
        tokyo,
        'read',
      ),
    ).toEqual([])
  })
})

const managed: GroupState = {
  ...initial,
  memberships: [
    ...initial.memberships.filter((entry) => entry.member !== rei),
    {
      groupId: nerv,
      member: rei,
      roles: [{ spaceUri: tokyo, role: 'manager' }],
      publicOptIn: false,
    },
  ],
  activeGrants: [tokyoGrant, hakoneGrant],
}
const noNotice = () => false

describe('scoped responsibilities', () => {
  it.each([
    ['manager', ['expand-audience'], true],
    ['publisher', ['publish', 'expand-audience'], false],
    ['contributor', ['contribute'], false],
    ['reader', ['read'], false],
  ] as const)(
    'checks the %s role independently for each action and scope',
    (role, actions, canManage) => {
      const state: GroupState = {
        ...managed,
        memberships: [
          {
            groupId: nerv,
            member: rei,
            roles: [{ spaceUri: tokyo, role }],
            publicOptIn: false,
          },
        ],
      }
      const allActions = [
        'read',
        'contribute',
        'publish',
        'expand-audience',
      ] as const
      expect(
        allActions.filter(
          (action) => currentAccessPaths(state, rei, tokyo, action).length > 0,
        ),
      ).toEqual(actions)
      expect(
        allActions.flatMap((action) =>
          currentAccessPaths(state, rei, hakone, action),
        ),
      ).toEqual([])
      expect(canManageMembership(state, rei, nerv, tokyo)).toBe(canManage)
      expect(canManageMembership(state, rei, nerv, hakone)).toBe(false)
      expect(canManageMembership(state, rei, wille, tokyo)).toBe(false)
    },
  )

  it('changes existing roles once and sends only a policy-approved scoped intent', () => {
    const result = changeMembershipRoles(
      managed,
      rei,
      nerv,
      asuka,
      tokyo,
      ['publisher'],
      (change) => {
        expect(change).toEqual({
          groupId: nerv,
          member: asuka,
          spaceUri: tokyo,
          previous: ['reader'],
          next: ['publisher'],
        })
        return true
      },
    )
    expect(result.kind).toBe('changed')
    expect(result.intents).toEqual([
      {
        kind: 'roles-changed',
        groupId: nerv,
        recipientDid: asuka.did,
        spaceUri: tokyo,
      },
    ])
    expect(result.state.memberships).toHaveLength(managed.memberships.length)
    expect(
      currentAccessPaths(result.state, asuka, tokyo, 'publish'),
    ).toHaveLength(1)
    expect(currentAccessPaths(result.state, asuka, tokyo, 'read')).toEqual([])
    const silent = changeMembershipRoles(
      result.state,
      rei,
      nerv,
      asuka,
      tokyo,
      [],
      noNotice,
    )
    expect(silent).toMatchObject({ kind: 'changed', intents: [] })
    expect(currentAccessPaths(silent.state, asuka, tokyo, 'publish')).toEqual(
      [],
    )
    expect(currentAccessPaths(managed, asuka, tokyo, 'read')).toHaveLength(1)
  })

  it('preserves other scopes and skips notices for rejected and unchanged operations', () => {
    const shouldNotRun = () => {
      throw new Error('unexpected notification policy call')
    }
    const mixed: GroupState = {
      ...managed,
      memberships: managed.memberships.map((entry) =>
        entry.member === asuka
          ? {
              ...entry,
              roles: [...entry.roles, { spaceUri: hakone, role: 'reader' }],
            }
          : entry,
      ),
    }
    const threeRoles: Role[] = ['publisher', 'contributor', 'reader']
    const result = changeMembershipRoles(
      mixed,
      rei,
      nerv,
      asuka,
      tokyo,
      threeRoles,
      noNotice,
    )
    expect(
      currentAccessPaths(result.state, asuka, hakone, 'read'),
    ).toHaveLength(1)
    const unchanged = changeMembershipRoles(
      result.state,
      rei,
      nerv,
      asuka,
      tokyo,
      [...threeRoles].reverse(),
      shouldNotRun,
    )
    expect(unchanged).toEqual({
      kind: 'unchanged',
      state: result.state,
      intents: [],
    })
    expect(unchanged.state).toBe(result.state)
    const ungrantable: GroupState = {
      ...managed,
      activeGrants: [{ ...tokyoGrant, roles: ['manager', 'reader'] }],
    }
    for (const [rejected, unchangedState] of [
      [
        changeMembershipRoles(
          mixed,
          rei,
          nerv,
          asuka,
          hakone,
          [],
          shouldNotRun,
        ),
        mixed,
      ],
      [
        changeMembershipRoles(mixed, asuka, nerv, rei, tokyo, [], shouldNotRun),
        mixed,
      ],
      [
        changeMembershipRoles(
          mixed,
          rei,
          nerv,
          shinji,
          tokyo,
          [],
          shouldNotRun,
        ),
        mixed,
      ],
      [
        changeMembershipRoles(
          ungrantable,
          rei,
          nerv,
          asuka,
          tokyo,
          ['publisher'],
          shouldNotRun,
        ),
        ungrantable,
      ],
    ] as const) {
      expect(rejected).toMatchObject({ kind: 'rejected', intents: [] })
      expect(rejected.state).toBe(unchangedState)
    }
  })
})

const beforeIssue: InvitationState = { groups: managed, invitations: [] }
const nowMs = 1_800_000_000_000
const offer: InvitationOffer = {
  invitationId: 'nerv-invite-1',
  recipientDid: shinji.did,
  groupId: nerv,
  permissions: [
    { spaceUri: tokyo, role: 'reader' },
    { spaceUri: tokyo, role: 'contributor' },
  ],
  expiresAtMs: nowMs + 1000,
}

function pendingInvitation() {
  const issued = issueInvitation(beforeIssue, rei, offer, nowMs)
  expect(issued.kind).toBe('issued')
  const { state } = issued
  const preview = previewInvitation(state, shinji, offer.invitationId, nowMs)
  if (!preview) throw new Error('missing invitation preview')
  return { state, preview }
}

describe('group invitations', () => {
  it('grants only the reviewed roles to the trusted recipient on acceptance', () => {
    const { state, preview } = pendingInvitation()
    expect(currentAccessPaths(state.groups, shinji, tokyo, 'read')).toEqual([])
    expect(preview).toMatchObject({
      invitationId: offer.invitationId,
      inviterDid: rei.did,
      recipientDid: shinji.did,
      groupId: nerv,
      meaningVersion: 1,
      expiresAtMs: offer.expiresAtMs,
      permissions: offer.permissions.map((permission) => ({
        ...permission,
        grants: [tokyoGrant.grant],
      })),
    })
    const recipient = {
      kind: 'human' as const,
      did: shinji.did,
      subjectId: shinji.subjectId,
    }
    const expectedMember: HumanActor = {
      kind: 'human',
      did: shinji.did,
      subjectId: shinji.subjectId,
    }
    const accepted = acceptInvitation(
      state,
      recipient,
      offer.invitationId,
      preview,
      offer.expiresAtMs - 1,
    )
    expect(accepted.kind).toBe('accepted')
    recipient.did = 'did:plc:kaworu'
    recipient.subjectId = 'kaworu'
    expect(accepted.state.invitations[0]?.status).toBe('accepted')
    expect(accepted.state.groups.memberships.at(-1)).toEqual({
      groupId: nerv,
      member: expectedMember,
      roles: offer.permissions,
      publicOptIn: false,
    })
    expect(
      currentAccessPaths(accepted.state.groups, expectedMember, tokyo, 'read'),
    ).toEqual([{ kind: 'group', groupId: nerv, grant: tokyoGrant.grant }])
    expect(
      currentAccessPaths(accepted.state.groups, recipient, tokyo, 'read'),
    ).toEqual([])
    expect(
      currentAccessPaths(accepted.state.groups, shinji, tokyo, 'contribute'),
    ).toHaveLength(1)
    expect(
      currentAccessPaths(accepted.state.groups, shinji, tokyo, 'publish'),
    ).toEqual([])
    expect(accepted.intents).toEqual([
      {
        kind: 'membership-accepted',
        groupId: nerv,
        recipientDid: shinji.did,
        spaceUri: tokyo,
      },
    ])
    const retry = acceptInvitation(
      accepted.state,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(retry).toEqual({
      kind: 'rejected',
      state: accepted.state,
      intents: [],
    })
    expect(retry.state).toBe(accepted.state)
  })

  it('keeps issued permissions and accepted rights independent of mutable offer input', () => {
    const permissions: { spaceUri: string; role: Role; metadata?: string }[] = [
      { spaceUri: tokyo, role: 'reader', metadata: 'caller-only' },
    ]
    const reader = [{ spaceUri: tokyo, role: 'reader' }]
    const issued = issueInvitation(
      beforeIssue,
      rei,
      { ...offer, permissions },
      nowMs,
    )
    expect(issued.kind).toBe('issued')
    const originalRole = permissions[0]
    originalRole.role = 'publisher'
    permissions.push({ spaceUri: tokyo, role: 'contributor' })
    expect(issued.state.invitations[0]?.permissions).toEqual(reader)
    const preview = previewInvitation(
      issued.state,
      shinji,
      offer.invitationId,
      nowMs,
    )
    if (!preview) throw new Error('missing invitation preview')
    const accepted = acceptInvitation(
      issued.state,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(accepted.kind).toBe('accepted')
    permissions.splice(0, permissions.length, {
      spaceUri: tokyo,
      role: 'publisher',
    })
    originalRole.spaceUri = hakone
    expect(accepted.state.invitations[0]?.permissions).toEqual(reader)
    expect(accepted.state.groups.memberships.at(-1)?.roles).toEqual(reader)
    expect(
      currentAccessPaths(accepted.state.groups, shinji, tokyo, 'read'),
    ).toHaveLength(1)
    expect(
      currentAccessPaths(accepted.state.groups, shinji, tokyo, 'publish'),
    ).toEqual([])
    expect(
      currentAccessPaths(accepted.state.groups, shinji, tokyo, 'contribute'),
    ).toEqual([])
  })

  it('rejects an accepted invitation after the recipient leaves before expiry', () => {
    const { state, preview } = pendingInvitation()
    const accepted = acceptInvitation(
      state,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(accepted.kind).toBe('accepted')
    const departed = {
      ...accepted.state,
      groups: leaveGroup(accepted.state.groups, shinji, nerv),
    }
    expect(currentAccessPaths(departed.groups, shinji, tokyo, 'read')).toEqual(
      [],
    )
    expect(
      departed.groups.memberships.some(
        (entry) => entry.groupId === nerv && entry.member.did === shinji.did,
      ),
    ).toBe(false)
    const retry = acceptInvitation(
      departed,
      shinji,
      offer.invitationId,
      preview,
      nowMs + 1,
    )
    expect(retry).toEqual({ kind: 'rejected', state: departed, intents: [] })
    expect(retry.state).toBe(departed)
  })

  it('rejects wrong recipients and expired or revoked invitations without effects', () => {
    const { state, preview } = pendingInvitation()
    const deniedRevocation = revokeInvitation(state, asuka, offer.invitationId)
    expect(deniedRevocation).toEqual({ kind: 'rejected', state })
    const revoked = revokeInvitation(state, rei, offer.invitationId)
    expect(revoked.kind).toBe('revoked')
    expect(revoked.state.invitations[0]?.status).toBe('revoked')
    for (const [snapshot, recipient, instant] of [
      [state, asuka, nowMs],
      [state, shinji, offer.expiresAtMs],
      [state, shinji, nowMs + 0.5],
      [revoked.state, shinji, nowMs],
    ] as const) {
      expect(
        previewInvitation(snapshot, recipient, offer.invitationId, instant),
      ).toBeUndefined()
      const rejected = acceptInvitation(
        snapshot,
        recipient,
        offer.invitationId,
        preview,
        instant,
      )
      expect(rejected).toEqual({
        kind: 'rejected',
        state: snapshot,
        intents: [],
      })
      expect(rejected.state).toBe(snapshot)
    }
  })

  it('refuses issuance outside the inviter’s current delegation and rejects duplicate IDs', () => {
    const { state } = pendingInvitation()
    const outsideScope = {
      ...offer,
      permissions: [
        ...offer.permissions,
        { spaceUri: hakone, role: 'reader' as const },
      ],
    }
    for (const [snapshot, inviter, requested] of [
      [beforeIssue, asuka, offer],
      [beforeIssue, rei, outsideScope],
      [beforeIssue, rei, { ...offer, permissions: [] }],
      [beforeIssue, rei, { ...offer, expiresAtMs: Infinity }],
      [state, rei, offer],
    ] as const) {
      const rejected = issueInvitation(snapshot, inviter, requested, nowMs)
      expect(rejected.kind).toBe('rejected')
      expect(rejected.state).toBe(snapshot)
    }
  })

  it('rechecks current inviter rights for every offered permission', () => {
    const { state, preview } = pendingInvitation()
    const demoted = changeMembershipRoles(
      managed,
      rei,
      nerv,
      rei,
      tokyo,
      ['publisher'],
      noNotice,
    )
    expect(demoted.kind).toBe('changed')
    const narrowed: GroupState = {
      ...managed,
      activeGrants: [{ ...tokyoGrant, roles: ['manager', 'reader'] }],
    }
    for (const groups of [demoted.state, narrowed]) {
      const snapshot = { ...state, groups }
      expect(
        acceptInvitation(snapshot, shinji, offer.invitationId, preview, nowMs),
      ).toEqual({
        kind: 'rejected',
        state: snapshot,
        intents: [],
      })
      expect(
        previewInvitation(snapshot, shinji, offer.invitationId, nowMs),
      ).toBeUndefined()
    }
  })

  it('requires a fresh review after the meaning changes, then accepts the current offer', () => {
    const { state, preview } = pendingInvitation()
    const changed: InvitationState = {
      ...state,
      groups: {
        ...state.groups,
        groups: state.groups.groups.map((group) =>
          group.groupId === nerv ? { ...group, meaningVersion: 2 } : group,
        ),
      },
      invitations: state.invitations.map((invitation) => ({
        ...invitation,
        permissions: [{ spaceUri: tokyo, role: 'publisher' }],
      })),
    }
    const required = acceptInvitation(
      changed,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(required.kind).toBe('review-required')
    expect(required.state).toBe(changed)
    expect(required.intents).toEqual([])
    expect(
      currentAccessPaths(required.state.groups, shinji, tokyo, 'publish'),
    ).toEqual([])
    const fresh = previewInvitation(changed, shinji, offer.invitationId, nowMs)
    if (!fresh || required.kind !== 'review-required')
      throw new Error('missing current meaning')
    expect(required.preview).toEqual(fresh)
    const accepted = acceptInvitation(
      changed,
      shinji,
      offer.invitationId,
      fresh,
      nowMs,
    )
    expect(accepted.kind).toBe('accepted')
    expect(
      currentAccessPaths(accepted.state.groups, shinji, tokyo, 'publish'),
    ).toHaveLength(1)
    expect(
      currentAccessPaths(accepted.state.groups, shinji, tokyo, 'read'),
    ).toEqual([])
  })

  it('requires a fresh review when only the meaning version changes', () => {
    const { state, preview } = pendingInvitation()
    const changed = {
      ...state,
      groups: {
        ...state.groups,
        groups: state.groups.groups.map((entry) =>
          entry.groupId === nerv
            ? { ...entry, meaningVersion: entry.meaningVersion + 1 }
            : entry,
        ),
      },
    }
    const required = acceptInvitation(
      changed,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(required).toMatchObject({
      kind: 'review-required',
      preview: { ...preview, meaningVersion: 2 },
      intents: [],
    })
    expect(required.state).toBe(changed)
  })

  it('requires a fresh review when only one offered role changes', () => {
    const { state, preview } = pendingInvitation()
    const changed: InvitationState = {
      ...state,
      invitations: state.invitations.map((entry) => ({
        ...entry,
        permissions: entry.permissions.map((permission) =>
          permission.role === 'contributor'
            ? { ...permission, role: 'publisher' }
            : permission,
        ),
      })),
    }
    const required = acceptInvitation(
      changed,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(required).toMatchObject({
      kind: 'review-required',
      preview: {
        ...preview,
        permissions: preview.permissions.map((permission) =>
          permission.role === 'contributor'
            ? { ...permission, role: 'publisher' }
            : permission,
        ),
      },
      intents: [],
    })
    expect(required.state).toBe(changed)
  })

  it('accepts permutations of the same permissions and complete grant references', () => {
    const secondPath = {
      ...tokyoGrant,
      grant: { grantId: 'tokyo-secondary', generation: 2 },
    }
    const { state } = pendingInvitation()
    const parallel = {
      ...state,
      groups: {
        ...state.groups,
        activeGrants: [tokyoGrant, secondPath, hakoneGrant],
      },
    }
    const preview = previewInvitation(
      parallel,
      shinji,
      offer.invitationId,
      nowMs,
    )
    if (!preview) throw new Error('missing invitation preview')
    expect(preview.permissions[0].grants).toEqual([
      tokyoGrant.grant,
      secondPath.grant,
    ])
    const permuted: InvitationState = {
      groups: {
        ...parallel.groups,
        activeGrants: [...parallel.groups.activeGrants].reverse(),
      },
      invitations: parallel.invitations.map((entry) => ({
        ...entry,
        permissions: [...entry.permissions].reverse(),
      })),
    }
    const accepted = acceptInvitation(
      permuted,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(accepted.kind).toBe('accepted')
    expect(
      currentAccessPaths(accepted.state.groups, shinji, tokyo, 'read'),
    ).toHaveLength(2)
  })

  it('requires a fresh review when a different grant is replaced by a duplicate', () => {
    const secondary = {
      ...tokyoGrant,
      grant: { grantId: 'tokyo-secondary', generation: 2 },
    }
    const { state } = pendingInvitation()
    const parallel = {
      ...state,
      groups: { ...state.groups, activeGrants: [tokyoGrant, secondary] },
    }
    const preview = previewInvitation(
      parallel,
      shinji,
      offer.invitationId,
      nowMs,
    )
    if (!preview) throw new Error('missing invitation preview')
    const stale = {
      ...preview,
      permissions: preview.permissions.map((permission) => ({
        ...permission,
        grants: [tokyoGrant.grant, tokyoGrant.grant],
      })),
    }
    const beforeRequired = structuredClone({ parallel, shinji, stale, nowMs })
    const required = acceptInvitation(
      parallel,
      shinji,
      offer.invitationId,
      stale,
      nowMs,
    )
    expect(required).toMatchObject({
      kind: 'review-required',
      preview,
      intents: [],
    })
    expect(required.state).toBe(parallel)
    expect({ parallel, shinji, stale, nowMs }).toEqual(beforeRequired)

    const duplicate = {
      ...parallel,
      groups: { ...parallel.groups, activeGrants: [tokyoGrant, tokyoGrant] },
    }
    const beforeReverse = structuredClone({ duplicate, shinji, preview, nowMs })
    const reverse = acceptInvitation(
      duplicate,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(reverse).toMatchObject({
      kind: 'review-required',
      preview: {
        ...stale,
        permissions: stale.permissions.map((permission) => ({
          ...permission,
          grants: [tokyoGrant.grant],
        })),
      },
      intents: [],
    })
    expect(reverse.state).toBe(duplicate)
    expect({ duplicate, shinji, preview, nowMs }).toEqual(beforeReverse)
  })

  it('requires a fresh review when a grant uses a new generation with the same ID', () => {
    const { state, preview } = pendingInvitation()
    const rotatedGrant = {
      ...tokyoGrant,
      grant: { ...tokyoGrant.grant, generation: 2 },
    }
    const changed = {
      ...state,
      groups: { ...state.groups, activeGrants: [rotatedGrant, hakoneGrant] },
    }
    const required = acceptInvitation(
      changed,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(required.kind).toBe('review-required')
    expect(required.state).toBe(changed)
    expect(required.intents).toEqual([])
  })

  it('rejects a second invitation to the same group after the first is accepted', () => {
    const { state, preview } = pendingInvitation()
    const second = { ...offer, invitationId: 'nerv-invite-2' }
    const both = issueInvitation(state, rei, second, nowMs).state
    const accepted = acceptInvitation(
      both,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(accepted.kind).toBe('accepted')
    const secondPreview = previewInvitation(
      accepted.state,
      shinji,
      second.invitationId,
      nowMs,
    )
    if (!secondPreview) throw new Error('missing second invitation preview')
    const duplicate = acceptInvitation(
      accepted.state,
      shinji,
      second.invitationId,
      secondPreview,
      nowMs,
    )
    expect(duplicate).toEqual({
      kind: 'rejected',
      state: accepted.state,
      intents: [],
    })
    expect(duplicate.state).toBe(accepted.state)
    expect(
      duplicate.state.groups.memberships.filter(
        (entry) => entry.groupId === nerv && entry.member.did === shinji.did,
      ),
    ).toHaveLength(1)
  })
})

describe('group discovery and membership disclosure', () => {
  it('keeps whole outsider views identical when a private list gains a hidden member', () => {
    const fewerMembers = leaveGroup(managed, asuka, nerv)
    expect(viewGroup(fewerMembers, shinji, nerv)).toEqual(
      viewGroup(managed, shinji, nerv),
    )
    expect(viewGroup(managed, shinji, nerv)).toEqual({
      profile: { groupId: nerv, name: 'Nerv' },
      memberDids: [],
    })
    expect(viewGroup(managed, rei, wille)).toBeUndefined()
    expect(viewGroup(managed, shinji, wille)).toEqual({
      profile: { groupId: wille, name: 'Wille' },
      memberDids: [shinji.did],
    })
    expect(viewGroup(managed, rei, nerv)?.memberDids).toEqual([
      asuka.did,
      rei.did,
    ])
    expect(viewGroup(managed, asuka, nerv)?.memberDids).toEqual([
      asuka.did,
      rei.did,
    ])
    expect(currentAccessPaths(managed, shinji, tokyo, 'read')).toEqual([])
    expect(canManageMembership(managed, shinji, nerv, tokyo)).toBe(false)
    expect(
      previewInvitation(beforeIssue, shinji, offer.invitationId, nowMs),
    ).toBeUndefined()
  })

  it('reveals only members who opt in when the group makes membership public', () => {
    const optedIn: GroupState = {
      ...managed,
      memberships: managed.memberships.map((entry) =>
        entry.member === asuka ? { ...entry, publicOptIn: true } : entry,
      ),
    }
    expect(viewGroup(optedIn, shinji, nerv)?.memberDids).toEqual([])

    const publicGroup: GroupState = {
      ...optedIn,
      groups: optedIn.groups.map((entry) =>
        entry.groupId === nerv
          ? { ...entry, membershipVisibility: 'public' }
          : entry,
      ),
    }
    expect(viewGroup(publicGroup, shinji, nerv)).toEqual({
      profile: { groupId: nerv, name: 'Nerv' },
      memberDids: [asuka.did],
    })
    expect(viewGroup(publicGroup, shinji, nerv)).toEqual(
      viewGroup(leaveGroup(publicGroup, rei, nerv), shinji, nerv),
    )
    expect(viewGroup(publicGroup, rei, nerv)?.memberDids).toEqual([
      asuka.did,
      rei.did,
    ])
  })
})

function assertUnchangedInputs<T>(inputs: unknown, operation: () => T): T {
  const before = structuredClone(inputs)
  const result = operation()
  expect(inputs).toEqual(before)
  return result
}

describe('consistent identity for duplicate group facts', () => {
  it('collapses equal membership rows, and demotion and departure remove every matching row', () => {
    const membership = managed.memberships.find(
      (entry) => entry.member.did === asuka.did,
    )
    if (!membership) throw new Error('missing Asuka membership')
    const duplicate = structuredClone(membership)
    expect(duplicate).not.toBe(membership)
    const state = {
      ...managed,
      activeGrants: [...managed.activeGrants, { ...reiGrant, grantee: asuka }],
      memberships: [...managed.memberships, duplicate],
    }
    expect(viewGroup(state, rei, nerv)?.memberDids).toEqual([
      asuka.did,
      rei.did,
    ])
    const paths = currentAccessPaths(state, asuka, tokyo, 'read')
    expect(paths).toEqual([
      { kind: 'group', groupId: nerv, grant: tokyoGrant.grant },
      { kind: 'direct', grant: reiGrant.grant },
    ])

    const demoted = changeMembershipRoles(
      state,
      rei,
      nerv,
      asuka,
      tokyo,
      [],
      () => true,
    )
    expect(demoted).toEqual({
      kind: 'changed',
      state: {
        ...state,
        memberships: managed.memberships.map((entry) =>
          entry.member.did === asuka.did ? { ...entry, roles: [] } : entry,
        ),
      },
      intents: [
        {
          kind: 'roles-changed',
          groupId: nerv,
          recipientDid: asuka.did,
          spaceUri: tokyo,
        },
      ],
    })
    expect(currentAccessPaths(demoted.state, asuka, tokyo, 'read')).toEqual(
      paths.slice(1),
    )

    const departing = initial.memberships.find(
      (entry) => entry.member.did === rei.did,
    )
    if (!departing) throw new Error('missing Rei membership')
    const departureState = {
      ...initial,
      memberships: [...initial.memberships, structuredClone(departing)],
    }
    const left = leaveGroup(departureState, rei, nerv)
    expect(left).toEqual({
      ...initial,
      memberships: initial.memberships.filter(
        (entry) => entry.member.did !== rei.did,
      ),
    })
    expect(currentAccessPaths(left, rei, tokyo, 'read')).toEqual([
      { kind: 'direct', grant: reiGrant.grant },
    ])
    expect(currentAccessPaths(left, rei, hakone, 'read')).toEqual([])
    expect(currentAccessPaths(left, asuka, tokyo, 'read')).toEqual([
      { kind: 'group', groupId: nerv, grant: tokyoGrant.grant },
    ])
    expect(departureState.memberships).toHaveLength(
      initial.memberships.length + 1,
    )
  })

  it('denies conflicting membership values in either order without changing state', () => {
    const original = {
      groupId: nerv,
      member: asuka,
      publicOptIn: false,
      roles: [{ spaceUri: tokyo, role: 'reader' as const }],
    }
    for (const conflicting of [
      { ...original, publicOptIn: true },
      { ...original, roles: [] },
      { ...original, roles: [{ spaceUri: tokyo, role: 'manager' as const }] },
      { ...original, roles: [{ spaceUri: hakone, role: 'reader' as const }] },
    ]) {
      for (const memberships of [
        [original, conflicting],
        [conflicting, original],
      ]) {
        const state = {
          ...managed,
          memberships: [
            ...managed.memberships.filter(
              (row) => row.member.did !== asuka.did,
            ),
            ...memberships,
          ],
        }
        const inputs = { state, asuka, rei, nerv, tokyo }
        expect(
          assertUnchangedInputs(inputs, () =>
            currentAccessPaths(state, asuka, tokyo, 'read'),
          ),
        ).toEqual([])
        expect(
          assertUnchangedInputs(inputs, () =>
            canManageMembership(state, asuka, nerv, tokyo),
          ),
        ).toBe(false)
        expect(
          assertUnchangedInputs(inputs, () => viewGroup(state, rei, nerv)),
        ).toEqual({
          profile: { groupId: nerv, name: 'Nerv' },
          memberDids: [rei.did],
        })
        expect(
          assertUnchangedInputs(inputs, () => leaveGroup(state, asuka, nerv)),
        ).toBe(state)
        const roles: Role[] = []
        const denied = assertUnchangedInputs({ ...inputs, roles }, () =>
          changeMembershipRoles(state, rei, nerv, asuka, tokyo, roles, () => {
            throw new Error('unexpected notification')
          }),
        )
        expect(denied).toEqual({ kind: 'rejected', state, intents: [] })
        expect(denied.state).toBe(state)
      }
    }
  })

  it('denies conflicting entitlement values while preserving independently granted access', () => {
    for (const conflict of [
      { ...tokyoGrant, spaceUri: hakone },
      { ...tokyoGrant, roles: ['publisher'] } satisfies GroupGrant,
      {
        ...tokyoGrant,
        roles: ['manager', 'reader', 'publisher', 'contributor'],
      } satisfies GroupGrant,
      { ...tokyoGrant, groupId: wille },
      { ...reiGrant, grant: tokyoGrant.grant },
    ]) {
      for (const entries of [
        [tokyoGrant, conflict],
        [conflict, tokyoGrant],
      ]) {
        const state = { ...initial, activeGrants: [...entries, reiGrant] }
        expect(
          assertUnchangedInputs({ state, rei, tokyo }, () =>
            currentAccessPaths(state, rei, tokyo, 'read'),
          ),
        ).toEqual([{ kind: 'direct', grant: reiGrant.grant }])
        const rejected = assertUnchangedInputs(
          { state, reference: tokyoGrant.grant },
          () =>
            withdrawEntitlement(state, tokyoGrant.grant, () => {
              throw new Error('unexpected authorization')
            }),
        )
        expect(rejected).toEqual({ kind: 'rejected', state, intents: [] })
        expect(rejected.state).toBe(state)
      }
    }
    const directConflict = { ...reiGrant, grantee: asuka }
    const state = { ...initial, activeGrants: [reiGrant, directConflict] }
    expect(
      assertUnchangedInputs({ state, rei, tokyo }, () =>
        currentAccessPaths(state, rei, tokyo, 'read'),
      ),
    ).toEqual([])
  })

  it('closes equal invitation rows once on acceptance and revocation', () => {
    const { state, preview } = pendingInvitation()
    const invitation = state.invitations[0]
    const duplicate = structuredClone(invitation)
    expect(duplicate).not.toBe(invitation)
    const otherOffer = { ...offer, invitationId: 'nerv-independent' }
    const other = issueInvitation(state, rei, otherOffer, nowMs).state
      .invitations[1]
    const pending = { ...state, invitations: [other, invitation, duplicate] }
    const accepted = acceptInvitation(
      pending,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(accepted).toEqual({
      kind: 'accepted',
      state: {
        groups: {
          ...state.groups,
          memberships: [
            ...state.groups.memberships,
            {
              groupId: nerv,
              member: shinji,
              roles: offer.permissions,
              publicOptIn: false,
            },
          ],
        },
        invitations: [other, { ...invitation, status: 'accepted' }],
      },
      intents: [
        {
          kind: 'membership-accepted',
          groupId: nerv,
          recipientDid: shinji.did,
          spaceUri: tokyo,
        },
      ],
    })
    const revoked = revokeInvitation(pending, rei, offer.invitationId)
    expect(revoked).toEqual({
      kind: 'revoked',
      state: {
        ...pending,
        invitations: [other, { ...invitation, status: 'revoked' }],
      },
    })
    const left = {
      ...accepted.state,
      groups: leaveGroup(accepted.state.groups, shinji, nerv),
    }
    for (const closed of [left, revoked.state]) {
      const rejected = assertUnchangedInputs(
        { closed, shinji, preview, nowMs },
        () =>
          acceptInvitation(closed, shinji, offer.invitationId, preview, nowMs),
      )
      expect(rejected).toEqual({ kind: 'rejected', state: closed, intents: [] })
      expect(rejected.state).toBe(closed)
    }
  })

  it('denies conflicting invitation values in either order on preview, acceptance and revocation', () => {
    const { state, preview } = pendingInvitation()
    const original = state.invitations[0]
    const conflicts: InvitationState['invitations'] = [
      { ...original, status: 'revoked' },
      { ...original, groupId: wille },
      { ...original, recipientDid: asuka.did },
      { ...original, inviter: { ...rei, subjectId: 'different' } },
      { ...original, expiresAtMs: original.expiresAtMs + 1 },
      { ...original, permissions: [...original.permissions].reverse() },
    ]
    for (const conflict of conflicts) {
      for (const invitations of [
        [original, conflict],
        [conflict, original],
      ]) {
        const conflicting = { ...state, invitations }
        const inputs = { conflicting, rei, shinji, preview, nowMs }
        expect(
          assertUnchangedInputs(inputs, () =>
            previewInvitation(conflicting, shinji, offer.invitationId, nowMs),
          ),
        ).toBeUndefined()
        const accepted = assertUnchangedInputs(inputs, () =>
          acceptInvitation(
            conflicting,
            shinji,
            offer.invitationId,
            preview,
            nowMs,
          ),
        )
        expect(accepted).toEqual({
          kind: 'rejected',
          state: conflicting,
          intents: [],
        })
        expect(accepted.state).toBe(conflicting)
        const revoked = assertUnchangedInputs(inputs, () =>
          revokeInvitation(conflicting, rei, offer.invitationId),
        )
        expect(revoked).toEqual({ kind: 'rejected', state: conflicting })
        expect(revoked.state).toBe(conflicting)
      }
    }
  })
})

describe('isolated group authority decisions', () => {
  it('keeps direct paths bound to explicit actions, including after adding a group entitlement', () => {
    const blank = { ...initial, activeGrants: [reiGrant] }
    const added = addEntitlement(blank, tokyoGrant.grant, () => tokyoGrant)
    expect(added).toEqual({
      kind: 'added',
      state: { ...blank, activeGrants: [reiGrant, tokyoGrant] },
      intents: [],
    })
    expect(
      assertUnchangedInputs({ blank, rei }, () =>
        currentAccessPaths(blank, rei, tokyo, 'publish'),
      ),
    ).toEqual([])
    const operator = { ...rei, kind: 'service' as const }
    expect(
      assertUnchangedInputs({ added, operator }, () =>
        currentAccessPaths(added.state, operator, tokyo, 'read'),
      ),
    ).toEqual([])
    expect(
      assertUnchangedInputs({ added, operator }, () =>
        viewGroup(added.state, operator, nerv),
      ),
    ).toEqual({
      profile: { groupId: nerv, name: 'Nerv' },
      memberDids: [],
    })
  })

  it('requires the actual group for membership, management and discovery', () => {
    const missing = {
      ...managed,
      groups: managed.groups.filter((entry) => entry.groupId === wille),
    }
    expect(
      assertUnchangedInputs({ missing, asuka }, () =>
        currentAccessPaths(missing, asuka, tokyo, 'read'),
      ),
    ).toEqual([])
    expect(
      assertUnchangedInputs({ missing, asuka }, () =>
        viewGroup(missing, asuka, nerv),
      ),
    ).toBeUndefined()
    const onlyNerv = {
      ...managed,
      groups: managed.groups.filter((entry) => entry.groupId === nerv),
    }
    expect(currentAccessPaths(onlyNerv, asuka, tokyo, 'read')).toEqual([
      { kind: 'group', groupId: nerv, grant: tokyoGrant.grant },
    ])
    const otherGroup = { ...tokyoGrant, groupId: wille }
    const directWithGroupField = {
      ...reiGrant,
      groupId: nerv,
      roles: ['manager'],
    } satisfies DirectGrant & { groupId: GroupId }
    for (const activeGrants of [[otherGroup], [directWithGroupField]]) {
      const state = { ...managed, activeGrants }
      expect(
        assertUnchangedInputs({ state, rei }, () =>
          canManageMembership(state, rei, nerv, tokyo),
        ),
      ).toBe(false)
    }
  })

  it('applies pure additions and partial removals, and separates roles in other spaces', () => {
    const previous = [
      { spaceUri: tokyo, role: 'reader' as const },
      { spaceUri: hakone, role: 'publisher' as const },
    ]
    const state = {
      ...managed,
      memberships: managed.memberships.map((entry) =>
        entry.member.did === asuka.did ? { ...entry, roles: previous } : entry,
      ),
    }
    const plus = changeMembershipRoles(
      state,
      rei,
      nerv,
      asuka,
      tokyo,
      ['reader', 'publisher'],
      (change) => {
        expect(change.previous).toEqual(['reader'])
        expect(change.next).toEqual(['reader', 'publisher'])
        return true
      },
    )
    expect(plus).toEqual({
      kind: 'changed',
      state: {
        ...state,
        memberships: state.memberships.map((entry) =>
          entry.member.did === asuka.did
            ? {
                ...entry,
                roles: [
                  previous[1],
                  previous[0],
                  { spaceUri: tokyo, role: 'publisher' },
                ],
              }
            : entry,
        ),
      },
      intents: [
        {
          kind: 'roles-changed',
          groupId: nerv,
          recipientDid: asuka.did,
          spaceUri: tokyo,
        },
      ],
    })
    const roles: Role[] = ['publisher', 'reader']
    expect(
      assertUnchangedInputs({ state: plus.state, rei, asuka, roles }, () =>
        changeMembershipRoles(
          plus.state,
          rei,
          nerv,
          asuka,
          tokyo,
          roles,
          () => {
            throw new Error('unexpected notification')
          },
        ),
      ),
    ).toEqual({ kind: 'unchanged', state: plus.state, intents: [] })
    const minus = changeMembershipRoles(
      plus.state,
      rei,
      nerv,
      asuka,
      tokyo,
      ['publisher'],
      noNotice,
    )
    expect(minus).toEqual({
      kind: 'changed',
      state: {
        ...state,
        memberships: state.memberships.map((entry) =>
          entry.member.did === asuka.did
            ? {
                ...entry,
                roles: [previous[1], { spaceUri: tokyo, role: 'publisher' }],
              }
            : entry,
        ),
      },
      intents: [],
    })
  })
})

describe('isolated review bindings and revocation authority', () => {
  it('selects the requested group even when another listed or unlisted group comes first', () => {
    const { state, preview } = pendingInvitation()
    const groups = {
      ...state.groups,
      groups: [...state.groups.groups].reverse(),
    }
    const reordered = { ...state, groups }
    expect(
      previewInvitation(reordered, shinji, offer.invitationId, nowMs),
    ).toEqual(preview)
  })

  it('requires fresh review for each changed binding, scope or term count independently', () => {
    const { state, preview } = pendingInvitation()
    const first = preview.permissions[0]
    const changes: [string, typeof preview][] = [
      ['invitation ID', { ...preview, invitationId: 'another-invitation' }],
      ['inviter', { ...preview, inviterDid: asuka.did }],
      ['recipient', { ...preview, recipientDid: asuka.did }],
      ['group ID', { ...preview, groupId: wille }],
      ['group name', { ...preview, groupName: 'Nerv Central' }],
      ['expiry', { ...preview, expiresAtMs: preview.expiresAtMs + 1 }],
      [
        'scope',
        {
          ...preview,
          permissions: [
            { ...first, spaceUri: hakone },
            ...preview.permissions.slice(1),
          ],
        },
      ],
      [
        'permission count',
        { ...preview, permissions: [...preview.permissions, first] },
      ],
      [
        'grant count',
        {
          ...preview,
          permissions: [
            { ...first, grants: [...first.grants, tokyoGrant.grant] },
            ...preview.permissions.slice(1),
          ],
        },
      ],
    ]
    for (const [field, reviewed] of changes) {
      const required = assertUnchangedInputs(
        { state, shinji, reviewed, nowMs },
        () =>
          acceptInvitation(state, shinji, offer.invitationId, reviewed, nowMs),
      )
      expect(required, field).toEqual({
        kind: 'review-required',
        state,
        intents: [],
        preview,
      })
      expect(required.state, field).toBe(state)
    }
  })

  it('denies revocation of unknown, closed and only partially managed invitations', () => {
    const groups: GroupState = {
      ...managed,
      memberships: managed.memberships.map((entry) =>
        entry.member.did === rei.did
          ? {
              ...entry,
              roles: [...entry.roles, { spaceUri: hakone, role: 'manager' }],
            }
          : entry,
      ),
    }
    const twoScopes = {
      ...offer,
      permissions: [
        ...offer.permissions,
        { spaceUri: hakone, role: 'reader' as const },
      ],
    }
    const issued = issueInvitation(
      { ...beforeIssue, groups },
      rei,
      twoScopes,
      nowMs,
    ).state
    expect(issued.invitations).toHaveLength(1)
    const named = { ...offer, invitationId: 'named-invitation' }
    const both = issueInvitation(issued, rei, named, nowMs).state
    const revoked = revokeInvitation(both, rei, named.invitationId)
    expect(revoked).toEqual({
      kind: 'revoked',
      state: {
        ...both,
        invitations: [
          both.invitations[0],
          { ...both.invitations[1], status: 'revoked' },
        ],
      },
    })
    const preview = previewInvitation(both, shinji, offer.invitationId, nowMs)
    if (!preview) throw new Error('missing multi-scope preview')
    const accepted = acceptInvitation(
      both,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(accepted.kind).toBe('accepted')
    const reduced = { ...issued, groups: managed }
    for (const [state, invitationId] of [
      [both, 'unknown'],
      [revoked.state, named.invitationId],
      [accepted.state, offer.invitationId],
      [reduced, offer.invitationId],
    ] as const) {
      const rejected = assertUnchangedInputs({ state, rei, invitationId }, () =>
        revokeInvitation(state, rei, invitationId),
      )
      expect(rejected).toEqual({ kind: 'rejected', state })
      expect(rejected.state).toBe(state)
    }
  })
})

describe('value identity boundaries', () => {
  it('rejects conflicting entitlement kinds even when both carry the same scope fields', () => {
    const direct = {
      ...reiGrant,
      roles: tokyoGrant.roles,
      groupId: nerv,
      grant: tokyoGrant.grant,
    }
    const group = { ...tokyoGrant, grantee: rei }
    for (const activeGrants of [
      [direct, group],
      [group, direct],
    ]) {
      const state = { ...initial, activeGrants }
      expect(
        assertUnchangedInputs({ state, rei }, () =>
          currentAccessPaths(state, rei, tokyo, 'read'),
        ),
      ).toEqual([])
      expect(
        assertUnchangedInputs({ state, reference: tokyoGrant.grant }, () =>
          withdrawEntitlement(state, tokyoGrant.grant, () => {
            throw new Error('unexpected authorization')
          }),
        ),
      ).toEqual({ kind: 'rejected', state, intents: [] })
    }
  })

  it('keeps the same human’s other group membership on departure', () => {
    const otherMembership = {
      groupId: wille,
      member: rei,
      roles: [{ spaceUri: tokyo, role: 'reader' as const }],
      publicOptIn: false,
    }
    const otherGrant = {
      ...tokyoGrant,
      groupId: wille,
      grant: { grantId: 'wille-tokyo', generation: 1 },
    }
    const state = {
      ...initial,
      memberships: [...initial.memberships, otherMembership],
      activeGrants: [...initial.activeGrants, otherGrant],
    }
    const left = leaveGroup(state, rei, nerv)
    expect(left.memberships).toEqual([
      ...initial.memberships.filter((entry) => entry.member.did !== rei.did),
      otherMembership,
    ])
    expect(currentAccessPaths(left, rei, tokyo, 'read')).toEqual([
      { kind: 'direct', grant: reiGrant.grant },
      { kind: 'group', groupId: wille, grant: otherGrant.grant },
    ])
  })

  it('consumes each reviewed permission only once when checking repeated terms', () => {
    const repeated = {
      ...offer,
      permissions: [
        { spaceUri: tokyo, role: 'reader' as const },
        { spaceUri: tokyo, role: 'reader' as const },
      ],
    }
    const issued = issueInvitation(beforeIssue, rei, repeated, nowMs)
    expect(issued.kind).toBe('issued')
    const preview = previewInvitation(
      issued.state,
      shinji,
      repeated.invitationId,
      nowMs,
    )
    if (!preview) throw new Error('missing repeated permissions preview')
    const reviewed = {
      ...preview,
      permissions: [
        preview.permissions[0],
        { ...preview.permissions[1], role: 'publisher' as const },
      ],
    }
    const required = assertUnchangedInputs(
      { state: issued.state, shinji, reviewed, nowMs },
      () =>
        acceptInvitation(
          issued.state,
          shinji,
          repeated.invitationId,
          reviewed,
          nowMs,
        ),
    )
    expect(required).toEqual({
      kind: 'review-required',
      state: issued.state,
      preview,
      intents: [],
    })
    expect(required.state).toBe(issued.state)
  })
})

describe('conflicting rows with sparse values', () => {
  it.each(['sparse-first', 'dense-first'] as const)(
    'denies a conflicting membership without exposing the private roster (%s)',
    (order) => {
      const groupState: GroupState = {
        ...initial,
        groups: initial.groups.map((group) =>
          group.groupId === nerv ? { ...group, listed: false } : group,
        ),
        memberships: initial.memberships.filter(
          (entry) => entry.groupId !== nerv || entry.member.did !== asuka.did,
        ),
      }
      const dense: GroupMembership = {
        groupId: nerv,
        member: asuka,
        publicOptIn: false,
        roles: [{ spaceUri: tokyo, role: 'reader' }],
      }
      const sparse = {
        ...dense,
        roles: new Array<GroupMembership['roles'][number]>(1),
      }
      const rows = order === 'sparse-first' ? [sparse, dense] : [dense, sparse]
      const state = {
        ...groupState,
        memberships: [...groupState.memberships, ...rows],
      }
      const inputs = { state, asuka, nerv, tokyo }
      expect(
        assertUnchangedInputs(inputs, () => findMembership(state, nerv, asuka)),
      ).toBeUndefined()
      expect(
        assertUnchangedInputs(inputs, () =>
          currentAccessPaths(state, asuka, tokyo, 'read'),
        ),
      ).toEqual([])
      const outsider = assertUnchangedInputs({ groupState, asuka, nerv }, () =>
        viewGroup(groupState, asuka, nerv),
      )
      expect(outsider).toBeUndefined()
      expect(
        assertUnchangedInputs(inputs, () => viewGroup(state, asuka, nerv)),
      ).toEqual(outsider)
    },
  )

  it.each(['sparse-first', 'dense-first'] as const)(
    'denies a conflicting entitlement and preserves the independent grant (%s)',
    (order) => {
      const dense: GroupGrant = { ...tokyoGrant, roles: ['reader'] }
      const sparse = { ...dense, roles: new Array<Role>(1) }
      const rows = order === 'sparse-first' ? [sparse, dense] : [dense, sparse]
      const state = { ...initial, activeGrants: [...rows, reiGrant] }
      const inputs = { state, rei, tokyo }
      const denied = assertUnchangedInputs(
        { state, grant: tokyoGrant.grant },
        () => withdrawEntitlement(state, tokyoGrant.grant, () => true),
      )
      expect(denied).toEqual({ kind: 'rejected', state, intents: [] })
      expect(denied.state).toBe(state)
      expect(
        assertUnchangedInputs(inputs, () =>
          currentAccessPaths(state, rei, tokyo, 'read'),
        ),
      ).toEqual([{ kind: 'direct', grant: reiGrant.grant }])
    },
  )

  it.each(['sparse-first', 'dense-first'] as const)(
    'denies acceptance of a conflicting invitation without effects (%s)',
    (order) => {
      const { state, preview } = pendingInvitation()
      const dense = state.invitations[0]
      const sparse = {
        ...dense,
        permissions: new Array<(typeof dense.permissions)[number]>(
          dense.permissions.length,
        ),
      }
      const invitations =
        order === 'sparse-first' ? [sparse, dense] : [dense, sparse]
      const conflicting = { ...state, invitations }
      const inputs = { conflicting, shinji, preview, nowMs }
      expect(
        assertUnchangedInputs(inputs, () =>
          previewInvitation(conflicting, shinji, offer.invitationId, nowMs),
        ),
      ).toBeUndefined()
      const denied = assertUnchangedInputs(inputs, () =>
        acceptInvitation(
          conflicting,
          shinji,
          offer.invitationId,
          preview,
          nowMs,
        ),
      )
      expect(denied).toEqual({
        kind: 'rejected',
        state: conflicting,
        intents: [],
      })
      expect(denied.state).toBe(conflicting)
    },
  )

  it('checks every own index without calling the comparator for a missing element', () => {
    const sparse = new Array<string>(1)
    const unexpectedComparison = () => {
      throw new Error('compared a hole')
    }
    expect(sameOrderedValues(sparse, ['reader'], unexpectedComparison)).toBe(
      false,
    )
    expect(sameOrderedValues(['reader'], sparse, unexpectedComparison)).toBe(
      false,
    )
    expect(sameOrderedValues(sparse, sparse, unexpectedComparison)).toBe(false)
    expect(sameOrderedValues([], [], unexpectedComparison)).toBe(true)
    expect(sameOrderedValues([], ['reader'], unexpectedComparison)).toBe(false)
    expect(sameOrderedValues(['reader'], [], unexpectedComparison)).toBe(false)
    const checked: [string, string][] = []
    expect(
      sameOrderedValues(
        ['reader', 'publisher'],
        ['reader', 'publisher'],
        (left, right) => {
          checked.push([left, right])
          return left === right
        },
      ),
    ).toBe(true)
    expect(checked).toEqual([
      ['reader', 'reader'],
      ['publisher', 'publisher'],
    ])
  })
})

describe('authority input lists', () => {
  const reference = { grantId: 'second', generation: 1 }
  const directPath = [{ kind: 'direct', grant: reiGrant.grant }]
  const directFor = (actor: HumanActor) => ({
    ...managed,
    activeGrants: [...managed.activeGrants, { ...reiGrant, grantee: actor }],
  })
  const cases = ['sparse', 'undefined', 'unknown'] as const
  function damaged<T>(kind: (typeof cases)[number], unknownValue: T): T[] {
    if (kind === 'sparse') return new Array<T>(1)
    return [kind === 'undefined' ? (undefined as T) : unknownValue]
  }

  it.each(cases)(
    'rejects %s authority roles on a second addEntitlement',
    (kind) => {
      const empty = { groups: [], memberships: [], activeGrants: [] }
      const first = addEntitlement(empty, reiGrant.grant, () => reiGrant)
      expect(first.kind).toBe('added')
      const roles = damaged<Role>(kind, 'unknown' as Role)
      const result = assertUnchangedInputs({ first, roles }, () =>
        addEntitlement(first.state, reference, () => ({
          ...reiGrant,
          grant: reference,
          roles,
        })),
      )
      expect(result).toStrictEqual({
        kind: 'rejected',
        state: first.state,
        intents: [],
      })
      expect(result.state).toBe(first.state)
      expect(
        currentAccessPaths(result.state, rei, tokyo, 'read'),
      ).toStrictEqual(directPath)
    },
  )

  it.each(cases)('rejects %s changeMembershipRoles input', (kind) => {
    const state = directFor(asuka)
    const roles = damaged<Role>(kind, 'unknown' as Role)
    const result = assertUnchangedInputs({ state, roles }, () =>
      changeMembershipRoles(state, rei, nerv, asuka, tokyo, roles, noNotice),
    )
    expect(result).toStrictEqual({ kind: 'rejected', state, intents: [] })
    expect(result.state).toBe(state)
    expect(
      currentAccessPaths(result.state, asuka, tokyo, 'read'),
    ).toStrictEqual([
      { kind: 'group', groupId: nerv, grant: tokyoGrant.grant },
      ...directPath,
    ])
  })

  it.each(cases)('rejects %s issueInvitation permissions', (kind) => {
    const state = { groups: directFor(shinji), invitations: [] }
    const invalid = {
      ...offer,
      permissions: damaged(kind, { spaceUri: tokyo, role: 'unknown' as Role }),
    }
    const result = assertUnchangedInputs({ state, invalid }, () =>
      issueInvitation(state, rei, invalid, nowMs),
    )
    expect(result).toStrictEqual({ kind: 'rejected', state })
    expect(result.state).toBe(state)
    expect(
      currentAccessPaths(result.state.groups, shinji, tokyo, 'read'),
    ).toStrictEqual(directPath)
  })

  it.each(cases)(
    'rejects %s acceptInvitation permissions and grant references',
    (kind) => {
      const pending = pendingInvitation()
      const state = { ...pending.state, groups: directFor(shinji) }
      const term = pending.preview.permissions[0]
      for (const permissions of [
        damaged(kind, { ...term, role: 'unknown' as Role }),
        [
          { ...term, grants: damaged(kind, { grantId: 'bad', generation: 0 }) },
          ...pending.preview.permissions.slice(1),
        ],
      ]) {
        const reviewed = { ...pending.preview, permissions }
        const result = assertUnchangedInputs({ state, reviewed }, () =>
          acceptInvitation(state, shinji, offer.invitationId, reviewed, nowMs),
        )
        expect(result).toStrictEqual({ kind: 'rejected', state, intents: [] })
        expect(result.state).toBe(state)
        expect(
          currentAccessPaths(result.state.groups, shinji, tokyo, 'read'),
        ).toStrictEqual(directPath)
      }
    },
  )

  it('denies a membership with copied holes in either row order', () => {
    const member = initial.memberships[0]
    const broken = {
      ...member,
      roles: [...new Array<(typeof member.roles)[number]>(1)],
    }
    for (const memberships of [
      [member, broken],
      [broken, member],
    ]) {
      const state = { ...initial, memberships }
      assertUnchangedInputs(state, () => {
        expect(findMembership(state, nerv, rei)).toBeUndefined()
        expect(viewGroup(state, rei, nerv)).toStrictEqual({
          profile: { groupId: nerv, name: 'Nerv' },
          memberDids: [],
        })
        expect(currentAccessPaths(state, rei, tokyo, 'read')).toStrictEqual(
          directPath,
        )
      })
    }
  })
})

it('rejects inherited roles before changing membership or calling policy', () => {
  const roles = new Array<Role>(1)
  Object.setPrototypeOf(roles, ['publisher'])
  const result = assertUnchangedInputs({ managed, roles }, () =>
    changeMembershipRoles(managed, rei, nerv, asuka, tokyo, roles, noNotice),
  )
  expect(result).toStrictEqual({
    kind: 'rejected',
    state: managed,
    intents: [],
  })
  expect(result.state).toBe(managed)
  expect(currentAccessPaths(result.state, asuka, tokyo, 'read')).toStrictEqual([
    { kind: 'group', groupId: nerv, grant: tokyoGrant.grant },
  ])
})

it('discards malformed stored grants and invitations while reading independent access', () => {
  const { state, preview } = pendingInvitation()
  const groups = {
    ...state.groups,
    activeGrants: [reiGrant, { ...tokyoGrant, roles: ['unknown' as Role] }],
  }
  const invalid = {
    ...state,
    groups,
    invitations: state.invitations.map((invitation) => ({
      ...invitation,
      permissions: [...new Array<(typeof offer.permissions)[number]>(1)],
    })),
  }
  assertUnchangedInputs(invalid, () => {
    expect(currentAccessPaths(groups, rei, tokyo, 'read')).toStrictEqual([
      { kind: 'direct', grant: reiGrant.grant },
    ])
    expect(
      previewInvitation(invalid, shinji, offer.invitationId, nowMs),
    ).toBeUndefined()
    const result = acceptInvitation(
      invalid,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(result).toStrictEqual({
      kind: 'rejected',
      state: invalid,
      intents: [],
    })
    expect(result.state).toBe(invalid)
  })
})

describe('indexed list snapshots', () => {
  it('stores the indexed roles of each decision', () => {
    const first = addEntitlement(
      { groups: [], memberships: [], activeGrants: [] },
      reiGrant.grant,
      () => reiGrant,
    )
    const roles: Role[] = ['reader']
    Object.defineProperty(roles, Symbol.iterator, {
      value: ['publisher'].values.bind(['publisher']),
    })
    const grant = { ...reiGrant, grant: { grantId: 'second', generation: 1 } }
    const result = assertUnchangedInputs(first.state, () =>
      addEntitlement(first.state, grant.grant, () => ({ ...grant, roles })),
    )
    expect(roles[0]).toBe('reader')
    expect(result).toStrictEqual({
      kind: 'added',
      state: { ...first.state, activeGrants: [reiGrant, grant] },
      intents: [],
    })
  })

  it('changes roles from indexes when iteration is unavailable', () => {
    const roles: Role[] = ['publisher']
    Object.defineProperty(roles, Symbol.iterator, { value: undefined })
    const result = assertUnchangedInputs(managed, () =>
      changeMembershipRoles(managed, rei, nerv, asuka, tokyo, roles, noNotice),
    )
    expect(roles[0]).toBe('publisher')
    expect(result).toStrictEqual({
      kind: 'changed',
      state: {
        ...managed,
        memberships: managed.memberships.map((row) =>
          row.member === asuka
            ? { ...row, roles: [{ spaceUri: tokyo, role: 'publisher' }] }
            : row,
        ),
      },
      intents: [],
    })
  })

  it.each(['absent', 'different'] as const)(
    'issues indexed terms with %s map implementation',
    (kind) => {
      const permissions = structuredClone(offer.permissions)
      Object.defineProperty(permissions, 'map', {
        value: kind === 'absent' ? undefined : () => [],
      })
      const result = assertUnchangedInputs(beforeIssue, () =>
        issueInvitation(beforeIssue, rei, { ...offer, permissions }, nowMs),
      )
      expect(permissions[0]).toStrictEqual(offer.permissions[0])
      expect(permissions[1]).toStrictEqual(offer.permissions[1])
      expect(result).toStrictEqual({
        kind: 'issued',
        state: {
          ...beforeIssue,
          invitations: [{ ...offer, inviter: rei, status: 'pending' }],
        },
      })
    },
  )

  it('checks nested grant values and compares indexed reviewed roles', () => {
    const { state, preview } = pendingInvitation()
    const invalid = [
      {
        ...preview.permissions[0],
        grants: [undefined as unknown as typeof tokyoGrant.grant],
      },
      preview.permissions[1],
    ]
    Object.defineProperty(invalid, 'every', { value: undefined })
    const rejected = assertUnchangedInputs(state, () =>
      acceptInvitation(
        state,
        shinji,
        offer.invitationId,
        { ...preview, permissions: invalid },
        nowMs,
      ),
    )
    expect(rejected).toStrictEqual({ kind: 'rejected', state, intents: [] })
    expect(rejected.state).toBe(state)
    expect(invalid[0].grants[0]).toBeUndefined()
    const changed = [
      { ...preview.permissions[0], role: 'publisher' as const },
      preview.permissions[1],
    ]
    Object.defineProperty(changed, Symbol.iterator, { value: undefined })
    const required = assertUnchangedInputs(state, () =>
      acceptInvitation(
        state,
        shinji,
        offer.invitationId,
        { ...preview, permissions: changed },
        nowMs,
      ),
    )
    expect(required).toStrictEqual({
      kind: 'review-required',
      state,
      intents: [],
      preview,
    })
    expect(required.state).toBe(state)
    expect(changed[0].role).toBe('publisher')
  })

  it('skips missing rows while denying conflicting membership in both orders', () => {
    const member = initial.memberships[0]
    const broken = {
      ...member,
      roles: [...new Array<(typeof member.roles)[number]>(1)],
    }
    for (const pair of [
      [member, broken],
      [broken, member],
    ]) {
      const memberships = new Array<GroupMembership>(1)
      memberships.push(...pair)
      const state = { ...initial, memberships }
      assertUnchangedInputs(state, () => {
        expect(findMembership(state, nerv, rei)).toBeUndefined()
        expect(currentAccessPaths(state, rei, tokyo, 'read')).toStrictEqual([
          { kind: 'direct', grant: reiGrant.grant },
        ])
        expect(viewGroup(state, rei, nerv)).toStrictEqual({
          profile: { groupId: nerv, name: 'Nerv' },
          memberDids: [],
        })
      })
    }
  })
})

it('copies only complete tuples and actual lists', () => {
  expect(validGrantRef(undefined)).toBe(false)
  expect(validGrantRef({ grantId: '', generation: 1 })).toBe(false)
  expect(validGrantRef({ grantId: 'nerv', generation: 1 })).toBe(true)
  expect(
    validGrantRef({ grantId: 7 as unknown as string, generation: 1 }),
  ).toBe(false)
  expect(
    copyPermission({ spaceUri: 7 as unknown as string, role: 'reader' }),
  ).toBeUndefined()
  expect(
    copyList(
      { 0: 'reader', length: 1 } as unknown as string[],
      (value) => value,
    ),
  ).toBeUndefined()
})

it('denies conflicting grantees and preserves identical direct grants as one path', () => {
  for (const other of [rei, asuka]) {
    const state = {
      ...initial,
      activeGrants: [reiGrant, { ...reiGrant, grantee: other }],
    }
    const result = assertUnchangedInputs(state, () =>
      currentAccessPaths(state, rei, tokyo, 'read'),
    )
    expect(result).toStrictEqual(
      other === rei ? [{ kind: 'direct', grant: reiGrant.grant }] : [],
    )
  }
})

it('requires a current manager grant with a valid generation', () => {
  const state = {
    ...managed,
    activeGrants: [
      { ...tokyoGrant, grant: { ...tokyoGrant.grant, generation: 0 } },
    ],
  }
  expect(
    assertUnchangedInputs(state, () =>
      canManageMembership(state, rei, nerv, tokyo),
    ),
  ).toBe(false)
})

describe('lane schemas', () => {
  const term = { spaceUri: tokyo, role: 'reader' }
  const reviewedTerm = { ...term, grants: [reiGrant.grant] }
  const pending = { ...offer, inviter: rei, status: 'pending' }
  const preview = {
    invitationId: offer.invitationId,
    groupId: nerv,
    groupName: 'Nerv',
    meaningVersion: 1,
    inviterDid: rei.did,
    recipientDid: shinji.did,
    expiresAtMs: offer.expiresAtMs,
    permissions: [reviewedTerm],
  }
  const notice = {
    kind: 'roles-changed',
    groupId: nerv,
    recipientDid: asuka.did,
    spaceUri: tokyo,
  }
  const profile = { groupId: nerv, name: 'Nerv' }
  const scope = { kind: 'group', groupId: nerv, grant: tokyoGrant.grant }
  const objects: [string, ZodType, Record<string, unknown>][] = [
    ['human', schema.humanActorSchema, rei],
    ['service', schema.serviceActorSchema, { kind: 'service', did: rei.did }],
    [
      'application',
      schema.applicationActorSchema,
      { kind: 'application', appId: 'nerv' },
    ],
    ['actor (human)', schema.actorSchema, rei],
    ['actor (service)', schema.actorSchema, { kind: 'service', did: rei.did }],
    [
      'actor (application)',
      schema.actorSchema,
      { kind: 'application', appId: 'nerv' },
    ],
    ['reference', schema.grantRefSchema, reiGrant.grant],
    ['permission', schema.scopedRoleSchema, term],
    ['direct', schema.directGrantSchema, reiGrant],
    ['group', schema.groupGrantSchema, tokyoGrant],
    ['entitlement (direct)', schema.entitlementSchema, reiGrant],
    ['entitlement (group)', schema.entitlementSchema, tokyoGrant],
    ['decision (direct)', schema.entitlementDecisionSchema, reiGrant],
    ['decision (group)', schema.entitlementDecisionSchema, tokyoGrant],
    ['membership', schema.membershipSchema, initial.memberships[0]],
    ['profile', schema.profileSchema, initial.groups[0]],
    ['group state', schema.groupStateSchema, initial],
    ['offer', schema.invitationOfferSchema, offer],
    ['invitation', schema.invitationSchema, pending],
    ['invitation state', schema.invitationStateSchema, beforeIssue],
    ['reviewed term', schema.reviewedPermissionSchema, reviewedTerm],
    ['preview', schema.previewSchema, preview],
    ['notice', schema.membershipNoticeSchema, notice],
    [
      'direct path',
      schema.accessPathSchema,
      { kind: 'direct', grant: reiGrant.grant },
    ],
    ['group path', schema.accessPathSchema, scope],
    ['view', schema.groupViewSchema, { profile, memberDids: [rei.did] }],
    [
      'role change',
      schema.roleChangeSchema,
      {
        groupId: nerv,
        member: asuka,
        spaceUri: tokyo,
        previous: [],
        next: ['reader'],
      },
    ],
    [
      'entitlement change',
      schema.entitlementChangeSchema,
      { kind: 'added', state: initial, intents: [] },
    ],
    [
      'role change rejection',
      schema.roleChangeResultSchema,
      { kind: 'rejected', state: managed, intents: [] },
    ],
    [
      'role change success',
      schema.roleChangeResultSchema,
      { kind: 'changed', state: managed, intents: [notice] },
    ],
    [
      'issuance',
      schema.invitationChangeSchema,
      { kind: 'issued', state: beforeIssue },
    ],
    [
      'accept',
      schema.acceptanceSchema,
      { kind: 'accepted', state: beforeIssue, intents: [notice] },
    ],
    [
      'refusal',
      schema.acceptanceSchema,
      { kind: 'rejected', state: beforeIssue, intents: [] },
    ],
    [
      'updated review',
      schema.acceptanceSchema,
      { kind: 'review-required', state: beforeIssue, intents: [], preview },
    ],
    [
      'member identity',
      schema.membershipIdentitySchema,
      { groupId: nerv, member: rei },
    ],
    [
      'entitlement identity',
      schema.entitlementIdentitySchema,
      { grant: reiGrant.grant },
    ],
    ['profile identity', schema.profileIdentitySchema, { groupId: nerv }],
    [
      'invitation identity',
      schema.invitationIdentitySchema,
      { invitationId: offer.invitationId },
    ],
  ]
  for (const [name, validator, valid] of objects) {
    it(`validates every ${name} field and strips unknown keys`, () => {
      expect(
        validator.safeParse({ ...valid, metadata: 'caller-only' }),
      ).toStrictEqual({ success: true, data: valid })
      for (const field of Object.keys(valid)) {
        const missing = { ...valid }
        delete missing[field]
        expect(validator.safeParse(missing).success, field).toBe(false)
        expect(
          validator.safeParse({ ...valid, [field]: null }).success,
          field,
        ).toBe(false)
        if (['kind', 'role', 'status', 'membershipVisibility'].includes(field))
          expect(
            validator.safeParse({ ...valid, [field]: 'external' }).success,
            field,
          ).toBe(false)
      }
    })
  }
  const domains: [string, ZodType, unknown[], unknown[]][] = [
    [
      'roles',
      schema.roleSchema,
      ['reader', 'contributor', 'publisher', 'manager'],
      [undefined, 'external', 5],
    ],
    [
      'actions',
      schema.actionSchema,
      ['read', 'publish', 'contribute', 'expand-audience', 'manage-membership'],
      ['external', null],
    ],
    [
      'path actions',
      schema.accessActionSchema,
      ['read', 'publish', 'contribute', 'expand-audience'],
      ['manage-membership', 'external', undefined],
    ],
    ['ID', schema.identifierSchema, ['nerv'], ['', 5, undefined]],
    ['group ID', schema.groupIdSchema, ['nerv'], ['', null]],
    [
      'version',
      schema.versionSchema,
      [1, Number.MAX_SAFE_INTEGER],
      [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, undefined],
    ],
    [
      'instant',
      schema.instantSchema,
      [0, -1, Number.MAX_SAFE_INTEGER],
      [1.5, Infinity, Number.MAX_SAFE_INTEGER + 1],
    ],
    [
      'decision',
      schema.entitlementDecisionSchema,
      [undefined, reiGrant],
      [false, null],
    ],
    [
      'withdrawal',
      schema.withdrawalDecisionSchema,
      [true, false, undefined],
      [0, 'yes'],
    ],
    [
      'notice decision',
      schema.notificationDecisionSchema,
      [true, false],
      [undefined, 'yes'],
    ],
    [
      'role list',
      schema.rolesSchema,
      [[], ['reader']],
      [undefined, ['external'], [null]],
    ],
  ]
  for (const [name, validator, good, bad] of domains) {
    it(`checks ${name} domain`, () => {
      for (const value of good)
        expect(validator.safeParse(value)).toStrictEqual({
          success: true,
          data: value,
        })
      for (const value of bad)
        expect(validator.safeParse(value).success).toBe(false)
    })
  }
})

describe('schema admission and independent reads', () => {
  const empty = { ...initial, activeGrants: [] }
  const ref = reiGrant.grant
  const { grantee: unused, ...withoutGrantee } = reiGrant
  it.each([
    ['unknown kind', { ...tokyoGrant, grant: ref, kind: 'external' }],
    ['missing grantee', withoutGrantee],
    ['empty grantee', { ...reiGrant, grantee: {} }],
    [
      'mismatched reference without grantee',
      { ...withoutGrantee, grant: tokyoGrant.grant },
    ],
  ])('rejects a decision with %s', (_, decision) => {
    const result = assertUnchangedInputs({ empty, decision }, () =>
      addEntitlement(empty, ref, () => decision as SpaceEntitlement),
    )
    expect(result).toStrictEqual({
      kind: 'rejected',
      state: empty,
      intents: [],
    })
    expect(result.state).toBe(empty)
  })
  it('requires the offer recipient before issuance', () => {
    const { recipientDid: unused, ...incomplete } = offer
    const result = assertUnchangedInputs({ beforeIssue, incomplete }, () =>
      issueInvitation(beforeIssue, rei, incomplete as InvitationOffer, nowMs),
    )
    expect(result).toStrictEqual({ kind: 'rejected', state: beforeIssue })
    expect(result.state).toBe(beforeIssue)
  })
  it('denies a conflicting grant discriminator in either order', () => {
    const malformed = {
      ...tokyoGrant,
      kind: 'external',
    } as unknown as SpaceEntitlement
    for (const pair of [
      [tokyoGrant, malformed],
      [malformed, tokyoGrant],
    ]) {
      const state = { ...initial, activeGrants: [...pair, reiGrant] }
      assertUnchangedInputs(state, () => {
        expect(currentAccessPaths(state, rei, tokyo, 'read')).toStrictEqual([
          { kind: 'direct', grant: ref },
        ])
        const result = withdrawEntitlement(state, tokyoGrant.grant, () => {
          throw new Error('ambiguous grant')
        })
        expect(result).toStrictEqual({ kind: 'rejected', state, intents: [] })
        expect(result.state).toBe(state)
      })
    }
  })
  it('reads an independent path beside an incomplete grant in another space', () => {
    const broken = {
      ...withoutGrantee,
      spaceUri: hakone,
      grant: hakoneGrant.grant,
    } as SpaceEntitlement
    for (const activeGrants of [
      [broken, reiGrant],
      [reiGrant, broken],
    ]) {
      const state = { ...initial, activeGrants }
      expect(
        assertUnchangedInputs(state, () =>
          currentAccessPaths(state, rei, tokyo, 'read'),
        ),
      ).toStrictEqual([{ kind: 'direct', grant: ref }])
    }
  })
  it('preserves untouched rows and strips extra fields on the written row', () => {
    const existing = { ...reiGrant, metadata: 'existing' }
    const state = { ...initial, activeGrants: [existing] }
    const decision = { ...tokyoGrant, metadata: 'new' }
    const result = assertUnchangedInputs({ state, decision }, () =>
      addEntitlement(state, tokyoGrant.grant, () => decision),
    )
    expect(result).toStrictEqual({
      kind: 'added',
      state: { ...state, activeGrants: [existing, tokyoGrant] },
      intents: [],
    })
    expect(result.state.activeGrants[0]).toBe(existing)
    expect(result.state.groups).toBe(state.groups)
    expect(result.state.memberships).toBe(state.memberships)
  })
})

describe('operation argument and fact parsing', () => {
  const invalid = undefined as never
  const noFact = {} as never
  it('requires complete operands on both sides of an identity comparison', () => {
    for (const [a, b] of [
      [invalid, rei],
      [rei, invalid],
    ])
      expect(sameHuman(a, b)).toBe(false)
    for (const [a, b] of [
      [invalid, reiGrant.grant],
      [reiGrant.grant, invalid],
    ])
      expect(sameGrant(a, b)).toBe(false)
    const permission = offer.permissions[0]
    for (const [a, b] of [
      [invalid, permission],
      [permission, invalid],
    ])
      expect(sameScopedRole(a, b)).toBe(false)
    expect(copyPermission(permission)).toStrictEqual(permission)
    expect(copyList(['rei'], (value) => value.toUpperCase())).toStrictEqual([
      'REI',
    ])
  })
  it('denies incomplete reader arguments and invalid operation ports', () => {
    expect(currentAccessPaths(initial, invalid, tokyo, 'read')).toStrictEqual(
      [],
    )
    expect(findGroup(initial, invalid)).toBeUndefined()
    expect(findMembership(initial, nerv, invalid)).toBeUndefined()
    expect(canManageMembership(managed, invalid, nerv, tokyo)).toBe(false)
    expect(grantablePaths(managed, rei, nerv, invalid)).toStrictEqual([])
    expect(viewGroup(initial, invalid, nerv)).toBeUndefined()
    expect(leaveGroup(initial, invalid, nerv)).toBe(initial)
    const denied = [
      addEntitlement(initial, { grantId: 'new', generation: 1 }, invalid),
      withdrawEntitlement(initial, reiGrant.grant, invalid),
      changeMembershipRoles(initial, rei, nerv, asuka, tokyo, [], invalid),
    ]
    for (const result of denied) {
      expect(result).toStrictEqual({
        kind: 'rejected',
        state: initial,
        intents: [],
      })
      expect(result.state).toBe(initial)
    }
    const { state, preview } = pendingInvitation()
    const recipient = { kind: 'human', did: shinji.did } as HumanActor
    const refused = acceptInvitation(
      state,
      recipient,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(refused).toStrictEqual({ kind: 'rejected', state, intents: [] })
    expect(refused.state).toBe(state)
    const revoked = revokeInvitation(state, invalid, offer.invitationId)
    expect(revoked).toStrictEqual({ kind: 'rejected', state })
    expect(revoked.state).toBe(state)
  })
  it('rejects an invalid notice decision with unchanged state', () => {
    const result = changeMembershipRoles(
      managed,
      rei,
      nerv,
      asuka,
      tokyo,
      ['publisher'],
      () => invalid,
    )
    expect(result).toStrictEqual({
      kind: 'rejected',
      state: managed,
      intents: [],
    })
    expect(result.state).toBe(managed)
  })
  it('provides a parsed reference to the entitlement decision', () => {
    const state = { ...initial, activeGrants: [] }
    const result = addEntitlement(state, reiGrant.grant, (reference) => {
      expect(reference).toStrictEqual(reiGrant.grant)
      expect(reference).not.toBe(reiGrant.grant)
      return reiGrant
    })
    expect(result).toStrictEqual({
      kind: 'added',
      state: { ...state, activeGrants: [reiGrant] },
      intents: [],
    })
  })
  it('resolves duplicate profiles by all declared fields', () => {
    const profile = initial.groups[0]
    const valid = { ...initial, groups: [profile, { ...profile }] }
    expect(findGroup(valid, nerv)).toStrictEqual(profile)
    for (const other of [
      { ...profile, name: 'Wille' },
      { ...profile, listed: false },
      { ...profile, membershipVisibility: 'public' as const },
      { ...profile, meaningVersion: 2 },
    ]) {
      for (const groups of [
        [profile, other],
        [other, profile],
      ])
        expect(findGroup({ ...initial, groups }, nerv)).toBeUndefined()
    }
  })
  it('ignores unidentifiable rows and preserves them through unrelated writes', () => {
    const state = {
      ...managed,
      groups: [noFact, ...managed.groups],
      memberships: [noFact, ...managed.memberships],
      activeGrants: [noFact, ...managed.activeGrants],
    }
    expect(canManageMembership(state, rei, nerv, tokyo)).toBe(true)
    const stored = { groups: state, invitations: [noFact] }
    const issued = issueInvitation(stored, rei, offer, nowMs)
    expect(issued.kind).toBe('issued')
    expect(issued.state.invitations[0]).toBe(noFact)
    const preview = previewInvitation(
      issued.state,
      shinji,
      offer.invitationId,
      nowMs,
    )
    if (!preview) throw new Error('missing valid invitation')
    const accepted = acceptInvitation(
      issued.state,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(accepted.kind).toBe('accepted')
    expect(accepted.state.invitations[0]).toBe(noFact)
    expect(accepted.state.groups.memberships[0]).toBe(noFact)
  })
  it('requires actual booleans for public roster and profile disclosure', () => {
    const member = {
      ...initial.memberships[0],
      publicOptIn: 'false',
    } as unknown as GroupMembership
    const profile = {
      ...initial.groups[0],
      membershipVisibility: 'public' as const,
    }
    const state = { ...initial, groups: [profile], memberships: [member] }
    expect(viewGroup(state, asuka, nerv)).toStrictEqual({
      profile: { groupId: nerv, name: 'Nerv' },
      memberDids: [],
    })
    expect(
      viewGroup(
        {
          ...state,
          groups: [{ ...profile, listed: 'false' as unknown as boolean }],
        },
        asuka,
        nerv,
      ),
    ).toBeUndefined()
  })
  it('recognizes each change outcome and invitation status', () => {
    for (const kind of ['added', 'withdrawn', 'rejected'])
      expect(
        schema.entitlementChangeSchema.safeParse({
          kind,
          state: initial,
          intents: [],
        }).success,
      ).toBe(true)
    for (const kind of ['unchanged', 'rejected', 'changed'])
      expect(
        schema.roleChangeResultSchema.safeParse({
          kind,
          state: managed,
          intents: [],
        }).success,
      ).toBe(true)
    for (const kind of ['revoked', 'issued', 'rejected'])
      expect(
        schema.invitationChangeSchema.safeParse({ kind, state: beforeIssue })
          .success,
      ).toBe(true)
    for (const status of ['pending', 'revoked', 'accepted'])
      expect(
        schema.invitationSchema.safeParse({ ...offer, inviter: rei, status })
          .success,
      ).toBe(true)
    for (const kind of ['membership-accepted', 'roles-changed'])
      expect(
        schema.membershipNoticeSchema.safeParse({
          kind,
          groupId: nerv,
          recipientDid: asuka.did,
          spaceUri: tokyo,
        }).success,
      ).toBe(true)
  })
})

it('denies ambiguous direct withdrawals regardless of which grantee comes first', () => {
  const other = { ...reiGrant, grantee: asuka }
  for (const activeGrants of [
    [reiGrant, other],
    [other, reiGrant],
  ]) {
    const state = { ...initial, activeGrants }
    const result = assertUnchangedInputs(state, () =>
      withdrawEntitlement(state, reiGrant.grant, () => {
        throw new Error('ambiguous direct grant')
      }),
    )
    expect(result).toStrictEqual({ kind: 'rejected', state, intents: [] })
    expect(result.state).toBe(state)
  }
})

it('requires a notification port on an otherwise authorized material change', () => {
  const result = changeMembershipRoles(
    managed,
    rei,
    nerv,
    asuka,
    tokyo,
    ['publisher'],
    null as never,
  )
  expect(result).toStrictEqual({
    kind: 'rejected',
    state: managed,
    intents: [],
  })
  expect(result.state).toBe(managed)
})

it('preserves unrelated malformed entries when appending grants', () => {
  const broken = null as unknown as SpaceEntitlement
  const state = { ...initial, activeGrants: [broken] }
  const result = addEntitlement(state, reiGrant.grant, () => reiGrant)
  expect(result).toStrictEqual({
    kind: 'added',
    state: { ...state, activeGrants: [broken, reiGrant] },
    intents: [],
  })
})

describe('empty state export', () => {
  it('returns a fresh empty state on every call', () => {
    const first = emptyGroupState()
    const second = emptyGroupState()
    expect(first).toStrictEqual({
      groups: [],
      memberships: [],
      activeGrants: [],
    })
    expect(second).toStrictEqual(first)
    expect(second).not.toBe(first)
    expect(schema.groupStateSchema.safeParse(first)).toStrictEqual({
      success: true,
      data: first,
    })
  })
})

describe('readonly parsed state', () => {
  it('freezes parsed rows at every level', () => {
    const parsed = schema.groupStateSchema.parse(initial)
    expect(Object.isFrozen(parsed)).toBe(true)
    expect(Object.isFrozen(parsed.groups[0])).toBe(true)
    expect(Object.isFrozen(parsed.memberships[0])).toBe(true)
    expect(Object.isFrozen(parsed.memberships[0].member)).toBe(true)
    expect(Object.isFrozen(parsed.memberships[0].roles)).toBe(true)
    expect(Object.isFrozen(parsed.memberships[0].roles[0])).toBe(true)
    expect(Object.isFrozen(parsed.activeGrants[0])).toBe(true)
    expect(Object.isFrozen(parsed.activeGrants[0].grant)).toBe(true)
    const pending = schema.invitationSchema.parse({
      ...offer,
      inviter: rei,
      status: 'pending',
    })
    expect(Object.isFrozen(pending)).toBe(true)
    expect(Object.isFrozen(pending.inviter)).toBe(true)
    expect(Object.isFrozen(pending.permissions[0])).toBe(true)
    const preview = schema.previewSchema.safeParse({
      invitationId: offer.invitationId,
      inviterDid: rei.did,
      recipientDid: shinji.did,
      groupId: nerv,
      groupName: 'Nerv',
      meaningVersion: 1,
      expiresAtMs: offer.expiresAtMs,
      permissions: [
        { spaceUri: tokyo, role: 'reader', grants: [reiGrant.grant] },
      ],
    })
    expect(preview.success).toBe(true)
    const previewRow = schema.previewSchema.parse({
      invitationId: offer.invitationId,
      inviterDid: rei.did,
      recipientDid: shinji.did,
      groupId: nerv,
      groupName: 'Nerv',
      meaningVersion: 1,
      expiresAtMs: offer.expiresAtMs,
      permissions: [
        { spaceUri: tokyo, role: 'reader', grants: [reiGrant.grant] },
      ],
    })
    expect(Object.isFrozen(previewRow)).toBe(true)
    expect(Object.isFrozen(previewRow.permissions[0].grants[0])).toBe(true)
  })

  it('rejects writes to parsed rows and to public state', () => {
    const row = schema.membershipSchema.parse(initial.memberships[0])
    expect(() => {
      // @ts-expect-error parsed rows are readonly
      row.publicOptIn = true
    }).toThrow(TypeError)
    const state: GroupState = schema.groupStateSchema.parse(initial)
    expect(() => {
      // @ts-expect-error callers cannot rewrite membership roles
      state.memberships[0].roles = []
    }).toThrow(TypeError)
    expect(() => {
      // @ts-expect-error nested grant references are readonly too
      state.activeGrants[0].grant.generation = 2
    }).toThrow(TypeError)
    const pending = schema.invitationSchema.parse({
      ...offer,
      inviter: rei,
      status: 'pending',
    })
    expect(() => {
      // @ts-expect-error stored invitation status is readonly
      pending.status = 'revoked'
    }).toThrow(TypeError)
  })
})

describe('authority fields at the operation seam', () => {
  const pristine = emptyGroupState()

  // Damage each declared field the way the schema tables do: missing, null,
  // and a wrong plain value unless the field is a closed set.
  function damagedFields(
    valid: Record<string, unknown>,
    closed: string[] = [],
  ): [string, Record<string, unknown>][] {
    const rows: [string, Record<string, unknown>][] = []
    for (const field of Object.keys(valid)) {
      const missing = { ...valid }
      delete missing[field]
      rows.push([`${field} missing`, missing])
      rows.push([`${field} null`, { ...valid, [field]: null }])
      if (!closed.includes(field))
        rows.push([`${field} wrong type`, { ...valid, [field]: 1.5 }])
    }
    return rows
  }

  const decisionCases: [string, unknown][] = [
    ...damagedFields(reiGrant),
    [
      'grantee.did missing',
      { ...reiGrant, grantee: { kind: 'human', subjectId: rei.subjectId } },
    ],
    [
      'grantee.subjectId missing',
      { ...reiGrant, grantee: { kind: 'human', did: rei.did } },
    ],
    [
      'grantee.kind unknown',
      { ...reiGrant, grantee: { ...rei, kind: 'external' } },
    ],
    ['grantee.did null', { ...reiGrant, grantee: { ...rei, did: null } }],
    ['grant.grantId missing', { ...reiGrant, grant: { generation: 1 } }],
    [
      'grant.grantId null',
      { ...reiGrant, grant: { grantId: null, generation: 1 } },
    ],
    [
      'grant.grantId empty',
      { ...reiGrant, grant: { grantId: '', generation: 1 } },
    ],
    ['grant.generation missing', { ...reiGrant, grant: { grantId: 'rei' } }],
    [
      'grant.generation zero',
      { ...reiGrant, grant: { grantId: 'rei', generation: 0 } },
    ],
    [
      'grant.generation fractional',
      { ...reiGrant, grant: { grantId: 'rei', generation: 1.5 } },
    ],
    ['roles element unknown', { ...reiGrant, roles: ['external'] }],
    ['roles element null', { ...reiGrant, roles: [null] }],
    ['roles sparse', { ...reiGrant, roles: new Array<Role>(1) }],
    ['roles not a list', { ...reiGrant, roles: 'reader' }],
  ]

  const groupDecisionCases: [string, unknown][] = [
    ...damagedFields(tokyoGrant),
    ['kind unknown', { ...tokyoGrant, kind: 'external' }],
  ]

  it('rejects every damaged entitlement decision without effects', () => {
    expect(
      addEntitlement(pristine, reiGrant.grant, () => reiGrant).kind,
      'undamaged direct decision',
    ).toBe('added')
    for (const [label, decision] of decisionCases) {
      const result = addEntitlement(
        pristine,
        reiGrant.grant,
        () => decision as unknown as SpaceEntitlement,
      )
      expect(result.kind, label).toBe('rejected')
      expect(result.state, label).toBe(pristine)
      expect(result.intents, label).toStrictEqual([])
    }
  })

  it('rejects every damaged group entitlement decision without effects', () => {
    const withNerv: GroupState = { ...pristine, groups: [initial.groups[0]] }
    expect(
      addEntitlement(withNerv, tokyoGrant.grant, () => tokyoGrant).kind,
      'undamaged group decision',
    ).toBe('added')
    for (const [label, decision] of groupDecisionCases) {
      const result = addEntitlement(
        withNerv,
        tokyoGrant.grant,
        () => decision as unknown as SpaceEntitlement,
      )
      expect(result.kind, label).toBe('rejected')
      expect(result.state, label).toBe(withNerv)
      expect(result.intents, label).toStrictEqual([])
    }
  })

  const referenceCases: [string, unknown][] = [
    ['grantId missing', { generation: 1 }],
    ['grantId null', { grantId: null, generation: 1 }],
    ['grantId wrong type', { grantId: 7, generation: 1 }],
    ['grantId empty', { grantId: '', generation: 1 }],
    ['generation missing', { grantId: 'rei' }],
    ['generation null', { grantId: 'rei', generation: null }],
    ['generation zero', { grantId: 'rei', generation: 0 }],
    ['generation fractional', { grantId: 'rei', generation: 1.5 }],
    ['generation string', { grantId: 'rei', generation: '1' }],
    [
      'generation beyond safe',
      { grantId: 'rei', generation: Number.MAX_SAFE_INTEGER + 1 },
    ],
  ]

  it('rejects damaged grant references for add and withdrawal without effects', () => {
    const state = { ...pristine, activeGrants: [reiGrant] }
    for (const [label, reference] of referenceCases) {
      const added = addEntitlement(
        state,
        reference as unknown as typeof reiGrant.grant,
        () => reiGrant,
      )
      expect(added.kind, label).toBe('rejected')
      expect(added.state, label).toBe(state)
      expect(added.intents, label).toStrictEqual([])
      const withdrawn = withdrawEntitlement(
        state,
        reference as unknown as typeof reiGrant.grant,
        () => {
          throw new Error('unexpected authorization')
        },
      )
      expect(withdrawn.kind, label).toBe('rejected')
      expect(withdrawn.state, label).toBe(state)
      expect(withdrawn.intents, label).toStrictEqual([])
    }
  })

  it('rejects non-boolean withdrawal decisions without effects', () => {
    const state = { ...pristine, activeGrants: [reiGrant] }
    for (const [label, decision] of [
      ['string', 'yes'],
      ['number', 0],
      ['null', null],
    ] as [string, unknown][]) {
      const result = withdrawEntitlement(
        state,
        reiGrant.grant,
        () => decision as unknown as boolean,
      )
      expect(result.kind, label).toBe('rejected')
      expect(result.state, label).toBe(state)
      expect(result.intents, label).toStrictEqual([])
    }
  })

  const actorCases: [string, unknown][] = [
    ['kind missing', { did: rei.did, subjectId: rei.subjectId }],
    ['kind unknown', { ...rei, kind: 'external' }],
    ['did missing', { kind: 'human', subjectId: rei.subjectId }],
    ['did null', { kind: 'human', did: null, subjectId: rei.subjectId }],
    ['did empty', { kind: 'human', did: '', subjectId: rei.subjectId }],
    ['did wrong type', { kind: 'human', did: 7, subjectId: rei.subjectId }],
    ['subjectId missing', { kind: 'human', did: rei.did }],
    ['subjectId null', { kind: 'human', did: rei.did, subjectId: null }],
    ['subjectId wrong type', { kind: 'human', did: rei.did, subjectId: 7 }],
  ]

  it('finds no membership or access for a damaged actor field', () => {
    for (const [label, actor] of actorCases) {
      expect(
        findMembership(initial, nerv, actor as HumanActor),
        label,
      ).toBeUndefined()
      expect(
        currentAccessPaths(initial, actor as unknown as Actor, tokyo, 'read'),
        label,
      ).toStrictEqual([])
      expect(
        canManageMembership(managed, actor as HumanActor, nerv, tokyo),
        label,
      ).toBe(false)
      expect(
        grantablePaths(
          managed,
          actor as HumanActor,
          nerv,
          offer.permissions[0],
        ),
        label,
      ).toStrictEqual([])
      expect(
        viewGroup(initial, actor as unknown as Actor, nerv),
        label,
      ).toBeUndefined()
      expect(leaveGroup(initial, actor as HumanActor, nerv), label).toBe(
        initial,
      )
    }
  })

  it('refuses role changes for damaged manager and member fields without effects', () => {
    for (const [label, actor] of actorCases) {
      const asManager = changeMembershipRoles(
        managed,
        actor as HumanActor,
        nerv,
        asuka,
        tokyo,
        ['publisher'],
        noNotice,
      )
      expect(asManager.kind, `manager ${label}`).toBe('rejected')
      expect(asManager.state, `manager ${label}`).toBe(managed)
      expect(asManager.intents, `manager ${label}`).toStrictEqual([])
      const asMember = changeMembershipRoles(
        managed,
        rei,
        nerv,
        actor as HumanActor,
        tokyo,
        ['publisher'],
        noNotice,
      )
      expect(asMember.kind, `member ${label}`).toBe('rejected')
      expect(asMember.state, `member ${label}`).toBe(managed)
      expect(asMember.intents, `member ${label}`).toStrictEqual([])
    }
  })

  const recipientCases: [string, unknown][] = [
    ['kind missing', { did: shinji.did, subjectId: shinji.subjectId }],
    ['kind unknown', { ...shinji, kind: 'external' }],
    ['did missing', { kind: 'human', subjectId: shinji.subjectId }],
    ['did null', { kind: 'human', did: null, subjectId: shinji.subjectId }],
    ['did empty', { kind: 'human', did: '', subjectId: shinji.subjectId }],
    ['did wrong type', { kind: 'human', did: 7, subjectId: shinji.subjectId }],
    ['subjectId missing', { kind: 'human', did: shinji.did }],
    ['subjectId null', { kind: 'human', did: shinji.did, subjectId: null }],
    ['subjectId wrong type', { kind: 'human', did: shinji.did, subjectId: 7 }],
  ]

  it('refuses invitation operations for damaged actor fields without effects', () => {
    const { state, preview } = pendingInvitation()
    expect(issueInvitation(beforeIssue, rei, offer, nowMs).kind).toBe('issued')
    expect(revokeInvitation(state, rei, offer.invitationId).kind).toBe(
      'revoked',
    )
    expect(
      acceptInvitation(state, shinji, offer.invitationId, preview, nowMs).kind,
      'undamaged recipient',
    ).toBe('accepted')
    for (const [label, actor] of actorCases) {
      const issued = issueInvitation(
        beforeIssue,
        actor as HumanActor,
        offer,
        nowMs,
      )
      expect(issued.kind, `inviter ${label}`).toBe('rejected')
      expect(issued.state, `inviter ${label}`).toBe(beforeIssue)
      const revoked = revokeInvitation(
        state,
        actor as HumanActor,
        offer.invitationId,
      )
      expect(revoked.kind, `revoker ${label}`).toBe('rejected')
      expect(revoked.state, `revoker ${label}`).toBe(state)
    }
    for (const [label, actor] of recipientCases) {
      const accepted = acceptInvitation(
        state,
        actor as HumanActor,
        offer.invitationId,
        preview,
        nowMs,
      )
      expect(accepted.kind, `recipient ${label}`).toBe('rejected')
      expect(accepted.state, `recipient ${label}`).toBe(state)
      expect(accepted.intents, `recipient ${label}`).toStrictEqual([])
    }
  })

  it('refuses damaged role lists on changeMembershipRoles without effects', () => {
    for (const [label, roles] of [
      ['not a list', 'reader'],
      ['element unknown', ['external']],
      ['element null', [null]],
      ['element number', [5]],
    ] as [string, unknown][]) {
      const result = changeMembershipRoles(
        managed,
        rei,
        nerv,
        asuka,
        tokyo,
        roles as unknown as Role[],
        noNotice,
      )
      expect(result.kind, label).toBe('rejected')
      expect(result.state, label).toBe(managed)
      expect(result.intents, label).toStrictEqual([])
    }
  })

  it('refuses non-boolean notice decisions without effects', () => {
    for (const [label, decision] of [
      ['string', 'yes'],
      ['number', 0],
      ['null', null],
    ] as [string, unknown][]) {
      const result = changeMembershipRoles(
        managed,
        rei,
        nerv,
        asuka,
        tokyo,
        ['publisher'],
        (() => decision) as unknown as (change: RoleChange) => boolean,
      )
      expect(result.kind, label).toBe('rejected')
      expect(result.state, label).toBe(managed)
      expect(result.intents, label).toStrictEqual([])
    }
  })

  const offerCases: [string, unknown][] = [
    ...damagedFields(offer, ['kind', 'role', 'status']),
    [
      'permission missing spaceUri',
      { ...offer, permissions: [{ role: 'reader' }] },
    ],
    [
      'permission unknown role',
      { ...offer, permissions: [{ spaceUri: tokyo, role: 'external' }] },
    ],
    ['permission null', { ...offer, permissions: [null] }],
    [
      'permissions sparse',
      {
        ...offer,
        permissions: new Array<(typeof offer.permissions)[number]>(1),
      },
    ],
    ['permissions not a list', { ...offer, permissions: 'reader' }],
  ]

  it('refuses issuance for every damaged offer field without effects', () => {
    for (const [label, damaged] of offerCases) {
      const result = issueInvitation(
        beforeIssue,
        rei,
        damaged as unknown as InvitationOffer,
        nowMs,
      )
      expect(result.kind, label).toBe('rejected')
      expect(result.state, label).toBe(beforeIssue)
    }
  })

  it('drops extra keys from the invitation row the operation writes', () => {
    const paddedInviter = { ...rei, metadata: 'caller-only' }
    const paddedOffer = { ...offer, metadata: 'caller-only' }
    const withExtra = issueInvitation(
      beforeIssue,
      paddedInviter,
      paddedOffer,
      nowMs,
    )
    const withoutExtra = issueInvitation(beforeIssue, rei, offer, nowMs)
    expect(withExtra.kind).toBe('issued')
    expect(withExtra).toStrictEqual(withoutExtra)
    const invitations = withExtra.state.invitations
    const row = invitations[invitations.length - 1]
    expect(Object.hasOwn(row, 'metadata')).toBe(false)
    expect(row.inviter).toStrictEqual(rei)
    expect(Object.keys(row).sort()).toStrictEqual([
      'expiresAtMs',
      'groupId',
      'invitationId',
      'inviter',
      'permissions',
      'recipientDid',
      'status',
    ])
  })

  it('writes the exact stored status through each transition and refuses damaged statuses', () => {
    const { state } = pendingInvitation()
    expect(state.invitations[0].status).toBe('pending')
    const revoked = revokeInvitation(state, rei, offer.invitationId)
    expect(revoked.kind).toBe('revoked')
    expect(revoked.state.invitations[0].status).toBe('revoked')
    const again = pendingInvitation()
    const accepted = acceptInvitation(
      again.state,
      shinji,
      offer.invitationId,
      again.preview,
      nowMs,
    )
    expect(accepted.kind).toBe('accepted')
    expect(accepted.state.invitations[0].status).toBe('accepted')
    for (const [label, status] of [
      ['unknown', 'external'],
      ['number', 5],
      ['null', null],
    ] as [string, unknown][]) {
      const pendingRow = again.state.invitations[0]
      const damagedRow = {
        ...pendingRow,
        status,
      } as unknown as typeof pendingRow
      const damaged = { ...again.state, invitations: [damagedRow] }
      expect(
        previewInvitation(damaged, shinji, offer.invitationId, nowMs),
        label,
      ).toBeUndefined()
      const refusedAccept = acceptInvitation(
        damaged,
        shinji,
        offer.invitationId,
        again.preview,
        nowMs,
      )
      expect(refusedAccept.kind, label).toBe('rejected')
      expect(refusedAccept.state, label).toBe(damaged)
      expect(refusedAccept.intents, label).toStrictEqual([])
      const refusedRevoke = revokeInvitation(damaged, rei, offer.invitationId)
      expect(refusedRevoke, label).toStrictEqual({
        kind: 'rejected',
        state: damaged,
      })
    }
  })

  const reviewedCases: [string, unknown][] = [
    ['spaceUri missing', { role: 'reader', grants: [reiGrant.grant] }],
    [
      'spaceUri null',
      { spaceUri: null, role: 'reader', grants: [reiGrant.grant] },
    ],
    [
      'spaceUri wrong type',
      { spaceUri: 7, role: 'reader', grants: [reiGrant.grant] },
    ],
    ['role missing', { spaceUri: tokyo, grants: [reiGrant.grant] }],
    [
      'role unknown',
      { spaceUri: tokyo, role: 'external', grants: [reiGrant.grant] },
    ],
    ['role wrong type', { spaceUri: tokyo, role: 7, grants: [reiGrant.grant] }],
    ['grants missing', { spaceUri: tokyo, role: 'reader' }],
    ['grants null', { spaceUri: tokyo, role: 'reader', grants: null }],
    [
      'grants element missing grantId',
      { spaceUri: tokyo, role: 'reader', grants: [{ generation: 1 }] },
    ],
    [
      'grants element generation zero',
      {
        spaceUri: tokyo,
        role: 'reader',
        grants: [{ grantId: 'rei', generation: 0 }],
      },
    ],
    [
      'grants element generation fractional',
      {
        spaceUri: tokyo,
        role: 'reader',
        grants: [{ grantId: 'rei', generation: 1.5 }],
      },
    ],
    [
      'grants element null',
      { spaceUri: tokyo, role: 'reader', grants: [null] },
    ],
    [
      'grants sparse',
      {
        spaceUri: tokyo,
        role: 'reader',
        grants: new Array<typeof reiGrant.grant>(1),
      },
    ],
  ]

  it('refuses acceptance when a reviewed grant tuple is damaged', () => {
    const { state, preview } = pendingInvitation()
    for (const [label, damaged] of reviewedCases) {
      const reviewed = {
        ...preview,
        permissions: [damaged, ...preview.permissions.slice(1)],
      }
      const result = acceptInvitation(
        state,
        shinji,
        offer.invitationId,
        reviewed as unknown as InvitationPreview,
        nowMs,
      )
      expect(result.kind, label).toBe('rejected')
      expect(result.state, label).toBe(state)
      expect(result.intents, label).toStrictEqual([])
    }
  })

  it('refuses acceptance when a reviewed preview field is damaged', () => {
    const { state, preview } = pendingInvitation()
    for (const [label, damaged] of damagedFields(preview)) {
      const result = acceptInvitation(
        state,
        shinji,
        offer.invitationId,
        damaged as unknown as InvitationPreview,
        nowMs,
      )
      expect(result.kind, label).toBe('rejected')
      expect(result.state, label).toBe(state)
      expect(result.intents, label).toStrictEqual([])
    }
  })

  it('treats a reviewed tuple with an extra key as the same tuple without it', () => {
    const { state, preview } = pendingInvitation()
    const padded = {
      ...preview,
      permissions: [
        { ...preview.permissions[0], metadata: 'caller-only' },
        ...preview.permissions.slice(1),
      ],
    }
    const paddedResult = acceptInvitation(
      state,
      shinji,
      offer.invitationId,
      padded,
      nowMs,
    )
    const plainResult = acceptInvitation(
      state,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(paddedResult.kind).toBe('accepted')
    expect(paddedResult).toStrictEqual(plainResult)
    expect(paddedResult.state.groups.memberships.at(-1)?.roles).toStrictEqual(
      plainResult.state.groups.memberships.at(-1)?.roles,
    )
  })

  it('drops extra recipient keys from the membership row acceptance writes', () => {
    const { state, preview } = pendingInvitation()
    const paddedRecipient = { ...shinji, metadata: 'caller-only' }
    const plainResult = acceptInvitation(
      state,
      shinji,
      offer.invitationId,
      preview,
      nowMs,
    )
    const paddedResult = acceptInvitation(
      state,
      paddedRecipient,
      offer.invitationId,
      preview,
      nowMs,
    )
    expect(paddedResult.kind).toBe('accepted')
    expect(paddedResult).toStrictEqual(plainResult)
    const memberships = paddedResult.state.groups.memberships
    const row = memberships[memberships.length - 1]
    expect(row.member).toStrictEqual(shinji)
    expect(Object.hasOwn(row.member, 'metadata')).toBe(false)
    expect(Object.keys(row).sort()).toStrictEqual([
      'groupId',
      'member',
      'publicOptIn',
      'roles',
    ])
  })

  it('keeps the membership row free of caller keys on a role change', () => {
    const paddedMember = { ...asuka, metadata: 'caller-only' }
    const result = changeMembershipRoles(
      managed,
      rei,
      nerv,
      paddedMember,
      tokyo,
      ['publisher'],
      noNotice,
    )
    expect(result.kind).toBe('changed')
    const row = result.state.memberships.find(
      (entry) => entry.member.did === asuka.did,
    )
    expect(row?.member).toStrictEqual(asuka)
    expect(Object.hasOwn(row?.member ?? {}, 'metadata')).toBe(false)
  })

  it('treats a damaged stored profile field as no fact', () => {
    for (const [label, damaged] of damagedFields(initial.groups[0], [
      'membershipVisibility',
    ])) {
      const state = { ...initial, groups: [damaged as unknown as GroupProfile] }
      expect(findGroup(state, nerv), label).toBeUndefined()
      expect(viewGroup(state, rei, nerv), label).toBeUndefined()
      // The independent direct path survives; only the group path is denied.
      expect(
        currentAccessPaths(state, rei, tokyo, 'read'),
        label,
      ).toStrictEqual([{ kind: 'direct', grant: reiGrant.grant }])
    }
    const profile = {
      ...initial.groups[0],
      membershipVisibility: 'external',
    } as unknown as GroupProfile
    const state = { ...initial, groups: [profile] }
    expect(viewGroup(state, asuka, nerv)).toBeUndefined()
    const stored = { groups: state, invitations: [] }
    const refused = issueInvitation(stored, rei, offer, nowMs)
    expect(refused.kind).toBe('rejected')
    expect(refused.state).toBe(stored)
  })
})

describe('group operations against a small model', () => {
  const misato: HumanActor = {
    kind: 'human',
    did: 'did:plc:misato',
    subjectId: 'misato',
  }
  const people: HumanActor[] = [rei, asuka, shinji, misato]
  const propertyGroups: GroupId[] = [nerv, wille]
  const groupNames = new Map<string, string>([
    [nerv, 'Nerv'],
    [wille, 'Wille'],
  ])
  const spaces = [tokyo, hakone]
  // The readers are compared for the roles that a seed grant omits.
  const checkedRoles: Role[] = ['contributor', 'publisher']
  const actions = ['read', 'contribute', 'publish', 'expand-audience'] as const
  const baseMs = 1_800_000_000_000
  // Seed 20261130, 200 runs. Replay a failure with
  // fc.assert(property, { seed: 20261130, path: '<counterexample path>' }).
  const SEED = 20261130
  const RUNS = 200

  const ACTIONS_BY_ROLE: Record<Role, readonly string[]> = {
    reader: ['read'],
    contributor: ['contribute'],
    publisher: ['publish', 'expand-audience'],
    manager: ['manage-membership', 'expand-audience'],
  }

  // The Hakone grant omits publisher and the Wille grant omits contributor,
  // so a role without a covering grant is reachable.
  const seedGrants: GroupGrant[] = [
    {
      kind: 'group',
      groupId: nerv,
      grant: { grantId: 'nerv-tokyo', generation: 1 },
      spaceUri: tokyo,
      roles: ['reader', 'contributor', 'publisher', 'manager'],
    },
    {
      kind: 'group',
      groupId: nerv,
      grant: { grantId: 'nerv-hakone', generation: 1 },
      spaceUri: hakone,
      roles: ['reader', 'contributor', 'manager'],
    },
    {
      kind: 'group',
      groupId: wille,
      grant: { grantId: 'wille-tokyo', generation: 1 },
      spaceUri: tokyo,
      roles: ['reader', 'publisher', 'manager'],
    },
  ]
  const foundingMembers: GroupMembership[] = [
    {
      groupId: nerv,
      member: rei,
      roles: [
        { spaceUri: tokyo, role: 'manager' },
        { spaceUri: hakone, role: 'manager' },
      ],
      publicOptIn: false,
    },
    {
      groupId: wille,
      member: misato,
      roles: [{ spaceUri: tokyo, role: 'manager' }],
      publicOptIn: false,
    },
  ]

  // Profiles and founding members are trusted seed data, because the lane
  // has no operation that creates them. Every seed grant comes from
  // addEntitlement.
  const seedFixture: InvitationState = schema.invitationStateSchema.parse({
    groups: {
      ...emptyGroupState(),
      groups: [
        {
          groupId: nerv,
          name: 'Nerv',
          listed: true,
          membershipVisibility: 'private',
          meaningVersion: 1,
        },
        {
          groupId: wille,
          name: 'Wille',
          listed: false,
          membershipVisibility: 'private',
          meaningVersion: 1,
        },
      ],
      memberships: foundingMembers,
    },
    invitations: [],
  })

  function seedState(): InvitationState {
    let groups = seedFixture.groups
    for (const grant of seedGrants) {
      const result = addEntitlement(groups, grant.grant, () => grant)
      expect(result.kind, `seed grant ${grant.grant.grantId}`).toBe('added')
      groups = result.state
    }
    return { ...seedFixture, groups }
  }

  type OperationName =
    | 'addEntitlement'
    | 'withdrawEntitlement'
    | 'issueInvitation'
    | 'revokeInvitation'
    | 'acceptInvitation'
    | 'leaveGroup'
    | 'changeMembershipRoles'
  const operationNames: OperationName[] = [
    'addEntitlement',
    'withdrawEntitlement',
    'issueInvitation',
    'revokeInvitation',
    'acceptInvitation',
    'leaveGroup',
    'changeMembershipRoles',
  ]

  // The model predicts each result from the command's inputs alone. It holds
  // the membership rows with their roles per space, the active grants and
  // the invitations, and it never reads a row an operation returned.
  interface Departure {
    groupId: GroupId
    person: HumanActor
  }
  interface PropertyModel {
    memberships: GroupMembership[]
    grants: SpaceEntitlement[]
    invitations: Invitation[]
    issuedMeanings: Map<string, InvitationPreview>
    foundingInvitations: Set<string>
    departures: Map<string, Departure>
    issueCount: number
    events: Set<string>
  }
  interface PropertyReal {
    state: InvitationState
    junk: unknown
  }
  type GroupCommand = fc.Command<PropertyModel, PropertyReal>

  const seedModel = (): PropertyModel => ({
    memberships: [...foundingMembers],
    grants: [...seedGrants],
    invitations: [],
    issuedMeanings: new Map(),
    foundingInvitations: new Set(),
    departures: new Map(),
    issueCount: 0,
    events: new Set(),
  })

  // Coverage across all runs: runs that reached each state or event, and
  // refused commands per operation.
  const runCounts = new Map<string, number>()
  const damagedRefusals = new Map<OperationName, number>()
  const unauthorizedRefusals = new Map<OperationName, number>()
  const tally = <K>(counts: Map<K, number>, key: K): void => {
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const RUN_FLOORS: [string, number][] = [
    ['accepted invitation', 150],
    ['changed roles', 100],
    ['non-founding departure', 50],
    ['re-join after leaving', 25],
    ['one person in two groups', 25],
    ['non-founding Hakone role', 25],
    ['non-founding inviter accepted', 10],
    ['review required', 25],
    ['withdrawn grant with a member path', 25],
    ['revoked invitation', 25],
    ['Wille roster of 2', 25],
    ['Nerv roster of 3', 25],
  ]
  const DAMAGED_FLOOR = 100
  const UNAUTHORIZED_FLOOR = 25

  const fieldOf = (value: unknown, field: string): unknown =>
    typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)[field]
      : undefined
  const actorKey = (person: unknown): string =>
    `${String(fieldOf(person, 'did'))}|${String(fieldOf(person, 'subjectId'))}`
  const refKey = (reference: unknown): string =>
    `${String(fieldOf(reference, 'grantId'))}|${String(fieldOf(reference, 'generation'))}`
  const isHumanLike = (person: unknown): boolean =>
    fieldOf(person, 'kind') === 'human' &&
    typeof fieldOf(person, 'did') === 'string' &&
    typeof fieldOf(person, 'subjectId') === 'string'
  const sameRef = (left: GrantRef, right: GrantRef): boolean =>
    left.grantId === right.grantId && left.generation === right.generation
  const isFounding = (groupId: string, person: HumanActor): boolean =>
    foundingMembers.some(
      (row) =>
        row.groupId === groupId && actorKey(row.member) === actorKey(person),
    )
  const pick = <T>(list: readonly T[], index: number): T | undefined =>
    list.length === 0 ? undefined : list[index % list.length]

  const rowIndex = (
    model: PropertyModel,
    groupId: string,
    person: unknown,
  ): number =>
    isHumanLike(person)
      ? model.memberships.findIndex(
          (row) =>
            row.groupId === groupId &&
            actorKey(row.member) === actorKey(person),
        )
      : -1
  const rosterOf = (model: PropertyModel, groupId: string): GroupMembership[] =>
    model.memberships.filter((row) => row.groupId === groupId)

  // A manager holds the manager role in the space, and a group grant for that
  // group and space includes the manager role.
  function managerGrants(
    model: PropertyModel,
    actor: HumanActor,
    groupId: string,
    spaceUri: string,
  ): GroupGrant[] {
    const row: GroupMembership | undefined =
      model.memberships[rowIndex(model, groupId, actor)]
    if (
      row === undefined ||
      !row.roles.some(
        (entry) => entry.spaceUri === spaceUri && entry.role === 'manager',
      )
    )
      return []
    return model.grants.filter(
      (grant): grant is GroupGrant =>
        grant.kind === 'group' &&
        grant.groupId === groupId &&
        grant.spaceUri === spaceUri &&
        grant.roles.includes('manager'),
    )
  }
  const manages = (
    model: PropertyModel,
    actor: HumanActor,
    groupId: string,
    spaceUri: string,
  ): boolean => managerGrants(model, actor, groupId, spaceUri).length > 0
  const grantable = (
    model: PropertyModel,
    actor: HumanActor,
    groupId: string,
    permission: ScopedRole,
  ): GrantRef[] =>
    managerGrants(model, actor, groupId, permission.spaceUri)
      .filter((grant) => grant.roles.includes(permission.role))
      .map((grant) => grant.grant)

  function modelMeaning(
    model: PropertyModel,
    invitation: Invitation,
  ): InvitationPreview | undefined {
    const groupName = groupNames.get(invitation.groupId)
    if (groupName === undefined || invitation.permissions.length === 0)
      return undefined
    const permissions = []
    for (const permission of invitation.permissions) {
      const grants = grantable(
        model,
        invitation.inviter,
        invitation.groupId,
        permission,
      )
      if (grants.length === 0) return undefined
      permissions.push({
        spaceUri: permission.spaceUri,
        role: permission.role,
        grants,
      })
    }
    return {
      invitationId: invitation.invitationId,
      inviterDid: invitation.inviter.did,
      recipientDid: invitation.recipientDid,
      groupId: invitation.groupId,
      groupName,
      meaningVersion: 1,
      expiresAtMs: invitation.expiresAtMs,
      permissions,
    }
  }
  // Two meanings are the same when every field matches and the permissions,
  // with their grants, are equal as multisets.
  const meaningKey = (meaning: InvitationPreview): string =>
    JSON.stringify([
      meaning.invitationId,
      meaning.inviterDid,
      meaning.recipientDid,
      meaning.groupId,
      meaning.groupName,
      meaning.meaningVersion,
      meaning.expiresAtMs,
      meaning.permissions
        .map(
          (permission) =>
            `${permission.spaceUri} ${permission.role} ${permission.grants
              .map(refKey)
              .sort()
              .join(',')}`,
        )
        .sort(),
    ])

  function managerSeats(
    model: PropertyModel,
  ): { groupId: GroupId; person: HumanActor; spaceUri: string }[] {
    return model.memberships.flatMap((row) =>
      row.roles
        .filter((entry) => entry.role === 'manager')
        .map((entry) => ({
          groupId: row.groupId,
          person: row.member,
          spaceUri: entry.spaceUri,
        })),
    )
  }

  function expectedPaths(
    model: PropertyModel,
    person: unknown,
    spaceUri: string,
    action: string,
  ): AccessPath[] {
    if (!isHumanLike(person)) return []
    const paths: AccessPath[] = []
    for (const grant of model.grants) {
      if (grant.spaceUri !== spaceUri) continue
      const allowed = grant.roles.filter((role) =>
        ACTIONS_BY_ROLE[role].includes(action),
      )
      if (allowed.length === 0) continue
      if (grant.kind === 'direct') {
        if (actorKey(grant.grantee) === actorKey(person))
          paths.push({ kind: 'direct', grant: grant.grant })
        continue
      }
      const row: GroupMembership | undefined =
        model.memberships[rowIndex(model, grant.groupId, person)]
      if (
        row !== undefined &&
        allowed.some((role) =>
          row.roles.some(
            (entry) => entry.spaceUri === spaceUri && entry.role === role,
          ),
        )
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

  function assertRowsParse(
    rows: readonly unknown[],
    rowSchema: ZodType,
    label: string,
  ): void {
    for (let index = 0; index < rows.length; index++) {
      if (!Object.hasOwn(rows, index)) continue
      expect(
        rowSchema.safeParse(rows[index]).success,
        `${label} row ${index}`,
      ).toBe(true)
    }
  }

  // Rows the command did not write keep their object identity.
  function expectSameRows(
    actual: readonly unknown[],
    expected: readonly unknown[],
    label: string,
  ): void {
    expect(actual, label).toHaveLength(expected.length)
    expected.forEach((row, index) => {
      expect(actual[index], `${label} row ${index}`).toBe(row)
    })
  }

  function noteCoverage(model: PropertyModel): void {
    const nervRoster = rosterOf(model, nerv)
    const willeRoster = rosterOf(model, wille)
    if (willeRoster.length >= 2) model.events.add('Wille roster of 2')
    if (nervRoster.length >= 3) model.events.add('Nerv roster of 3')
    if (
      nervRoster.some((row) =>
        willeRoster.some((other) => other.member.did === row.member.did),
      )
    )
      model.events.add('one person in two groups')
    if (
      model.memberships.some(
        (row) =>
          !isFounding(row.groupId, row.member) &&
          row.roles.some((entry) => entry.spaceUri === hakone),
      )
    )
      model.events.add('non-founding Hakone role')
  }

  function assertInvariants(model: PropertyModel, real: PropertyReal): void {
    const state = real.state
    expect(
      schema.invitationStateSchema.safeParse(state).success,
      'state parses',
    ).toBe(true)
    assertRowsParse(state.groups.groups, schema.profileSchema, 'profile')
    assertRowsParse(
      state.groups.memberships,
      schema.membershipSchema,
      'membership',
    )
    assertRowsParse(
      state.groups.activeGrants,
      schema.entitlementSchema,
      'grant',
    )
    assertRowsParse(state.invitations, schema.invitationSchema, 'invitation')
    const memberIds = new Set<string>()
    for (let index = 0; index < state.groups.memberships.length; index++) {
      if (!Object.hasOwn(state.groups.memberships, index)) continue
      const row = state.groups.memberships[index]
      const id = `${String(row.groupId)}|${actorKey(row.member)}`
      expect(memberIds.has(id), `duplicate membership ${id}`).toBe(false)
      memberIds.add(id)
    }
    const seenGrants = new Set<string>()
    for (let index = 0; index < state.groups.activeGrants.length; index++) {
      if (!Object.hasOwn(state.groups.activeGrants, index)) continue
      const id = refKey(state.groups.activeGrants[index].grant)
      expect(seenGrants.has(id), `duplicate grant ${id}`).toBe(false)
      seenGrants.add(id)
    }
    const seenInvitations = new Set<string>()
    for (let index = 0; index < state.invitations.length; index++) {
      if (!Object.hasOwn(state.invitations, index)) continue
      const id = state.invitations[index].invitationId
      expect(seenInvitations.has(id), `duplicate invitation ${id}`).toBe(false)
      seenInvitations.add(id)
    }
    expect(state.groups.groups, 'profiles').toBe(seedFixture.groups.groups)
    expect(state.groups.memberships, 'membership rows').toEqual(
      model.memberships,
    )
    expect(state.groups.activeGrants, 'grant rows').toEqual(model.grants)
    expect(state.invitations, 'invitation rows').toEqual(model.invitations)

    // Compare every reader with the model in one assertion per kind; the
    // keys name the reader, the actor and the arguments.
    const pending = model.invitations.filter(
      (invitation) => invitation.status === 'pending',
    )
    const actual: Record<string, unknown> = {}
    const predicted: Record<string, unknown> = {}
    for (const person of [...people, real.junk]) {
      const human = person as HumanActor
      const who = actorKey(person)
      for (const groupId of propertyGroups) {
        findGroup(state.groups, groupId)
        findMembership(state.groups, groupId, human)
        viewGroup(state.groups, person as Actor, groupId)
      }
      for (const invitation of pending) {
        const key = `preview ${who} ${invitation.invitationId}`
        actual[key] = previewInvitation(
          state,
          human,
          invitation.invitationId,
          invitation.expiresAtMs - 1,
        )
        predicted[key] =
          schema.humanActorSchema.safeParse(person).data?.did ===
          invitation.recipientDid
            ? modelMeaning(model, invitation)
            : undefined
      }
      for (const space of spaces) {
        for (const action of actions) {
          const key = `paths ${who} ${space} ${action}`
          actual[key] = currentAccessPaths(
            state.groups,
            person as Actor,
            space,
            action,
          )
          predicted[key] = expectedPaths(model, person, space, action)
        }
      }
      for (const groupId of propertyGroups) {
        for (const space of spaces) {
          const key = `manages ${who} ${groupId} ${space}`
          actual[key] = canManageMembership(state.groups, human, groupId, space)
          predicted[key] = manages(model, human, groupId, space)
          for (const role of checkedRoles) {
            const permission = { spaceUri: space, role }
            const grantKey = `grantable ${who} ${groupId} ${space} ${role}`
            actual[grantKey] = grantablePaths(
              state.groups,
              human,
              groupId,
              permission,
            )
            predicted[grantKey] = grantable(model, human, groupId, permission)
          }
        }
        if (!isHumanLike(person)) continue
        const member = rowIndex(model, groupId, person) !== -1
        actual[`member ${who} ${groupId}`] =
          findMembership(state.groups, groupId, human) !== undefined
        predicted[`member ${who} ${groupId}`] = member
        const view = viewGroup(state.groups, person as Actor, groupId)
        // An outsider's view of a private group equals the view with an
        // empty roster; a member sees the whole roster.
        actual[`view ${who} ${groupId}`] = view
        predicted[`view ${who} ${groupId}`] = member
          ? {
              profile: { groupId, name: groupNames.get(groupId) },
              memberDids: rosterOf(model, groupId).map((row) => row.member.did),
            }
          : viewGroup(
              { ...state.groups, memberships: [] },
              person as Actor,
              groupId,
            )
      }
    }
    expect(actual, 'readers agree with the model').toEqual(predicted)
    // A member who left has no group path until an invitation is accepted
    // afterwards.
    const leaked: unknown[] = []
    for (const { groupId, person } of model.departures.values()) {
      for (const space of spaces) {
        for (const action of actions) {
          const paths =
            (actual[`paths ${actorKey(person)} ${space} ${action}`] as
              AccessPath[] | undefined) ??
            currentAccessPaths(state.groups, person, space, action)
          leaked.push(
            ...paths.filter(
              (path) => path.kind === 'group' && path.groupId === groupId,
            ),
          )
        }
      }
    }
    expect(
      leaked,
      'no group path until an invitation is accepted afterwards',
    ).toStrictEqual([])
    noteCoverage(model)
  }

  // Each success condition comes from the model before the call. A success
  // must meet every condition, and the model must predict each refusal.
  function expectConditions(
    operation: OperationName,
    succeeded: boolean,
    conditions: Record<string, boolean>,
    refusalPredicted = !Object.values(conditions).every(Boolean),
  ): void {
    if (succeeded)
      expect(conditions, `${operation} conditions`).toEqual(
        Object.fromEntries(Object.keys(conditions).map((name) => [name, true])),
      )
    else
      expect(
        refusalPredicted,
        `${operation} refusal predicted by the model`,
      ).toBe(true)
  }

  function refusal(
    operation: OperationName,
    wellFormed: boolean,
    result: { kind: string; state: unknown; intents?: unknown },
    before: unknown,
  ): void {
    expect(result.kind, `${operation} refused`).toBe('rejected')
    expect(result.state, `${operation} refused state`).toBe(before)
    if ('intents' in result)
      expect(result.intents, `${operation} refused intents`).toStrictEqual([])
    tally(wellFormed ? unauthorizedRefusals : damagedRefusals, operation)
  }

  // Valid values come from small shared pools and from the model at run
  // time, so the commands interact. Plain-data damage comes from
  // fc.jsonValue (fc.anything restricted to JSON-like values) and from
  // objects with missing fields, wrong types and unknown enum strings.
  const junkJson = fc.jsonValue({ maxDepth: 3 })
  const validPerson = fc.constantFrom(...people)
  const validGroupId = fc.constantFrom(nerv, wille)
  const validSpace = fc.constantFrom(...spaces)
  const validGrantRef = fc.record({
    grantId: fc.constantFrom(
      'nerv-tokyo',
      'nerv-hakone',
      'wille-tokyo',
      'extra',
      'direct',
    ),
    generation: fc.constantFrom(1, 2),
  })
  const validRoles = fc.constantFrom<Role[]>(
    [],
    ['reader'],
    ['contributor'],
    ['publisher'],
    ['manager'],
    ['manager', 'reader'],
    ['reader', 'reader'],
    ['reader', 'contributor', 'publisher', 'manager'],
  )
  const tokyoReader: ScopedRole = { spaceUri: tokyo, role: 'reader' }
  const offerPermissions = fc.oneof(
    { arbitrary: fc.constant([tokyoReader]), weight: 3 },
    {
      arbitrary: fc.constant([
        tokyoReader,
        { spaceUri: tokyo, role: 'contributor' as Role },
      ]),
      weight: 2,
    },
    {
      arbitrary: fc.constant([{ spaceUri: tokyo, role: 'manager' as Role }]),
      weight: 2,
    },
    {
      arbitrary: fc.constant([{ spaceUri: tokyo, role: 'publisher' as Role }]),
      weight: 1,
    },
    {
      arbitrary: fc.constant([{ spaceUri: hakone, role: 'reader' as Role }]),
      weight: 2,
    },
    {
      arbitrary: fc.constant([
        { spaceUri: hakone, role: 'contributor' as Role },
        tokyoReader,
      ]),
      weight: 2,
    },
    {
      arbitrary: fc.constant([{ spaceUri: hakone, role: 'manager' as Role }]),
      weight: 1,
    },
    {
      arbitrary: fc.constant([{ spaceUri: hakone, role: 'publisher' as Role }]),
      weight: 1,
    },
    { arbitrary: fc.constant([tokyoReader, tokyoReader]), weight: 1 },
    { arbitrary: fc.constant([] as ScopedRole[]), weight: 1 },
  )
  // Offers that fit a manager's seat in one space.
  const seatOffers: Record<string, ScopedRole[][]> = {
    [tokyo]: [
      [tokyoReader],
      [tokyoReader, { spaceUri: tokyo, role: 'contributor' }],
      [{ spaceUri: tokyo, role: 'manager' }],
      [{ spaceUri: tokyo, role: 'publisher' }],
    ],
    [hakone]: [
      [{ spaceUri: hakone, role: 'reader' }],
      [{ spaceUri: hakone, role: 'contributor' }],
      [{ spaceUri: hakone, role: 'manager' }],
      [
        { spaceUri: hakone, role: 'reader' },
        { spaceUri: hakone, role: 'contributor' },
      ],
    ],
  }
  const validOffer = fc.record({
    invitationId: fc.constantFrom('invite-0', 'invite-1'),
    recipientDid: validPerson.map((person) => person.did),
    groupId: validGroupId,
    permissions: offerPermissions,
    expiresAtMs: fc.constantFrom(baseMs + 2, baseMs + 5000),
  })
  const decisionBody = fc.oneof(
    fc.record({
      kind: fc.constant('direct' as const),
      spaceUri: validSpace,
      roles: validRoles,
      grantee: validPerson,
    }),
    fc.record({
      kind: fc.constant('group' as const),
      spaceUri: validSpace,
      roles: validRoles,
      groupId: fc.oneof(
        { arbitrary: validGroupId, weight: 5 },
        { arbitrary: fc.constant('group-3' as GroupId), weight: 1 },
      ),
    }),
  )
  const validDecision = fc
    .tuple(validGrantRef, decisionBody)
    .map(([grant, body]) => ({ ...body, grant }))

  const damagedVariants = (person: HumanActor): unknown[] => [
    { did: person.did, subjectId: person.subjectId },
    { ...person, kind: 'external' },
    { ...person, subjectId: 7 },
  ]
  const junkPerson = fc.oneof(
    junkJson,
    validPerson.map((person) => ({
      did: person.did,
      subjectId: person.subjectId,
    })),
    validPerson.map((person) => ({ kind: person.kind, did: person.did })),
    validPerson.map((person) => ({
      kind: person.kind,
      subjectId: person.subjectId,
    })),
    validPerson.map((person) => ({ ...person, kind: 'external' })),
    validPerson.map((person) => ({ ...person, did: null })),
    validPerson.map((person) => ({ ...person, subjectId: 7 })),
  )
  const junkGrantRef = fc.oneof(
    junkJson,
    validGrantRef.map((ref) => ({ generation: ref.generation })),
    validGrantRef.map((ref) => ({ grantId: ref.grantId })),
    validGrantRef.map((ref) => ({ grantId: ref.grantId, generation: 0 })),
    validGrantRef.map((ref) => ({ grantId: ref.grantId, generation: 1.5 })),
    validGrantRef.map((ref) => ({ grantId: '', generation: ref.generation })),
    validGrantRef.map((ref) => ({ grantId: ref.grantId, generation: '1' })),
  )
  const junkRoles = fc.oneof(
    junkJson,
    fc.constant('reader'),
    fc.constant([null]),
    fc.constant([7]),
    fc.constant(['external']),
    fc.constant(new Array<Role>(1)),
  )
  const junkDecision = fc.oneof(
    junkJson,
    validDecision.map((decision) => ({ ...decision, kind: 'external' })),
    validDecision.map((decision) => {
      const { kind: _kind, ...rest } = decision
      return rest
    }),
    validDecision.map((decision) => ({ ...decision, roles: 'reader' })),
    validDecision.map((decision) => ({ ...decision, grant: null })),
    validDecision.map((decision) => ({ ...decision, spaceUri: 7 })),
  )
  const junkOffer = fc.oneof(
    junkJson,
    validOffer.map((input) => {
      const { recipientDid: _recipient, ...rest } = input
      return rest
    }),
    validOffer.map((input) => ({ ...input, invitationId: '' })),
    validOffer.map((input) => ({ ...input, groupId: 7 })),
    validOffer.map((input) => ({ ...input, expiresAtMs: 'soon' })),
    validOffer.map((input) => ({ ...input, expiresAtMs: baseMs + 0.5 })),
    validOffer.map((input) => ({ ...input, permissions: ['external'] })),
    validOffer.map((input) => ({
      ...input,
      permissions: [{ role: 'reader' }],
    })),
    validOffer.map((input) => ({ ...input, permissions: [null] })),
  )
  const junkInstant = fc.oneof(
    fc.constant(1.5),
    fc.constant('now'),
    fc.constant(null),
    junkJson,
  )
  const notifyDecision = fc.oneof(
    { arbitrary: fc.constant(true), weight: 6 },
    { arbitrary: fc.constant(false), weight: 6 },
    { arbitrary: fc.constantFrom('yes', null, undefined), weight: 1 },
  )
  const mode = <T extends string>(...entries: [T, number][]): fc.Arbitrary<T> =>
    fc.oneof(
      ...entries.map(([value, weight]) => ({
        arbitrary: fc.constant(value),
        weight,
      })),
    )

  function command<A>(
    args: fc.Arbitrary<A>,
    run: (model: PropertyModel, real: PropertyReal, value: A) => string,
  ): fc.Arbitrary<GroupCommand> {
    return args.map((value) => {
      let shown = 'not run'
      return {
        check: () => true,
        run: (model: PropertyModel, real: PropertyReal) => {
          shown = run(model, real, value)
          assertInvariants(model, real)
        },
        toString: () => shown,
      }
    })
  }

  const addCommand = command(
    fc.oneof(
      {
        arbitrary: fc.constantFrom(...seedGrants).map((grant) => ({
          reference: grant.grant as unknown,
          decision: grant as unknown,
        })),
        weight: 5,
      },
      {
        arbitrary: fc
          .tuple(validGrantRef, decisionBody)
          .map(([reference, body]) => ({
            reference: reference as unknown,
            decision: { ...body, grant: reference } as unknown,
          })),
        weight: 3,
      },
      {
        arbitrary: fc.record({
          reference: validGrantRef as fc.Arbitrary<unknown>,
          decision: fc.oneof(validDecision, fc.constant(undefined)),
        }),
        weight: 1,
      },
      {
        arbitrary: fc.record({
          reference: fc.oneof(validGrantRef, junkGrantRef),
          decision: fc.oneof(validDecision, junkDecision),
        }),
        weight: 2,
      },
    ),
    (model, real, { reference, decision }) => {
      const before = real.state.groups
      const parsedReference = schema.grantRefSchema.safeParse(reference).data
      const parsedDecision =
        schema.entitlementDecisionSchema.safeParse(decision)
      const authorized = parsedDecision.data
      const conditions = {
        'reference parses': parsedReference !== undefined,
        'decision grants': authorized !== undefined,
        'reference is not active':
          parsedReference !== undefined &&
          !model.grants.some((grant) => sameRef(grant.grant, parsedReference)),
        'decision names the reference':
          parsedReference !== undefined &&
          authorized !== undefined &&
          sameRef(authorized.grant, parsedReference),
        'group exists':
          authorized?.kind !== 'group' || groupNames.has(authorized.groupId),
      }
      const result = addEntitlement(
        before,
        reference as GrantRef,
        () => decision as SpaceEntitlement | undefined,
      )
      expectConditions('addEntitlement', result.kind === 'added', conditions)
      if (result.kind === 'added' && authorized) {
        expect(result.intents).toStrictEqual([])
        expect(result.state.groups).toBe(before.groups)
        expect(result.state.memberships).toBe(before.memberships)
        expectSameRows(
          result.state.activeGrants.slice(0, -1),
          before.activeGrants,
          'other grants',
        )
        expect(result.state.activeGrants.at(-1)).toEqual(authorized)
        model.grants.push(authorized)
        real.state = { ...real.state, groups: result.state }
      } else {
        refusal(
          'addEntitlement',
          parsedReference !== undefined && parsedDecision.success,
          result,
          before,
        )
      }
      return `addEntitlement(${JSON.stringify(reference)}, ${String(JSON.stringify(decision))})`
    },
  )

  const withdrawCommand = command(
    fc.record({
      target: fc.oneof(
        { arbitrary: fc.nat().map((index) => ({ index })), weight: 4 },
        {
          arbitrary: fc
            .oneof(validGrantRef, junkGrantRef)
            .map((reference) => ({ reference: reference as unknown })),
          weight: 1,
        },
      ),
      decision: fc.oneof(
        { arbitrary: fc.constant<unknown>(true), weight: 3 },
        { arbitrary: fc.constantFrom<unknown>(false, undefined), weight: 1 },
        { arbitrary: fc.constantFrom<unknown>('yes', null), weight: 1 },
      ),
    }),
    (model, real, { target, decision }) => {
      const before = real.state.groups
      const reference =
        'index' in target
          ? (pick(model.grants, target.index)?.grant ?? {
              grantId: 'none',
              generation: 1,
            })
          : target.reference
      const parsedReference = schema.grantRefSchema.safeParse(reference).data
      const removed =
        parsedReference === undefined
          ? -1
          : model.grants.findIndex((grant) =>
              sameRef(grant.grant, parsedReference),
            )
      const conditions = {
        'reference parses': parsedReference !== undefined,
        'grant is active': removed !== -1,
        'decision is true': decision === true,
      }
      const result = withdrawEntitlement(
        before,
        reference as GrantRef,
        () => decision as boolean,
      )
      expectConditions(
        'withdrawEntitlement',
        result.kind === 'withdrawn',
        conditions,
      )
      if (result.kind === 'withdrawn') {
        const entitlement = model.grants[removed]
        if (
          entitlement.kind === 'group' &&
          rosterOf(model, entitlement.groupId).some((row) =>
            row.roles.some(
              (entry) =>
                entry.spaceUri === entitlement.spaceUri &&
                entitlement.roles.includes(entry.role),
            ),
          )
        )
          model.events.add('withdrawn grant with a member path')
        expect(result.intents).toStrictEqual([])
        expect(result.state.groups).toBe(before.groups)
        expect(result.state.memberships).toBe(before.memberships)
        expectSameRows(
          result.state.activeGrants,
          before.activeGrants.filter((_, index) => index !== removed),
          'other grants',
        )
        model.grants.splice(removed, 1)
        real.state = { ...real.state, groups: result.state }
      } else {
        refusal(
          'withdrawEntitlement',
          parsedReference !== undefined &&
            (typeof decision === 'boolean' || decision === undefined),
          result,
          before,
        )
      }
      return `withdrawEntitlement(${JSON.stringify(reference)}, ${String(decision)})`
    },
  )

  const issueCommand = command(
    fc.record({
      inviterMode: mode(
        ['seat', 5],
        ['new seat', 4],
        ['person', 1],
        ['junk', 1],
      ),
      seat: fc.nat(),
      person: validPerson,
      junkInviter: junkPerson,
      groupMode: mode(['seat', 8], ['any', 1]),
      anyGroup: validGroupId,
      recipientMode: mode(['outsider', 7], ['any', 1]),
      recipientIndex: fc.nat(),
      anyRecipient: validPerson,
      offerMode: mode(['seat', 4], ['any', 1]),
      seatOffer: fc.nat(),
      permissions: offerPermissions,
      idMode: mode(['fresh', 9], ['reuse', 1]),
      reuseIndex: fc.nat(),
      nowMs: fc.constantFrom(baseMs + 1, baseMs + 500, baseMs + 1500),
      lifetime: fc.oneof(
        { arbitrary: fc.constant(5000), weight: 12 },
        { arbitrary: fc.constant(1000), weight: 2 },
        { arbitrary: fc.constantFrom(1, 0, -1), weight: 1 },
      ),
      damage: mode(['none', 10], ['offer', 1], ['nowMs', 1]),
      junkOffer,
      junkNow: junkInstant,
    }),
    (model, real, input) => {
      const before = real.state
      // A new seat is a manager role that a founding member did not start
      // with. It falls back to any seat.
      const seats = managerSeats(model)
      const newSeats = seats.filter(
        (entry) => !isFounding(entry.groupId, entry.person),
      )
      const seat =
        input.inviterMode === 'new seat'
          ? (pick(newSeats, input.seat) ?? pick(seats, input.seat))
          : pick(seats, input.seat)
      let inviter: unknown = input.person
      if (input.inviterMode.endsWith('seat') && seat) inviter = seat.person
      if (input.inviterMode === 'junk') inviter = input.junkInviter
      const groupId =
        input.groupMode === 'seat' && seat ? seat.groupId : input.anyGroup
      const outsiders = people.filter(
        (person) =>
          !rosterOf(model, groupId).some(
            (row) => row.member.did === person.did,
          ),
      )
      const recipient =
        input.recipientMode === 'outsider'
          ? (pick(outsiders, input.recipientIndex) ?? input.anyRecipient)
          : input.anyRecipient
      const reused = pick(model.invitations, input.reuseIndex)
      const invitationId =
        input.idMode === 'reuse' && reused
          ? reused.invitationId
          : `invite-${model.issueCount}`
      model.issueCount += 1
      const offer =
        input.damage === 'offer'
          ? input.junkOffer
          : {
              invitationId,
              recipientDid: recipient.did,
              groupId,
              permissions:
                input.offerMode === 'seat' && seat
                  ? (pick(seatOffers[seat.spaceUri] ?? [], input.seatOffer) ??
                    input.permissions)
                  : input.permissions,
              expiresAtMs: input.nowMs + input.lifetime,
            }
      const nowMs = input.damage === 'nowMs' ? input.junkNow : input.nowMs

      const parsedInviter = schema.humanActorSchema.safeParse(inviter).data
      const parsedOffer = schema.invitationOfferSchema.safeParse(offer).data
      const parsedNow = schema.instantSchema.safeParse(nowMs).data
      const candidate: Invitation | undefined =
        parsedInviter && parsedOffer
          ? { ...parsedOffer, inviter: parsedInviter, status: 'pending' }
          : undefined
      const meaning = candidate && modelMeaning(model, candidate)
      const conditions = {
        'arguments parse': candidate !== undefined && parsedNow !== undefined,
        'inviter manages every offered space':
          candidate !== undefined &&
          candidate.permissions.every(({ spaceUri }) =>
            manages(model, candidate.inviter, candidate.groupId, spaceUri),
          ),
        'a group grant covers each offered role': meaning !== undefined,
        'ID is new':
          candidate !== undefined &&
          !model.invitations.some(
            (entry) => entry.invitationId === candidate.invitationId,
          ),
        'nowMs < expiresAtMs':
          candidate !== undefined &&
          parsedNow !== undefined &&
          parsedNow < candidate.expiresAtMs,
      }
      const result = issueInvitation(
        before,
        inviter as HumanActor,
        offer as InvitationOffer,
        nowMs as number,
      )
      expectConditions('issueInvitation', result.kind === 'issued', conditions)
      if (result.kind === 'issued' && candidate && meaning) {
        expect(result.state.groups).toBe(before.groups)
        expectSameRows(
          result.state.invitations.slice(0, -1),
          before.invitations,
          'other invitations',
        )
        expect(result.state.invitations.at(-1)).toEqual(candidate)
        model.invitations.push(candidate)
        model.issuedMeanings.set(candidate.invitationId, meaning)
        if (isFounding(candidate.groupId, candidate.inviter))
          model.foundingInvitations.add(candidate.invitationId)
        real.state = result.state
      } else {
        refusal(
          'issueInvitation',
          parsedInviter !== undefined &&
            parsedOffer !== undefined &&
            parsedNow !== undefined,
          result,
          before,
        )
      }
      return `issueInvitation(${actorKey(inviter)}, ${JSON.stringify(offer)}, ${String(nowMs)})`
    },
  )

  const revokeCommand = command(
    fc.record({
      idMode: mode(['pending', 5], ['closed', 1], ['unknown', 1], ['junk', 2]),
      index: fc.nat(),
      junkId: junkJson,
      managerMode: mode(
        ['inviter', 3],
        ['seat', 2],
        ['person', 1],
        ['junk', 2],
      ),
      seat: fc.nat(),
      person: validPerson,
      junkManager: junkPerson,
    }),
    (model, real, input) => {
      const before = real.state
      const target = pick(
        model.invitations.filter((invitation) =>
          input.idMode === 'pending'
            ? invitation.status === 'pending'
            : invitation.status !== 'pending',
        ),
        input.index,
      )
      let invitationId: unknown = 'unknown'
      if (input.idMode === 'junk') invitationId = input.junkId
      else if (input.idMode !== 'unknown' && target)
        invitationId = target.invitationId
      let manager: unknown = input.person
      if (input.managerMode === 'inviter' && target) manager = target.inviter
      if (input.managerMode === 'seat')
        manager = pick(managerSeats(model), input.seat)?.person ?? input.person
      if (input.managerMode === 'junk') manager = input.junkManager

      const parsedManager = schema.humanActorSchema.safeParse(manager).data
      const parsedId = schema.identifierSchema.safeParse(invitationId).data
      const index = model.invitations.findIndex(
        (invitation) => invitation.invitationId === parsedId,
      )
      const invitation: Invitation | undefined = model.invitations[index]
      const conditions = {
        'arguments parse':
          parsedManager !== undefined && parsedId !== undefined,
        'invitation is pending': invitation?.status === 'pending',
        'manager manages every offered space':
          parsedManager !== undefined &&
          invitation !== undefined &&
          invitation.permissions.every(({ spaceUri }) =>
            manages(model, parsedManager, invitation.groupId, spaceUri),
          ),
      }
      const result = revokeInvitation(
        before,
        manager as HumanActor,
        invitationId as string,
      )
      expectConditions(
        'revokeInvitation',
        result.kind === 'revoked',
        conditions,
      )
      if (result.kind === 'revoked' && invitation) {
        const closed: Invitation = { ...invitation, status: 'revoked' }
        expect(result.state.groups).toBe(before.groups)
        expect(result.state.invitations[index]).toEqual(closed)
        expectSameRows(
          result.state.invitations.filter((_, row) => row !== index),
          before.invitations.filter((_, row) => row !== index),
          'other invitations',
        )
        model.invitations[index] = closed
        model.events.add('revoked invitation')
        real.state = result.state
      } else {
        refusal(
          'revokeInvitation',
          parsedManager !== undefined && parsedId !== undefined,
          result,
          before,
        )
      }
      return `revokeInvitation(${actorKey(manager)}, ${String(JSON.stringify(invitationId))})`
    },
  )

  const acceptCommand = command(
    fc.record({
      idMode: mode(['pending', 12], ['any', 1], ['unknown', 1], ['junk', 1]),
      index: fc.nat(),
      junkId: junkJson,
      recipientMode: mode(
        ['addressed', 14],
        ['damaged', 2],
        ['other', 1],
        ['junk', 1],
      ),
      damage: fc.nat(),
      other: validPerson,
      junkRecipient: junkPerson,
      reviewMode: mode(
        ['current', 10],
        ['issued', 2],
        ['stale', 2],
        ['damaged', 1],
      ),
      junkReviewed: junkJson,
      clock: mode(['before', 10], ['at', 1], ['after', 1]),
    }),
    (model, real, input) => {
      const before = real.state
      const target = pick(
        input.idMode === 'pending'
          ? model.invitations.filter(
              (invitation) => invitation.status === 'pending',
            )
          : model.invitations,
        input.index,
      )
      let invitationId: unknown = 'unknown'
      if (input.idMode === 'junk') invitationId = input.junkId
      else if (input.idMode !== 'unknown' && target)
        invitationId = target.invitationId
      const addressed =
        people.find((person) => person.did === target?.recipientDid) ??
        input.other
      let recipient: unknown = addressed
      if (input.recipientMode === 'damaged')
        recipient = pick(damagedVariants(addressed), input.damage)
      if (input.recipientMode === 'other') recipient = input.other
      if (input.recipientMode === 'junk') recipient = input.junkRecipient
      const current = target && modelMeaning(model, target)
      let reviewed: unknown = input.junkReviewed
      if (input.reviewMode === 'current' && current) reviewed = current
      if (input.reviewMode === 'issued' && target)
        reviewed =
          model.issuedMeanings.get(target.invitationId) ?? input.junkReviewed
      if (input.reviewMode === 'stale' && current)
        reviewed = { ...current, meaningVersion: current.meaningVersion + 1 }
      let nowMs = baseMs + 1
      if (target && input.clock === 'before') nowMs = target.expiresAtMs - 1
      if (target && input.clock === 'at') nowMs = target.expiresAtMs
      if (target && input.clock === 'after') nowMs = target.expiresAtMs + 1

      const parsedRecipient = schema.humanActorSchema.safeParse(recipient).data
      const parsedId = schema.identifierSchema.safeParse(invitationId).data
      const parsedReviewed = schema.previewSchema.safeParse(reviewed).data
      const wellFormed =
        parsedRecipient !== undefined &&
        parsedId !== undefined &&
        parsedReviewed !== undefined
      const index = model.invitations.findIndex(
        (invitation) => invitation.invitationId === parsedId,
      )
      const invitation: Invitation | undefined = model.invitations[index]
      const meaning = invitation && modelMeaning(model, invitation)
      const conditions = {
        'arguments parse': wellFormed,
        'invitation is pending': invitation?.status === 'pending',
        'recipient DID matches':
          parsedRecipient !== undefined &&
          invitation?.recipientDid === parsedRecipient.did,
        'nowMs < expiresAtMs':
          invitation !== undefined && nowMs < invitation.expiresAtMs,
        'recipient is not on the roster':
          parsedRecipient !== undefined &&
          invitation !== undefined &&
          !rosterOf(model, invitation.groupId).some(
            (row) => row.member.did === parsedRecipient.did,
          ),
        'inviter still meets the issue conditions': meaning !== undefined,
      }
      const reviewMatches =
        meaning !== undefined &&
        parsedReviewed !== undefined &&
        meaningKey(meaning) === meaningKey(parsedReviewed)

      const result = acceptInvitation(
        before,
        recipient as HumanActor,
        invitationId as string,
        reviewed as InvitationPreview,
        nowMs,
      )
      expectConditions(
        'acceptInvitation',
        result.kind !== 'rejected',
        conditions,
      )
      if (result.kind === 'review-required') {
        expect(reviewMatches, 'reviewed meaning differs').toBe(false)
        expect(result.state).toBe(before)
        expect(result.intents).toStrictEqual([])
        expect(result.preview).toEqual(meaning)
        model.events.add('review required')
      } else if (result.kind === 'accepted' && invitation && parsedRecipient) {
        expect(reviewMatches, 'reviewed meaning matches').toBe(true)
        const written: GroupMembership = {
          groupId: invitation.groupId,
          member: parsedRecipient,
          roles: invitation.permissions.map(({ spaceUri, role }) => ({
            spaceUri,
            role,
          })),
          publicOptIn: false,
        }
        const closed: Invitation = { ...invitation, status: 'accepted' }
        expect(result.intents).toEqual(
          [
            ...new Set(
              invitation.permissions.map((permission) => permission.spaceUri),
            ),
          ].map((spaceUri) => ({
            kind: 'membership-accepted',
            groupId: invitation.groupId,
            recipientDid: parsedRecipient.did,
            spaceUri,
          })),
        )
        expect(result.state.groups.groups).toBe(before.groups.groups)
        expect(result.state.groups.activeGrants).toBe(
          before.groups.activeGrants,
        )
        expectSameRows(
          result.state.groups.memberships.slice(0, -1),
          before.groups.memberships,
          'other memberships',
        )
        expect(result.state.groups.memberships.at(-1)).toEqual(written)
        expect(result.state.invitations[index]).toEqual(closed)
        expectSameRows(
          result.state.invitations.filter((_, row) => row !== index),
          before.invitations.filter((_, row) => row !== index),
          'other invitations',
        )
        const key = `${invitation.groupId}|${actorKey(parsedRecipient)}`
        model.events.add('accepted invitation')
        if (model.departures.delete(key))
          model.events.add('re-join after leaving')
        if (!model.foundingInvitations.has(invitation.invitationId))
          model.events.add('non-founding inviter accepted')
        model.memberships.push(written)
        model.invitations[index] = closed
        real.state = result.state
      } else {
        refusal('acceptInvitation', wellFormed, result, before)
      }
      return `acceptInvitation(${actorKey(recipient)}, ${String(JSON.stringify(invitationId))}, ${input.reviewMode}, ${nowMs})`
    },
  )

  const leaveCommand = command(
    fc.record({
      mode: mode(
        ['member', 12],
        ['founding', 1],
        ['outsider', 3],
        ['damaged', 4],
      ),
      index: fc.nat(),
      person: validPerson,
      group: validGroupId,
      junkActor: junkPerson,
      junkGroup: junkJson,
      damageGroup: fc.boolean(),
    }),
    (model, real, input) => {
      const before = real.state.groups
      const founding = input.mode === 'founding'
      const row = pick(
        model.memberships.filter(
          (entry) => isFounding(entry.groupId, entry.member) === founding,
        ),
        input.index,
      )
      let actor: unknown = input.person
      let groupId: unknown = input.group
      if ((input.mode === 'member' || founding) && row) {
        actor = row.member
        groupId = row.groupId
      }
      if (input.mode === 'damaged') {
        if (input.damageGroup) groupId = input.junkGroup
        else actor = input.junkActor
      }

      const parsedActor = schema.humanActorSchema.safeParse(actor).data
      const parsedGroup = schema.groupIdSchema.safeParse(groupId).data
      const index =
        parsedActor === undefined || parsedGroup === undefined
          ? -1
          : rowIndex(model, parsedGroup, parsedActor)
      const conditions = {
        'arguments parse':
          parsedActor !== undefined && parsedGroup !== undefined,
        'actor is on the roster': index !== -1,
      }
      const left = leaveGroup(before, actor as HumanActor, groupId as GroupId)
      expectConditions('leaveGroup', left !== before, conditions)
      if (left !== before && parsedActor && parsedGroup) {
        expect(left.groups).toBe(before.groups)
        expect(left.activeGrants).toBe(before.activeGrants)
        expectSameRows(
          left.memberships,
          before.memberships.filter((_, position) => position !== index),
          'other memberships',
        )
        for (const other of model.memberships)
          if (
            other.groupId !== parsedGroup &&
            actorKey(other.member) === actorKey(parsedActor)
          )
            expect(left.memberships, 'other group kept').toContainEqual(other)
        model.memberships.splice(index, 1)
        model.departures.set(`${parsedGroup}|${actorKey(parsedActor)}`, {
          groupId: parsedGroup,
          person: parsedActor,
        })
        if (!isFounding(parsedGroup, parsedActor))
          model.events.add('non-founding departure')
        real.state = { ...real.state, groups: left }
      } else {
        expect(left).toBe(before)
        tally(
          parsedActor !== undefined && parsedGroup !== undefined
            ? unauthorizedRefusals
            : damagedRefusals,
          'leaveGroup',
        )
      }
      return `leaveGroup(${actorKey(actor)}, ${String(JSON.stringify(groupId))})`
    },
  )

  const changeCommand = command(
    fc.record({
      managerMode: mode(['seat', 7], ['person', 1], ['junk', 1]),
      seat: fc.nat(),
      person: validPerson,
      group: validGroupId,
      space: validSpace,
      junkManager: junkPerson,
      groupMode: mode(['seat', 12], ['junk', 1]),
      junkGroup: junkJson,
      memberMode: mode(
        ['roster', 7],
        ['founding', 1],
        ['person', 1],
        ['damaged', 1],
      ),
      memberIndex: fc.nat(),
      memberPerson: validPerson,
      damage: fc.nat(),
      spaceMode: mode(['seat', 8], ['other', 1], ['junk', 1]),
      junkSpace: junkJson,
      roles: fc.oneof(
        { arbitrary: validRoles as fc.Arbitrary<unknown>, weight: 8 },
        { arbitrary: junkRoles, weight: 1 },
      ),
      notify: notifyDecision,
    }),
    (model, real, input) => {
      const before = real.state.groups
      // Founding members are rarely the target, so their manager roles
      // survive in most runs and invitations can still issue. The manager
      // comes from a seat in the target's group when one exists.
      const memberRow = pick(
        model.memberships.filter(
          (row) =>
            isFounding(row.groupId, row.member) ===
            (input.memberMode === 'founding'),
        ),
        input.memberIndex,
      )
      const seats = managerSeats(model)
      const seat =
        input.managerMode === 'seat'
          ? (pick(
              seats.filter((entry) => entry.groupId === memberRow?.groupId),
              input.seat,
            ) ?? pick(seats, input.seat))
          : undefined
      let manager: unknown = seat?.person ?? input.person
      if (input.managerMode === 'junk') manager = input.junkManager
      const validGroup = seat?.groupId ?? memberRow?.groupId ?? input.group
      const groupId: unknown =
        input.groupMode === 'junk' ? input.junkGroup : validGroup
      const seatSpace = seat?.spaceUri ?? input.space
      let spaceUri: unknown = seatSpace
      if (input.spaceMode === 'other')
        spaceUri = seatSpace === tokyo ? hakone : tokyo
      if (input.spaceMode === 'junk') spaceUri = input.junkSpace
      let member: unknown = input.memberPerson
      if (input.memberMode !== 'person' && memberRow) member = memberRow.member
      if (input.memberMode === 'damaged')
        member = pick(
          damagedVariants(memberRow?.member ?? input.memberPerson),
          input.damage,
        )

      const parsedManager = schema.humanActorSchema.safeParse(manager).data
      const parsedGroup = schema.groupIdSchema.safeParse(groupId).data
      const parsedMember = schema.humanActorSchema.safeParse(member).data
      const parsedSpace = schema.identifierSchema.safeParse(spaceUri).data
      const parsedRoles = schema.rolesSchema.safeParse(input.roles).data
      const index =
        parsedMember === undefined || parsedGroup === undefined
          ? -1
          : rowIndex(model, parsedGroup, parsedMember)
      const row: GroupMembership | undefined = model.memberships[index]
      const previous = (row?.roles ?? [])
        .filter((entry) => entry.spaceUri === parsedSpace)
        .map((entry) => entry.role)
      const next = [...new Set(parsedRoles ?? [])]
      const added = next.filter((role) => !previous.includes(role))
      const conditions = {
        'arguments parse':
          parsedManager !== undefined &&
          parsedGroup !== undefined &&
          parsedMember !== undefined &&
          parsedSpace !== undefined &&
          parsedRoles !== undefined,
        'member is on the roster': row !== undefined,
        'manager manages the group and space':
          parsedManager !== undefined &&
          parsedGroup !== undefined &&
          parsedSpace !== undefined &&
          manages(model, parsedManager, parsedGroup, parsedSpace),
        'a group grant covers each added role':
          parsedManager !== undefined &&
          parsedGroup !== undefined &&
          parsedSpace !== undefined &&
          added.every(
            (role) =>
              grantable(model, parsedManager, parsedGroup, {
                spaceUri: parsedSpace,
                role,
              }).length > 0,
          ),
      }
      const unchanged =
        added.length === 0 && previous.every((role) => next.includes(role))
      const notifyIsBoolean = typeof input.notify === 'boolean'
      const result = changeMembershipRoles(
        before,
        manager as HumanActor,
        groupId as GroupId,
        member as HumanActor,
        spaceUri as string,
        input.roles as Role[],
        () => input.notify as boolean,
      )
      expectConditions(
        'changeMembershipRoles',
        result.kind !== 'rejected',
        conditions,
        !Object.values(conditions).every(Boolean) ||
          (!unchanged && !notifyIsBoolean),
      )
      if (
        result.kind === 'changed' &&
        row &&
        parsedSpace &&
        parsedMember &&
        parsedGroup
      ) {
        expect(
          { 'roles change': !unchanged, 'notice decision': notifyIsBoolean },
          'changeMembershipRoles change conditions',
        ).toEqual({ 'roles change': true, 'notice decision': true })
        const updated: GroupMembership = {
          groupId: row.groupId,
          member: row.member,
          publicOptIn: row.publicOptIn,
          roles: [
            ...row.roles.filter((entry) => entry.spaceUri !== parsedSpace),
            ...next.map((role) => ({ spaceUri: parsedSpace, role })),
          ],
        }
        expect(result.intents).toEqual(
          input.notify === true
            ? [
                {
                  kind: 'roles-changed',
                  groupId: parsedGroup,
                  recipientDid: parsedMember.did,
                  spaceUri: parsedSpace,
                },
              ]
            : [],
        )
        expect(result.state.groups).toBe(before.groups)
        expect(result.state.activeGrants).toBe(before.activeGrants)
        expect(result.state.memberships[index]).toEqual(updated)
        expect(
          result.state.memberships[index].roles.filter(
            (entry) => entry.spaceUri !== parsedSpace,
          ),
          'roles in other spaces',
        ).toEqual(row.roles.filter((entry) => entry.spaceUri !== parsedSpace))
        expectSameRows(
          result.state.memberships.filter((_, other) => other !== index),
          before.memberships.filter((_, other) => other !== index),
          'other memberships',
        )
        model.memberships[index] = updated
        model.events.add('changed roles')
        real.state = { ...real.state, groups: result.state }
      } else if (result.kind === 'unchanged') {
        expect(unchanged, 'roles stay').toBe(true)
        expect(result.state).toBe(before)
        expect(result.intents).toStrictEqual([])
      } else {
        refusal(
          'changeMembershipRoles',
          conditions['arguments parse'] && notifyIsBoolean,
          result,
          before,
        )
      }
      return `changeMembershipRoles(${actorKey(manager)}, ${String(JSON.stringify(groupId))}, ${actorKey(member)}, ${String(JSON.stringify(spaceUri))}, ${String(JSON.stringify(input.roles))}, ${String(input.notify)})`
    },
  )

  const weightedCommandMix = fc.oneof(
    { arbitrary: addCommand, weight: 2 },
    { arbitrary: withdrawCommand, weight: 1 },
    { arbitrary: issueCommand, weight: 5 },
    { arbitrary: revokeCommand, weight: 1 },
    { arbitrary: acceptCommand, weight: 6 },
    { arbitrary: leaveCommand, weight: 2 },
    { arbitrary: changeCommand, weight: 3 },
  )

  it('admits a seed with no repeated identity', () => {
    const seed = seedState()
    const unique = (keys: string[], label: string) =>
      expect(new Set(keys).size, label).toBe(keys.length)
    unique(
      seed.groups.groups.map((profile) => profile.groupId),
      'group IDs',
    )
    unique(
      seed.groups.memberships.map(
        (row) => `${row.groupId}|${actorKey(row.member)}`,
      ),
      'group and member',
    )
    unique(
      seed.groups.activeGrants.map((grant) => refKey(grant.grant)),
      'grant references',
    )
    unique(
      seed.invitations.map((invitation) => invitation.invitationId),
      'invitation IDs',
    )
    expect(seed.groups.activeGrants).toEqual(seedGrants)
    expect(seed.groups.memberships).toEqual(foundingMembers)
  })

  it(`runs every operation against the model (seed ${SEED}, ${RUNS} runs)`, () => {
    runCounts.clear()
    damagedRefusals.clear()
    unauthorizedRefusals.clear()
    const seed = seedState()
    // Short runs reach few states, so every run has at least 25 commands.
    const commands = fc
      .commands([weightedCommandMix], { maxCommands: 60, size: 'max' })
      .filter((cmds) => [...cmds].length >= 25)
    const property = fc.property(commands, junkPerson, (cmds, junk) => {
      const model = seedModel()
      fc.modelRun(() => ({ model, real: { state: seed, junk } }), [...cmds])
      for (const event of model.events) tally(runCounts, event)
    })
    fc.assert(property, { seed: SEED, numRuns: RUNS, verbose: true })

    for (const [event, floor] of RUN_FLOORS)
      expect(
        runCounts.get(event) ?? 0,
        `runs with ${event}`,
      ).toBeGreaterThanOrEqual(floor)
    for (const operation of operationNames) {
      expect(
        damagedRefusals.get(operation) ?? 0,
        `${operation} refused with damaged arguments`,
      ).toBeGreaterThanOrEqual(DAMAGED_FLOOR)
      expect(
        unauthorizedRefusals.get(operation) ?? 0,
        `${operation} refused with well-formed arguments`,
      ).toBeGreaterThanOrEqual(UNAUTHORIZED_FLOOR)
    }
  }, 120_000)
})
