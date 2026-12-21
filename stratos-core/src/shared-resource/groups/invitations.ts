export type { Acceptance } from './types.js'
import type { Acceptance, InvitationChange } from './types.js'
import {
  canManageMembership,
  presentRows,
  indexedRows,
  findGroup,
  grantablePaths,
  resolveFact,
  sameGrant,
  sameHuman,
  sameOrderedValues,
  sameScopedRole,
} from './grants.js'
import type { GroupState, HumanActor, MembershipNotice } from './types.js'

export type {
  InvitationOffer,
  Invitation,
  InvitationPreview,
  InvitationState,
} from './types.js'
import type {
  InvitationOffer,
  Invitation,
  InvitationPreview,
  InvitationState,
  ReviewedPermission,
} from './types.js'
import { z } from 'zod'
import {
  invitationOfferSchema,
  previewSchema,
  humanActorSchema,
  identifierSchema,
  instantSchema,
  invitationIdentitySchema,
  invitationSchema,
  membershipIdentitySchema,
} from './types.js'

function isUnexpired(expiresAtMs: number, nowMs: number): boolean {
  return nowMs < expiresAtMs
}

function currentMeaning(
  groups: GroupState,
  invitation: Invitation,
): InvitationPreview | undefined {
  const group = findGroup(groups, invitation.groupId)
  if (!group || invitation.permissions.length === 0) return undefined

  const permissions: ReviewedPermission[] = []
  for (const permission of invitation.permissions) {
    const grants = grantablePaths(
      groups,
      invitation.inviter,
      group.groupId,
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
    groupId: group.groupId,
    groupName: group.name,
    meaningVersion: group.meaningVersion,
    expiresAtMs: invitation.expiresAtMs,
    permissions,
  }
}

const issueInvitationInput = z.object({
  inviter: humanActorSchema,
  offer: invitationOfferSchema,
  nowMs: instantSchema,
})

export function issueInvitation(
  state: InvitationState,
  inputInviter: HumanActor,
  inputOffer: InvitationOffer,
  inputNowMs: number,
): InvitationChange {
  const input = issueInvitationInput.safeParse({
    inviter: inputInviter,
    offer: inputOffer,
    nowMs: inputNowMs,
  })
  if (!input.success) return { kind: 'rejected', state }
  const { inviter, offer, nowMs } = input.data

  const invitation: Invitation = { ...offer, inviter, status: 'pending' }
  if (
    !isUnexpired(invitation.expiresAtMs, nowMs) ||
    presentRows(state.invitations).some(
      (entry) =>
        invitationIdentitySchema.safeParse(entry).data?.invitationId ===
        offer.invitationId,
    ) ||
    !currentMeaning(state.groups, invitation)
  )
    return { kind: 'rejected', state }

  return {
    kind: 'issued',
    state: {
      ...state,
      invitations: [...indexedRows(state.invitations), invitation],
    },
  }
}

function findInvitation(
  state: InvitationState,
  invitationId: string,
): Invitation | undefined {
  return resolveFact(
    state.invitations,
    (entry) =>
      invitationIdentitySchema.safeParse(entry).data?.invitationId ===
      invitationId,
    (left, right) =>
      left.groupId === right.groupId &&
      left.recipientDid === right.recipientDid &&
      sameHuman(left.inviter, right.inviter) &&
      left.expiresAtMs === right.expiresAtMs &&
      left.status === right.status &&
      sameOrderedValues(left.permissions, right.permissions, sameScopedRole),
    invitationSchema,
  )
}

function closeInvitation(
  state: InvitationState,
  invitation: Invitation,
  status: 'accepted' | 'revoked',
): readonly Invitation[] {
  const rows = indexedRows(state.invitations)
  const firstMatch = rows.findIndex(
    (entry) =>
      invitationIdentitySchema.safeParse(entry).data?.invitationId ===
      invitation.invitationId,
  )
  return rows.flatMap((entry, index) => {
    if (index === firstMatch) return [{ ...invitation, status }]
    return invitationIdentitySchema.safeParse(entry).data?.invitationId ===
      invitation.invitationId
      ? []
      : [entry]
  })
}

const revokeInvitationInput = z.object({
  manager: humanActorSchema,
  invitationId: identifierSchema,
})

export function revokeInvitation(
  state: InvitationState,
  inputManager: HumanActor,
  inputInvitationId: string,
): InvitationChange {
  const input = revokeInvitationInput.safeParse({
    manager: inputManager,
    invitationId: inputInvitationId,
  })
  if (!input.success) return { kind: 'rejected', state }
  const { manager, invitationId } = input.data

  const invitation = findInvitation(state, invitationId)
  if (
    invitation?.status !== 'pending' ||
    !invitation.permissions.every(({ spaceUri }) =>
      canManageMembership(state.groups, manager, invitation.groupId, spaceUri),
    )
  ) {
    return { kind: 'rejected', state }
  }
  return {
    kind: 'revoked',
    state: {
      ...state,
      invitations: closeInvitation(state, invitation, 'revoked'),
    },
  }
}

function pendingForRecipient(
  state: InvitationState,
  recipient: HumanActor,
  invitationId: string,
  nowMs: number,
): Invitation | undefined {
  const invitation = findInvitation(state, invitationId)
  if (
    invitation?.status === 'pending' &&
    invitation.recipientDid === recipient.did &&
    isUnexpired(invitation.expiresAtMs, nowMs)
  )
    return invitation
  return undefined
}

const previewInvitationInput = z.object({
  recipient: humanActorSchema,
  invitationId: identifierSchema,
  nowMs: instantSchema,
})

export function previewInvitation(
  state: InvitationState,
  inputRecipient: HumanActor,
  inputInvitationId: string,
  inputNowMs: number,
): InvitationPreview | undefined {
  const input = previewInvitationInput.safeParse({
    recipient: inputRecipient,
    invitationId: inputInvitationId,
    nowMs: inputNowMs,
  })
  if (!input.success) return undefined
  const { recipient, invitationId, nowMs } = input.data

  const invitation = pendingForRecipient(state, recipient, invitationId, nowMs)
  return invitation && currentMeaning(state.groups, invitation)
}

function sameMultiset<T>(
  current: readonly T[],
  reviewed: readonly T[],
  matches: (current: T, reviewed: T) => boolean,
): boolean {
  if (current.length !== reviewed.length) return false

  const remaining = [...reviewed]
  return current.every((value) => {
    const index = remaining.findIndex((candidate) => matches(value, candidate))
    if (index === -1) return false
    remaining.splice(index, 1)
    return true
  })
}

function sameMeaning(
  current: InvitationPreview,
  reviewed: InvitationPreview,
): boolean {
  return (
    current.invitationId === reviewed.invitationId &&
    current.inviterDid === reviewed.inviterDid &&
    current.recipientDid === reviewed.recipientDid &&
    current.groupId === reviewed.groupId &&
    current.groupName === reviewed.groupName &&
    current.meaningVersion === reviewed.meaningVersion &&
    current.expiresAtMs === reviewed.expiresAtMs &&
    sameMultiset(
      current.permissions,
      reviewed.permissions,
      (permission, entry) =>
        sameScopedRole(permission, entry) &&
        sameMultiset(permission.grants, entry.grants, sameGrant),
    )
  )
}

const acceptInvitationInput = z.object({
  recipient: humanActorSchema,
  invitationId: identifierSchema,
  reviewed: previewSchema,
  nowMs: instantSchema,
})

export function acceptInvitation(
  state: InvitationState,
  inputRecipient: HumanActor,
  inputInvitationId: string,
  inputReviewed: InvitationPreview,
  inputNowMs: number,
): Acceptance {
  const input = acceptInvitationInput.safeParse({
    recipient: inputRecipient,
    invitationId: inputInvitationId,
    reviewed: inputReviewed,
    nowMs: inputNowMs,
  })
  if (!input.success) return { kind: 'rejected', state, intents: [] }
  const { recipient, invitationId, reviewed, nowMs } = input.data

  const invitation = pendingForRecipient(state, recipient, invitationId, nowMs)
  if (
    !invitation ||
    presentRows(state.groups.memberships).some((row) => {
      const membership = membershipIdentitySchema.safeParse(row).data
      return (
        membership?.groupId === invitation.groupId &&
        membership.member.did === recipient.did
      )
    })
  )
    return { kind: 'rejected', state, intents: [] }

  const current = currentMeaning(state.groups, invitation)
  if (!current) return { kind: 'rejected', state, intents: [] }
  if (!sameMeaning(current, reviewed)) {
    return { kind: 'review-required', state, intents: [], preview: current }
  }

  const intents: MembershipNotice[] = [
    ...new Set(invitation.permissions.map((permission) => permission.spaceUri)),
  ].map((spaceUri) => ({
    kind: 'membership-accepted',
    groupId: invitation.groupId,
    recipientDid: recipient.did,
    spaceUri,
  }))
  return {
    kind: 'accepted',
    intents,
    state: {
      groups: {
        ...state.groups,
        memberships: [
          ...indexedRows(state.groups.memberships),
          {
            groupId: invitation.groupId,
            member: recipient,
            roles: invitation.permissions.map(({ spaceUri, role }) => ({
              spaceUri,
              role,
            })),
            publicOptIn: false,
          },
        ],
      },
      invitations: closeInvitation(state, invitation, 'accepted'),
    },
  }
}
