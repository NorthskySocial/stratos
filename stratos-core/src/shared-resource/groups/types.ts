import { z } from 'zod'

export const identifierSchema = z.string().min(1)
export const groupIdSchema = identifierSchema.brand<'GroupId'>()
export const versionSchema = z.int().positive().max(Number.MAX_SAFE_INTEGER)
export const instantSchema = z.int()
const humanActorObject = z.object({
  kind: z.literal('human'),
  did: identifierSchema,
  subjectId: identifierSchema,
})
export const humanActorSchema = humanActorObject.readonly()
const applicationActorObject = z.object({
  kind: z.literal('application'),
  appId: identifierSchema,
})
export const applicationActorSchema = applicationActorObject.readonly()
const serviceActorObject = z.object({
  kind: z.literal('service'),
  did: identifierSchema,
})
export const serviceActorSchema = serviceActorObject.readonly()
export const actorSchema = z
  .discriminatedUnion('kind', [
    humanActorSchema,
    applicationActorSchema,
    serviceActorSchema,
  ])
  .readonly()
const grantRefObject = z.object({
  grantId: identifierSchema,
  generation: versionSchema,
})
export const grantRefSchema = grantRefObject.readonly()
export const roleSchema = z.enum([
  'reader',
  'contributor',
  'publisher',
  'manager',
])
export const accessActionSchema = z.enum([
  'read',
  'contribute',
  'publish',
  'expand-audience',
])
export const actionSchema = accessActionSchema.or(
  z.literal('manage-membership'),
)
const scopedRoleObject = z.object({
  spaceUri: identifierSchema,
  role: roleSchema,
})
export const scopedRoleSchema = scopedRoleObject.readonly()

// The parser reads array indexes. An inherited index cannot supply an authority fact.
export function listSchema<T extends z.ZodType>(
  element: T,
): z.ZodType<readonly z.output<T>[]> {
  return z.preprocess((value): unknown => {
    if (!Array.isArray(value)) return value
    for (let i = 0; i < value.length; i++)
      if (!Object.hasOwn(value, i)) return undefined
    return value
  }, z.array(element).readonly())
}

export const rolesSchema = listSchema(roleSchema)
const scope = {
  grant: grantRefSchema,
  spaceUri: identifierSchema,
  roles: rolesSchema,
}
const directGrantObject = z.object({
  ...scope,
  kind: z.literal('direct'),
  grantee: humanActorSchema,
})
export const directGrantSchema = directGrantObject.readonly()
const groupGrantObject = z.object({
  ...scope,
  kind: z.literal('group'),
  groupId: groupIdSchema,
})
export const groupGrantSchema = groupGrantObject.readonly()
export const entitlementSchema = z
  .discriminatedUnion('kind', [directGrantSchema, groupGrantSchema])
  .readonly()
const membershipObject = z.object({
  groupId: groupIdSchema,
  member: humanActorSchema,
  roles: listSchema(scopedRoleSchema),
  publicOptIn: z.boolean(),
})
export const membershipSchema = membershipObject.readonly()
const profileObject = z.object({
  groupId: groupIdSchema,
  name: z.string(),
  listed: z.boolean(),
  membershipVisibility: z.enum(['private', 'public']),
  meaningVersion: versionSchema,
})
export const profileSchema = profileObject.readonly()
const groupStateObject = z.object({
  groups: listSchema(profileSchema),
  memberships: listSchema(membershipSchema),
  activeGrants: listSchema(entitlementSchema),
})
export const groupStateSchema = groupStateObject.readonly()
const invitationOfferObject = z.object({
  invitationId: identifierSchema,
  recipientDid: identifierSchema,
  groupId: groupIdSchema,
  permissions: listSchema(scopedRoleSchema),
  expiresAtMs: instantSchema,
})
export const invitationOfferSchema = invitationOfferObject.readonly()
const invitationObject = invitationOfferObject.extend({
  inviter: humanActorSchema,
  status: z.enum(['pending', 'revoked', 'accepted']),
})
export const invitationSchema = invitationObject.readonly()
const invitationStateObject = z.object({
  groups: groupStateSchema,
  invitations: listSchema(invitationSchema),
})
export const invitationStateSchema = invitationStateObject.readonly()
const reviewedPermissionObject = scopedRoleObject.extend({
  grants: listSchema(grantRefSchema),
})
export const reviewedPermissionSchema = reviewedPermissionObject.readonly()
const previewObject = z.object({
  invitationId: identifierSchema,
  inviterDid: identifierSchema,
  recipientDid: identifierSchema,
  groupId: groupIdSchema,
  groupName: z.string(),
  meaningVersion: versionSchema,
  expiresAtMs: instantSchema,
  permissions: listSchema(reviewedPermissionSchema),
})
export const previewSchema = previewObject.readonly()
export const entitlementDecisionSchema = entitlementSchema.optional()
export const withdrawalDecisionSchema = z.boolean().optional()
export const notificationDecisionSchema = z.boolean()
const membershipNoticeObject = z.object({
  groupId: groupIdSchema,
  recipientDid: identifierSchema,
  spaceUri: identifierSchema,
  kind: z.enum(['roles-changed', 'membership-accepted']),
})
export const membershipNoticeSchema = membershipNoticeObject.readonly()
export const accessPathSchema = z
  .discriminatedUnion('kind', [
    directGrantObject.pick({ kind: true, grant: true }).readonly(),
    groupGrantObject
      .pick({ kind: true, grant: true, groupId: true })
      .readonly(),
  ])
  .readonly()

export type GroupId = z.infer<typeof groupIdSchema>
export type HumanActor = z.infer<typeof humanActorSchema>
export type Actor = z.infer<typeof actorSchema>
export type GrantRef = z.infer<typeof grantRefSchema>
export type Role = z.infer<typeof roleSchema>
export type Action = z.infer<typeof actionSchema>
export type ScopedRole = z.infer<typeof scopedRoleSchema>
export type GroupProfile = z.infer<typeof profileSchema>
export type GroupMembership = z.infer<typeof membershipSchema>
export type DirectGrant = z.infer<typeof directGrantSchema>
export type GroupGrant = z.infer<typeof groupGrantSchema>
export type SpaceEntitlement = z.infer<typeof entitlementSchema>
export type GroupState = z.infer<typeof groupStateSchema>
export type InvitationOffer = z.infer<typeof invitationOfferSchema>
export type Invitation = z.infer<typeof invitationSchema>
export type InvitationState = z.infer<typeof invitationStateSchema>
export type ReviewedPermission = z.infer<typeof reviewedPermissionSchema>
export type InvitationPreview = z.infer<typeof previewSchema>
export type AccessPath = z.infer<typeof accessPathSchema>
export type MembershipNotice = z.infer<typeof membershipNoticeSchema>

export const membershipIdentitySchema = membershipObject
  .pick({
    groupId: true,
    member: true,
  })
  .readonly()
export const entitlementIdentitySchema = directGrantObject
  .pick({ grant: true })
  .readonly()
export const invitationIdentitySchema = invitationObject
  .pick({
    invitationId: true,
  })
  .readonly()
export const profileIdentitySchema = profileObject
  .pick({ groupId: true })
  .readonly()

const groupViewObject = z.object({
  profile: profileObject.pick({ groupId: true, name: true }).readonly(),
  memberDids: listSchema(identifierSchema),
})
export const groupViewSchema = groupViewObject.readonly()
const roleChangeObject = z.object({
  groupId: groupIdSchema,
  member: humanActorSchema,
  spaceUri: identifierSchema,
  previous: rolesSchema,
  next: rolesSchema,
})
export const roleChangeSchema = roleChangeObject.readonly()
const emptyIntents = z.tuple([]).readonly()
const entitlementChangeObject = z.object({
  kind: z.enum(['added', 'withdrawn', 'rejected']),
  state: groupStateSchema,
  intents: emptyIntents,
})
export const entitlementChangeSchema = entitlementChangeObject.readonly()
const roleChangeStoppedObject = z.object({
  kind: z.enum(['rejected', 'unchanged']),
  state: groupStateSchema,
  intents: emptyIntents,
})
const roleChangeAcceptedObject = z.object({
  kind: z.literal('changed'),
  state: groupStateSchema,
  intents: listSchema(membershipNoticeSchema),
})
export const roleChangeResultSchema = z
  .discriminatedUnion('kind', [
    roleChangeStoppedObject.readonly(),
    roleChangeAcceptedObject.readonly(),
  ])
  .readonly()
const invitationChangeObject = z.object({
  kind: z.enum(['issued', 'revoked', 'rejected']),
  state: invitationStateSchema,
})
export const invitationChangeSchema = invitationChangeObject.readonly()
const acceptanceStoppedObject = z.object({
  kind: z.literal('rejected'),
  state: invitationStateSchema,
  intents: emptyIntents,
})
const acceptanceReviewObject = z.object({
  kind: z.literal('review-required'),
  state: invitationStateSchema,
  intents: emptyIntents,
  preview: previewSchema,
})
const acceptanceAcceptedObject = z.object({
  kind: z.literal('accepted'),
  state: invitationStateSchema,
  intents: listSchema(membershipNoticeSchema),
})
export const acceptanceSchema = z
  .discriminatedUnion('kind', [
    acceptanceStoppedObject.readonly(),
    acceptanceReviewObject.readonly(),
    acceptanceAcceptedObject.readonly(),
  ])
  .readonly()
export type GroupView = z.infer<typeof groupViewSchema>
export type RoleChange = z.infer<typeof roleChangeSchema>
export type EntitlementChange = z.infer<typeof entitlementChangeSchema>
export type RoleChangeResult = z.infer<typeof roleChangeResultSchema>
export type InvitationChange = z.infer<typeof invitationChangeSchema>
export type Acceptance = z.infer<typeof acceptanceSchema>
