/**
 * Seam schemas for the offline shared-resource workflow.
 *
 * Every value that crosses into a lane is parsed here first. The field table is
 * in `docs/design/shared-resources-adr-001.md`. The type checks at the end of
 * this file fail the build when a lane type and its schema drift apart.
 */
import { z } from 'zod'
import { formatSpaceUri, parseRecordUri } from '../spaces/domain.js'
import {
  type ApplicationActor,
  sameGrant as sameDelegationGrant,
} from './applications/types.js'
import { sameHuman } from './groups/grants.js'
import {
  accessActionSchema,
  actorSchema,
  applicationActorSchema,
  entitlementDecisionSchema,
  grantRefSchema,
  groupIdSchema,
  humanActorSchema,
  identifierSchema,
  instantSchema,
  invitationOfferSchema,
  invitationStateSchema,
  listSchema,
  membershipSchema,
  notificationDecisionSchema,
  previewSchema,
  profileSchema,
  rolesSchema,
  scopedRoleSchema,
  serviceActorSchema,
  versionSchema,
  withdrawalDecisionSchema,
} from './groups/types.js'
import { sameRepository } from './keepers/types.js'
import {
  samePlacement,
  sameResource,
  sameRevision,
} from './publication/delivery.js'

import type {
  allowsDelegatedAction,
  DelegatedAction,
  DelegationGrant,
  IntegrationAuthority,
  ReadCurrentAuthority,
} from './applications/authority.js'
import type {
  AuditFact,
  AuditInput,
  AuditReadScope,
  createAuditFact,
  viewAudit,
} from './applications/audit.js'
import type {
  addEntitlement,
  canManageMembership,
  changeMembershipRoles,
  currentAccessPaths,
  findGroup,
  findMembership,
  grantablePaths,
  leaveGroup,
  viewGroup,
  withdrawEntitlement,
} from './groups/grants.js'
import type {
  acceptInvitation,
  issueInvitation,
  previewInvitation,
  revokeInvitation,
} from './groups/invitations.js'
import type {
  buildPublicationView,
  readAttachment,
  readExactRevision,
  readLatestRevision,
  readLinkedRevision,
  readPreview,
  resolveConfirmedPublications,
} from './identity/resolution.js'
import type * as identity from './identity/types.js'
import type {
  acceptAppointment,
  approve,
  cancel,
  execute,
  propose,
} from './keepers/proposals.js'
import type {
  KeeperRestoration,
  RecoveryRequest,
  restoreKeeper,
  VerifiedRecoveryEvidence,
} from './keepers/recovery.js'
import type * as keepers from './keepers/types.js'
import type {
  checkDelivery,
  recordDelivery,
  viewPlacementStatus,
} from './publication/delivery.js'
import type {
  saveEdit,
  sharePlacement,
  startPublication,
  unsharePlacement,
} from './publication/edits.js'
import type * as publication from './publication/types.js'
import type {
  assessSuccession,
  changeRepositoryHost,
  FencedHostHandover,
  ForkDestination,
  forkResource,
  ForkSource,
  RepositoryHead,
  ResourcePin,
  SuccessionEvidence,
} from './lifecycle/portability.js'
import type {
  archiveResource,
  canAllocateResource,
  consumeAccessChange,
  deleteRepository,
  deleteResource,
  discloseRetention,
  lifecyclePolicy,
  recordCleanup,
  requestPersonalPrivacy,
  RetentionDisclosure,
  restoreArchive,
  restoreCapturedResource,
} from './lifecycle/transitions.js'
import type * as lifecycle from './lifecycle/types.js'

export {
  actorSchema,
  entitlementDecisionSchema,
  humanActorSchema,
  instantSchema,
  notificationDecisionSchema,
  serviceActorSchema,
  withdrawalDecisionSchema,
}

const textSchema = z.string()

export const resourceKeySchema = z.object({
  sharedDid: identifierSchema,
  resourceId: identifierSchema,
})
export const revisionSchema = z.object({
  token: identifierSchema,
  ordinal: versionSchema,
})
export const placementSchema = z
  .object({ spaceUri: identifierSchema, placementUri: identifierSchema })
  .refine(({ spaceUri, placementUri }) => {
    const record = parseRecordUri(placementUri)
    if (!record.ok) return false
    const space = formatSpaceUri(record.value)
    return space.ok && space.value === spaceUri
  }, 'spaceUri must be the space of placementUri')
export const grantSchema = grantRefSchema
export const confirmedPublicationSchema = z.object({
  resource: resourceKeySchema,
  revision: revisionSchema,
  placement: placementSchema,
  grant: grantSchema,
})
export const audienceVersionSchema = versionSchema

const delegatedAttributionSchema = z.object({
  representedDid: identifierSchema,
  actor: applicationActorSchema,
  issuerDid: identifierSchema,
})
const directAttributionSchema = z.object({
  representedDid: identifierSchema,
  actor: z.discriminatedUnion('kind', [humanActorSchema, serviceActorSchema]),
  // An issuer on a direct action is refused, not dropped.
  issuerDid: z.undefined().optional(),
})
export const attributionSchema = z.union([
  delegatedAttributionSchema,
  directAttributionSchema,
])

// The audit lane throws when the represented DID is not the resource's DID.
function representsResource(
  representedDid: string,
  resource: { sharedDid: string } | undefined,
): boolean {
  return !resource || resource.sharedDid === representedDid
}
const REPRESENTED_DID_RULE = 'representedDid must be the resource sharedDid'

export const lifecycleSchema = z.object({
  serving: z.enum(['eligible', 'withheld']),
  editing: z.enum(['open', 'frozen']),
  publication: z.enum(['open', 'frozen']),
})

export const revisionReferenceSchema = z.object({
  resource: resourceKeySchema,
  revision: revisionSchema,
})
export const audienceGrantSchema = z.object({
  placement: placementSchema,
  grant: grantSchema,
})

export const attachmentSchema = z.object({
  reference: identifierSchema,
  content: textSchema,
  preview: textSchema.optional(),
})
export const contentCandidateSchema = confirmedPublicationSchema.extend({
  body: textSchema,
  attachments: listSchema(attachmentSchema),
})
export const publicationFactsSchema = z.object({
  accepted: listSchema(revisionReferenceSchema),
  confirmed: listSchema(confirmedPublicationSchema),
})
export const lifecyclePortResultSchema = lifecycleSchema.optional()
export const currentGrantsPortResultSchema = listSchema(audienceGrantSchema)
export const candidatesPortResultSchema = listSchema(contentCandidateSchema)

export const buildPublicationViewArgs = z.object({
  facts: publicationFactsSchema,
})
export const resolveConfirmedPublicationsArgs = z.object({
  resource: resourceKeySchema,
  facts: publicationFactsSchema,
})
export const readExactRevisionArgs = z.object({
  readerDid: identifierSchema,
  reference: revisionReferenceSchema,
})
export const readLatestRevisionArgs = z.object({
  readerDid: identifierSchema,
  resource: resourceKeySchema,
})
export const readAttachmentArgs = readExactRevisionArgs.extend({
  attachmentReference: identifierSchema,
})
export const readPreviewArgs = readAttachmentArgs
export const readLinkedRevisionArgs = z.object({
  readerDid: identifierSchema,
  target: revisionReferenceSchema,
})

// Value schemas come from the lane.

export const addEntitlementArgs = z.object({ reference: grantSchema })
export const withdrawEntitlementArgs = addEntitlementArgs
export const findMembershipArgs = z.object({
  groupId: groupIdSchema,
  actor: humanActorSchema,
})
export const findGroupArgs = z.object({ groupId: groupIdSchema })
export const currentAccessPathsArgs = z.object({
  actor: actorSchema,
  spaceUri: identifierSchema,
  action: accessActionSchema,
})
export const canManageMembershipArgs = z.object({
  actor: humanActorSchema,
  groupId: groupIdSchema,
  spaceUri: identifierSchema,
})
export const grantablePathsArgs = z.object({
  actor: humanActorSchema,
  groupId: groupIdSchema,
  permission: scopedRoleSchema,
})
export const leaveGroupArgs = findMembershipArgs
export const changeMembershipRolesArgs = z.object({
  manager: humanActorSchema,
  groupId: groupIdSchema,
  member: humanActorSchema,
  spaceUri: identifierSchema,
  roles: rolesSchema,
})
export const viewGroupArgs = z.object({
  viewer: actorSchema,
  groupId: groupIdSchema,
})
export const issueInvitationArgs = z.object({
  inviter: humanActorSchema,
  offer: invitationOfferSchema,
  nowMs: instantSchema,
})
export const revokeInvitationArgs = z.object({
  manager: humanActorSchema,
  invitationId: identifierSchema,
})
export const previewInvitationArgs = z.object({
  recipient: humanActorSchema,
  invitationId: identifierSchema,
  nowMs: instantSchema,
})
export const acceptInvitationArgs = previewInvitationArgs.extend({
  reviewed: previewSchema,
})

export const repositoryScopeSchema = z.object({
  sharedDid: identifierSchema,
  repositoryDid: identifierSchema,
})
export const criticalActionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.enum(['appoint-keeper', 'remove-keeper', 'transfer-stewardship']),
    targetDid: identifierSchema,
  }),
  z.object({ kind: z.literal('delete-repository') }),
])
export const proposalIntentSchema = z.object({
  proposalId: identifierSchema,
  repository: repositoryScopeSchema,
  governanceVersion: versionSchema,
  action: criticalActionSchema,
})
export const keeperProposalSchema = z.object({
  intent: proposalIntentSchema,
  expiresAtMs: instantSchema,
  proposer: humanActorSchema,
  approver: humanActorSchema.optional(),
  acceptance: humanActorSchema.optional(),
  status: z.enum(['pending', 'cancelled', 'executed']),
})
export const recoveryMandateSchema = z.object({
  mandateId: identifierSchema,
  keeper: humanActorSchema,
  operatorAssistance: z.enum(['enabled', 'disabled']),
})
export const keeperGovernanceSchema = z.object({
  repository: repositoryScopeSchema,
  governanceVersion: versionSchema,
  phase: z.enum(['initial-bootstrap', 'ordinary']),
  maxProposalLifetimeMs: versionSchema,
  directKeepers: listSchema(humanActorSchema),
  proposals: listSchema(keeperProposalSchema),
  recoveryMandates: listSchema(recoveryMandateSchema),
})
const recoveryReasonSchema = z.enum(['access-lost', 'identity-compromised'])
const recoveryMethodSchema = z.enum(['designated', 'operator-assisted'])
export const recoveryRequestSchema = z.object({
  operationId: identifierSchema,
  repository: repositoryScopeSchema,
  targetDid: identifierSchema,
  reason: recoveryReasonSchema.optional(),
})
export const recoveryEvidenceSchema = z.object({
  kind: recoveryMethodSchema,
  mandateId: identifierSchema,
  repository: repositoryScopeSchema,
  governanceVersion: versionSchema,
  targetDid: identifierSchema,
  presenter: humanActorSchema,
})
export const governanceEventSchema = z.object({
  kind: z.enum([
    'governance-proposed',
    'governance-approved',
    'appointment-accepted',
    'governance-cancelled',
  ]),
  intent: proposalIntentSchema,
})
export const governanceDecisionSchema = z.object({
  kind: z.literal('governance-executed'),
  intent: proposalIntentSchema,
})
export const keeperRestorationSchema = z.object({
  audit: z.object({
    kind: z.literal('keeper-restored'),
    operationId: identifierSchema,
    repository: repositoryScopeSchema,
    method: recoveryMethodSchema,
    reason: recoveryReasonSchema,
  }),
  notification: z.object({
    kind: z.literal('keeper-restored'),
    operationId: identifierSchema,
    repository: repositoryScopeSchema,
    recipientDid: identifierSchema,
  }),
})

export const proposeArgs = z.object({
  intent: proposalIntentSchema,
  actor: actorSchema,
  nowMs: instantSchema,
  expiresAtMs: instantSchema,
})
export const approveArgs = proposeArgs.omit({ expiresAtMs: true })
export const acceptAppointmentArgs = approveArgs
export const cancelArgs = approveArgs
export const executeArgs = proposeArgs.pick({ intent: true, nowMs: true })
export const restoreKeeperArgs = z.object({
  request: recoveryRequestSchema,
  actor: actorSchema,
  evidence: recoveryEvidenceSchema.optional(),
})

export const boundLifecycleSchema = lifecycleSchema.extend({
  resource: resourceKeySchema,
})
const editorShape = z.object({
  resource: resourceKeySchema,
  attribution: attributionSchema,
})
// Lane 004 does not compare the represented DID with the resource.
export const editAuthoritySchema = editorShape.refine(
  ({ resource, attribution }) =>
    representsResource(attribution.representedDid, resource),
  REPRESENTED_DID_RULE,
)
export const audienceReviewSchema = editorShape.extend({
  audienceVersion: audienceVersionSchema,
  reviewed: listSchema(audienceGrantSchema),
})
export const editDecisionsSchema = z.object({
  authority: editAuthoritySchema.optional(),
  lifecycle: boundLifecycleSchema.optional(),
  review: audienceReviewSchema.optional(),
})
export const placementAuthoritySchema = z.object({
  resource: resourceKeySchema,
  placement: placementSchema,
  operation: z.enum(['share', 'unshare', 'view-status']),
})
export const editDraftSchema = z.object({
  expectedHead: revisionSchema,
  audienceVersion: audienceVersionSchema,
  token: identifierSchema,
  content: textSchema,
})
export const acceptedRevisionSchema = z.object({
  revision: revisionSchema,
  content: textSchema,
})
export const editEventSchema = z.object({
  resource: resourceKeySchema,
  revision: revisionSchema,
  attribution: attributionSchema,
})
export const deliveryKeySchema = confirmedPublicationSchema
export const deliveryStatusSchema = z.enum(['pending', 'successful', 'failed'])
export const deliveryIntentSchema = z.object({
  key: deliveryKeySchema,
  status: deliveryStatusSchema,
})
export const publicationStateSchema = z.object({
  resource: resourceKeySchema,
  audienceVersion: audienceVersionSchema,
  audience: listSchema(audienceGrantSchema),
  head: acceptedRevisionSchema,
  revisions: listSchema(acceptedRevisionSchema),
  edits: listSchema(editEventSchema),
  intents: listSchema(deliveryIntentSchema),
  confirmed: listSchema(confirmedPublicationSchema),
})

export const startPublicationArgs = z.object({
  resource: resourceKeySchema,
  head: acceptedRevisionSchema,
})
export const saveEditArgs = z.object({
  draft: editDraftSchema,
  decisions: editDecisionsSchema,
})
export const sharePlacementArgs = z.object({
  audience: audienceGrantSchema,
  authority: placementAuthoritySchema.optional(),
  lifecycle: boundLifecycleSchema.optional(),
})
export const unsharePlacementArgs = sharePlacementArgs.omit({
  lifecycle: true,
})
export const checkDeliveryArgs = z.object({
  key: deliveryKeySchema,
  lifecycle: boundLifecycleSchema.optional(),
})
export const recordDeliveryArgs = checkDeliveryArgs.extend({
  outcome: z.enum(['successful', 'failed']),
})
export const viewPlacementStatusArgs = z.object({
  placement: placementSchema,
  authority: placementAuthoritySchema.optional(),
})

export const resourceLifecycleSchema = z.object({
  resource: resourceKeySchema,
  status: z.enum(['active', 'archived']),
})
function permissionSchema<Action extends string>(action: Action) {
  return z.object({ resource: resourceKeySchema, action: z.literal(action) })
}
export const archivePermissionSchema = permissionSchema('manage-archive')
export const deletePermissionSchema = permissionSchema('delete-resource')
export const forkPermissionSchema = permissionSchema('fork')
export const createForkPermissionSchema = permissionSchema('create-fork')
export const grantSnapshotSchema = z.object({
  resource: resourceKeySchema,
  audienceVersion: audienceVersionSchema,
  grants: listSchema(grantSchema),
})
export const memberReadPathSchema = z.object({
  resource: resourceKeySchema,
  subjectId: identifierSchema,
  spaceUri: identifierSchema,
  entitlementId: identifierSchema,
  grant: grantSchema,
})
export const accessChangeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('member-departed'),
    withdrawnPath: memberReadPathSchema,
  }),
  z.object({
    kind: z.literal('grant-revoked'),
    resource: resourceKeySchema,
    grant: grantSchema,
  }),
])
const resourceScopeSchema = z.object({
  kind: z.literal('resource'),
  resource: resourceKeySchema,
})
const repositoryDeletionScopeSchema = z.object({
  kind: z.literal('repository'),
  sharedDid: identifierSchema,
})
export const deletionScopeSchema = z.discriminatedUnion('kind', [
  resourceScopeSchema,
  repositoryDeletionScopeSchema,
])
export const retentionPolicySchema = z.object({
  scope: deletionScopeSchema,
  version: identifierSchema,
  obligations: listSchema(textSchema),
})
export const retentionDisclosureSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('retention-unavailable') }),
  z.object({
    kind: z.literal('retention-disclosed'),
    policy: retentionPolicySchema,
  }),
])
const cleanupStatusSchema = z.enum([
  'pending',
  'failed',
  'complete',
  'retained',
])
export const deletionCleanupSchema = z.object({
  placements: cleanupStatusSchema,
  attachments: cleanupStatusSchema,
  backups: cleanupStatusSchema,
  foreign: cleanupStatusSchema,
})
export const tombstoneSchema = z.discriminatedUnion('kind', [
  resourceScopeSchema,
  repositoryDeletionScopeSchema.extend({ decisionId: identifierSchema }),
])
export const deletionRecordSchema = z.object({
  tombstone: tombstoneSchema,
  cleanup: deletionCleanupSchema,
})
export const tombstoneSnapshotSchema = z.object({
  sharedDid: identifierSchema,
  deletions: listSchema(deletionRecordSchema),
})
export const repositoryDeletionDecisionSchema = z.object({
  kind: z.literal('executed'),
  decisionId: identifierSchema,
  sharedDid: identifierSchema,
  action: z.object({ kind: z.literal('delete-repository') }),
})

export const resourcePinSchema = revisionReferenceSchema
const pinnedPublicationSchema = confirmedPublicationSchema
export const forkSourceSchema = z.object({
  lifecycle: resourceLifecycleSchema,
  tombstones: tombstoneSnapshotSchema.optional(),
  selected: z.object({
    pin: resourcePinSchema,
    state: textSchema,
    attachmentIds: listSchema(identifierSchema),
  }),
  confirmed: pinnedPublicationSchema.optional(),
  readable: pinnedPublicationSchema
    .extend({
      attachmentIds: listSchema(identifierSchema),
      sourceAttributionVisible: z.boolean(),
    })
    .optional(),
  permission: forkPermissionSchema.optional(),
})
export const forkDestinationSchema = z.object({
  resource: resourceKeySchema,
  firstToken: identifierSchema,
  reservation: createForkPermissionSchema.optional(),
  tombstones: tombstoneSnapshotSchema.optional(),
})
export const repositoryHeadSchema = z.object({
  sharedDid: identifierSchema,
  writableHost: identifierSchema,
  generation: versionSchema,
  pins: listSchema(resourcePinSchema),
})
export const hostHandoverSchema = z.object({
  kind: z.literal('source-fenced-destination-ready'),
  sharedDid: identifierSchema,
  sourceHost: identifierSchema,
  sourceGeneration: versionSchema,
  destinationHost: identifierSchema,
})
const successionScopeSchema = z.object({
  original: resourcePinSchema,
  destination: resourceKeySchema,
})
function acceptanceSchema<Action extends string>(action: Action) {
  return z.object({
    kind: z.literal('executed'),
    sharedDid: identifierSchema,
    action: successionScopeSchema.extend({ kind: z.literal(action) }),
  })
}
export const successionEvidenceSchema = z.object({
  sourceAcceptance: acceptanceSchema('accept-source-succession').optional(),
  destinationAcceptance: acceptanceSchema(
    'accept-destination-succession',
  ).optional(),
  grantReview: successionScopeSchema.optional(),
  verifiedPrivateContinuity: successionScopeSchema.optional(),
})

export const lifecyclePolicyArgs = z.object({ resource: resourceKeySchema })
export const consumeAccessChangeArgs = z.object({
  resource: resourceKeySchema,
  current: grantSnapshotSchema.optional(),
  paths: listSchema(memberReadPathSchema),
  change: accessChangeSchema,
})
export const archiveResourceArgs = z.object({
  permission: archivePermissionSchema.optional(),
})
export const restoreArchiveArgs = archiveResourceArgs.extend({
  grants: grantSnapshotSchema.optional(),
})
export const requestPersonalPrivacyArgs = z.object({
  resource: resourceKeySchema,
  subjectId: identifierSchema,
})
export const discloseRetentionArgs = z.object({ scope: deletionScopeSchema })
export const deleteResourceArgs = z.object({
  resource: resourceKeySchema,
  permission: deletePermissionSchema.optional(),
  reviewed: retentionDisclosureSchema.optional(),
})
export const deleteRepositoryArgs = z.object({
  sharedDid: identifierSchema,
  decision: repositoryDeletionDecisionSchema.optional(),
  reviewed: retentionDisclosureSchema.optional(),
})
export const canAllocateResourceArgs = lifecyclePolicyArgs
export const recordCleanupArgs = z.object({
  scope: deletionScopeSchema,
  cleanup: deletionCleanupSchema,
})
export const restoreCapturedResourceArgs = z.object({
  capture: resourceLifecycleSchema,
})
export const forkResourceArgs = z.object({
  source: forkSourceSchema,
  destination: forkDestinationSchema,
  attribution: z.enum(['private', 'public']),
})
export const changeRepositoryHostArgs = z.object({
  handover: hostHandoverSchema.optional(),
})
export const assessSuccessionArgs = z.object({
  original: resourcePinSchema,
  destination: resourceKeySchema,
  evidence: successionEvidenceSchema,
})

const delegatedActionSchema = z.enum(['edit', 'publish'])
const validityShape = {
  startsAtMs: instantSchema,
  expiresAtMs: instantSchema,
  revoked: z.boolean(),
}
const delegationScopeSchema = z.object({
  representedDid: identifierSchema,
  resource: resourceKeySchema,
  collection: identifierSchema,
  spaceUris: listSchema(identifierSchema),
  action: delegatedActionSchema,
})
export const delegationGrantSchema = z.object({
  ...validityShape,
  grant: grantSchema,
  issuerDid: identifierSchema,
  appId: identifierSchema,
  integrationId: identifierSchema,
  scope: delegationScopeSchema.partial().optional(),
})
const adoptionSchema = z.object({
  ...validityShape,
  kind: z.literal('adopted'),
  integrationId: identifierSchema,
  organizationDid: identifierSchema,
  appId: identifierSchema,
  grant: grantSchema,
})
export const integrationAuthoritySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('personal') }),
  adoptionSchema,
])
export const delegatedActionRequestSchema = delegationScopeSchema.extend({
  actor: applicationActorSchema,
  grant: grantSchema,
  issuerDid: identifierSchema,
  nowMs: instantSchema,
})
export const currentAuthorityPortResultSchema = z.boolean().optional()

const auditContextSchema = z.object({ operationId: identifierSchema })
const auditResultSchema = z.enum(['applied', 'denied'])
const auditOutcomeSchema = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('edit'),
    resource: resourceKeySchema,
    revision: revisionSchema,
  }),
  z.object({
    operation: z.literal('publication'),
    resource: resourceKeySchema,
    revision: revisionSchema,
    placement: placementSchema,
    grant: grantSchema,
    // The lane type is a number. An attempt counts from one.
    attempt: versionSchema,
    result: z.enum(['confirmed', 'failed', 'withheld']),
  }),
  z.object({
    operation: z.literal('grant-change'),
    resource: resourceKeySchema,
    spaceUri: identifierSchema,
    grant: grantSchema,
    result: z.enum(['added', 'removed']),
  }),
  z.object({
    operation: z.literal('keeper-approval'),
    result: z.enum(['recorded', 'denied']),
  }),
  z.object({
    operation: z.literal('recovery'),
    reason: z.enum(['keeper-unavailable', 'quorum-unavailable']),
    result: z.enum(['approved', 'denied']),
  }),
  z.object({
    operation: z.literal('repository-lifecycle'),
    transition: z.enum(['depart', 'delete']),
    result: auditResultSchema,
  }),
  z.object({
    operation: z.literal('resource-lifecycle'),
    resource: resourceKeySchema,
    transition: z.enum(['archive', 'restore', 'delete', 'fork']),
    result: auditResultSchema,
  }),
])

export const auditInputSchema = z
  .intersection(
    z.intersection(attributionSchema, auditContextSchema),
    auditOutcomeSchema,
  )
  .refine(
    (fact) =>
      representsResource(
        fact.representedDid,
        'resource' in fact ? fact.resource : undefined,
      ),
    REPRESENTED_DID_RULE,
  )

const minimizedAttributionSchema = z.union([
  delegatedAttributionSchema,
  directAttributionSchema.extend({
    actor: z.object({
      kind: z.enum(['human', 'service']),
      did: identifierSchema,
    }),
  }),
])
export const auditFactSchema = z
  .intersection(
    z.intersection(minimizedAttributionSchema, auditContextSchema),
    auditOutcomeSchema,
  )
  .refine(
    (fact) =>
      representsResource(
        fact.representedDid,
        'resource' in fact ? fact.resource : undefined,
      ),
    REPRESENTED_DID_RULE,
  )
export const auditReadScopeSchema = z.discriminatedUnion('kind', [
  z.object({ representedDid: identifierSchema, kind: z.literal('keeper') }),
  z.object({
    representedDid: identifierSchema,
    kind: z.literal('space-manager'),
    spaceUri: identifierSchema,
  }),
  z.object({
    representedDid: identifierSchema,
    kind: z.literal('resource-manager'),
    resource: resourceKeySchema,
  }),
])

export const createAuditFactArgs = z.object({ input: auditInputSchema })
export const allowsDelegatedActionArgs = z.object({
  request: delegatedActionRequestSchema,
})
export const viewAuditArgs = z.object({
  scopes: listSchema(auditReadScopeSchema),
})

// A seed holds only facts that no lane operation creates.

const seedGovernanceSchema = keeperGovernanceSchema.extend({
  phase: z.literal('initial-bootstrap'),
  directKeepers: listSchema(humanActorSchema).refine(
    (keepers) => keepers.length === 1,
    'A seed names exactly one direct keeper',
  ),
  proposals: listSchema(z.never()),
})
const seedTombstoneSnapshotSchema = tombstoneSnapshotSchema.extend({
  deletions: listSchema(z.never()),
})
// The initial head goes to startPublication. Lane 001 reads the attachments.
const seedResourceSchema = z.strictObject({
  resource: resourceKeySchema,
  head: acceptedRevisionSchema,
  attachments: listSchema(attachmentSchema),
})
// A reserved destination has a lifecycle and no head until a fork succeeds.
const seedForkDestinationSchema = z.strictObject({
  resource: resourceKeySchema,
})
// A personal authority needs a key here. The lane type carries none.
export const integrationRecordSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('personal'),
    integrationId: identifierSchema,
  }),
  adoptionSchema,
])
// A fixture fact. No lane derives who may fork or reserve a destination.
export const forkHolderSchema = z.object({
  holder: humanActorSchema,
  resource: resourceKeySchema,
})
// A fixture fact. No lane names who makes the first share of a resource.
export const initialSharerSchema = forkHolderSchema
// Strict: a fact that only an operation may create refuses the seed.
export const seedSchema = z.strictObject({
  groups: listSchema(profileSchema),
  memberships: listSchema(membershipSchema),
  governance: listSchema(seedGovernanceSchema),
  resources: listSchema(seedResourceSchema),
  forkDestinations: listSchema(seedForkDestinationSchema),
  lifecycles: listSchema(resourceLifecycleSchema),
  tombstones: listSchema(seedTombstoneSnapshotSchema),
  repositoryHeads: listSchema(repositoryHeadSchema),
  retentionPolicies: listSchema(retentionPolicySchema),
  delegationGrants: listSchema(delegationGrantSchema),
  integrations: listSchema(integrationRecordSchema),
  forkPermissions: listSchema(forkHolderSchema),
  forkReservations: listSchema(forkHolderSchema),
  initialSharers: listSchema(initialSharerSchema),
})
export type Seed = z.output<typeof seedSchema>

export type SeedRefusalReason =
  | 'invalid-seed'
  | 'duplicate-group-profile'
  | 'duplicate-membership'
  | 'duplicate-group-member-did'
  | 'duplicate-governance'
  | 'duplicate-shared-did-governance'
  | 'duplicate-recovery-mandate'
  | 'duplicate-resource'
  | 'duplicate-attachment'
  | 'duplicate-lifecycle'
  | 'duplicate-tombstone-snapshot'
  | 'duplicate-repository-head'
  | 'duplicate-retention-policy'
  | 'duplicate-delegation-grant'
  | 'duplicate-integration-authority'
  | 'duplicate-fork-permission'
  | 'duplicate-fork-reservation'
  | 'resource-without-lifecycle'
  | 'lifecycle-without-resource'
  | 'resource-without-tombstone-snapshot'
  | 'resource-without-repository-head'
  | 'delegation-without-integration-authority'
  | 'duplicate-repository-pin'
  | 'repository-pin-without-seeded-head'
  | 'fork-permission-without-resource'
  | 'fork-reservation-without-destination'
  | 'duplicate-initial-sharer'
  | 'initial-sharer-without-resource'

export type SeedAdmission =
  | { readonly kind: 'admitted'; readonly seed: Seed }
  | { readonly kind: 'refused'; readonly reason: SeedRefusalReason }

function hasDuplicate<T>(
  rows: readonly T[],
  sameIdentity: (left: T, right: T) => boolean,
): boolean {
  return rows.some((row, index) =>
    rows.slice(index + 1).some((other) => sameIdentity(row, other)),
  )
}

export function sameScope(
  left: z.output<typeof deletionScopeSchema>,
  right: z.output<typeof deletionScopeSchema>,
): boolean {
  if (left.kind === 'resource') {
    return (
      right.kind === 'resource' && sameResource(left.resource, right.resource)
    )
  }
  return right.kind === 'repository' && left.sharedDid === right.sharedDid
}

function sameForkHolder(
  left: z.output<typeof forkHolderSchema>,
  right: z.output<typeof forkHolderSchema>,
): boolean {
  return (
    sameHuman(left.holder, right.holder) &&
    sameResource(left.resource, right.resource)
  )
}

function sameSharedDid(
  left: { sharedDid: string },
  right: { sharedDid: string },
): boolean {
  return left.sharedDid === right.sharedDid
}

/** Every key the seed gives a resource, with a head or reserved for a fork. */
function resourceKeys(seed: Seed): z.output<typeof resourceKeySchema>[] {
  return [...seed.resources, ...seed.forkDestinations].map(
    ({ resource }) => resource,
  )
}

function samePin(
  left: z.output<typeof resourcePinSchema>,
  right: z.output<typeof resourcePinSchema>,
): boolean {
  return (
    sameResource(left.resource, right.resource) &&
    sameRevision(left.revision, right.revision)
  )
}

/** A pin names a seeded resource of its repository at the seeded head. */
function namesSeededHead(
  seed: Seed,
  sharedDid: string,
  pin: z.output<typeof resourcePinSchema>,
): boolean {
  return (
    pin.resource.sharedDid === sharedDid &&
    seed.resources.some(({ resource, head }) =>
      samePin({ resource, revision: head.revision }, pin),
    )
  )
}

function allNameOneOf(
  holders: readonly z.output<typeof forkHolderSchema>[],
  rows: readonly { resource: z.output<typeof resourceKeySchema> }[],
): boolean {
  return holders.every(({ resource }) =>
    rows.some((row) => sameResource(row.resource, resource)),
  )
}

type SeedCheck = readonly [SeedRefusalReason, (seed: Seed) => boolean]

// Order matters: a narrower identity reports before the wider one.
const SEED_VIOLATIONS: readonly SeedCheck[] = [
  [
    'duplicate-group-profile',
    ({ groups }) => hasDuplicate(groups, (a, b) => a.groupId === b.groupId),
  ],
  [
    'duplicate-membership',
    ({ memberships }) =>
      hasDuplicate(
        memberships,
        (a, b) => a.groupId === b.groupId && sameHuman(a.member, b.member),
      ),
  ],
  // Acceptance treats the DID alone as a member.
  [
    'duplicate-group-member-did',
    ({ memberships }) =>
      hasDuplicate(
        memberships,
        (a, b) => a.groupId === b.groupId && a.member.did === b.member.did,
      ),
  ],
  [
    'duplicate-governance',
    ({ governance }) =>
      hasDuplicate(governance, (a, b) =>
        sameRepository(a.repository, b.repository),
      ),
  ],
  // Lane 005 deletes a repository by sharedDid alone.
  [
    'duplicate-shared-did-governance',
    ({ governance }) =>
      hasDuplicate(governance, (a, b) =>
        sameSharedDid(a.repository, b.repository),
      ),
  ],
  [
    'duplicate-recovery-mandate',
    ({ governance }) =>
      governance.some(({ recoveryMandates }) =>
        hasDuplicate(recoveryMandates, (a, b) => a.mandateId === b.mandateId),
      ),
  ],
  [
    'duplicate-resource',
    (seed) => hasDuplicate(resourceKeys(seed), sameResource),
  ],
  [
    'duplicate-attachment',
    ({ resources }) =>
      resources.some(({ attachments }) =>
        hasDuplicate(attachments, (a, b) => a.reference === b.reference),
      ),
  ],
  [
    'duplicate-lifecycle',
    ({ lifecycles }) =>
      hasDuplicate(lifecycles, (a, b) => sameResource(a.resource, b.resource)),
  ],
  [
    'duplicate-tombstone-snapshot',
    ({ tombstones }) => hasDuplicate(tombstones, sameSharedDid),
  ],
  [
    'duplicate-repository-head',
    ({ repositoryHeads }) => hasDuplicate(repositoryHeads, sameSharedDid),
  ],
  [
    'duplicate-retention-policy',
    ({ retentionPolicies }) =>
      hasDuplicate(retentionPolicies, (a, b) => sameScope(a.scope, b.scope)),
  ],
  [
    'duplicate-delegation-grant',
    ({ delegationGrants }) =>
      hasDuplicate(delegationGrants, (a, b) =>
        sameDelegationGrant(a.grant, b.grant),
      ),
  ],
  [
    'duplicate-integration-authority',
    ({ integrations }) =>
      hasDuplicate(integrations, (a, b) => a.integrationId === b.integrationId),
  ],
  [
    'duplicate-fork-permission',
    ({ forkPermissions }) => hasDuplicate(forkPermissions, sameForkHolder),
  ],
  [
    'duplicate-fork-reservation',
    ({ forkReservations }) => hasDuplicate(forkReservations, sameForkHolder),
  ],
  [
    'resource-without-lifecycle',
    (seed) =>
      !resourceKeys(seed).every((key) =>
        seed.lifecycles.some((entry) => sameResource(entry.resource, key)),
      ),
  ],
  [
    'lifecycle-without-resource',
    (seed) =>
      !seed.lifecycles.every(({ resource }) =>
        resourceKeys(seed).some((key) => sameResource(key, resource)),
      ),
  ],
  [
    'resource-without-tombstone-snapshot',
    (seed) =>
      !resourceKeys(seed).every((key) =>
        seed.tombstones.some((entry) => sameSharedDid(entry, key)),
      ),
  ],
  [
    'resource-without-repository-head',
    (seed) =>
      !resourceKeys(seed).every((key) =>
        seed.repositoryHeads.some((entry) => sameSharedDid(entry, key)),
      ),
  ],
  [
    'delegation-without-integration-authority',
    ({ delegationGrants, integrations }) =>
      !delegationGrants.every(({ integrationId }) =>
        integrations.some((entry) => entry.integrationId === integrationId),
      ),
  ],
  [
    'duplicate-repository-pin',
    ({ repositoryHeads }) =>
      repositoryHeads.some(({ pins }) => hasDuplicate(pins, samePin)),
  ],
  [
    'repository-pin-without-seeded-head',
    (seed) =>
      !seed.repositoryHeads.every(({ sharedDid, pins }) =>
        pins.every((pin) => namesSeededHead(seed, sharedDid, pin)),
      ),
  ],
  [
    'fork-permission-without-resource',
    ({ forkPermissions, resources }) =>
      !allNameOneOf(forkPermissions, resources),
  ],
  [
    'fork-reservation-without-destination',
    ({ forkReservations, forkDestinations }) =>
      !allNameOneOf(forkReservations, forkDestinations),
  ],
  [
    'duplicate-initial-sharer',
    ({ initialSharers }) =>
      hasDuplicate(
        initialSharers,
        (a, b) =>
          a.holder.did === b.holder.did && sameResource(a.resource, b.resource),
      ),
  ],
  // The row for a fork destination does nothing until the fork succeeds.
  [
    'initial-sharer-without-resource',
    (seed) =>
      !allNameOneOf(seed.initialSharers, [
        ...seed.resources,
        ...seed.forkDestinations,
      ]),
  ],
]

/** Admit a whole seed or refuse it. Admission changes nothing and never throws. */
export function admitSeed(input: unknown): SeedAdmission {
  const parsed = seedSchema.safeParse(input)
  if (!parsed.success) return { kind: 'refused', reason: 'invalid-seed' }
  const violation = SEED_VIOLATIONS.find(([, violates]) =>
    violates(parsed.data),
  )
  return violation
    ? { kind: 'refused', reason: violation[0] }
    : { kind: 'admitted', seed: parsed.data }
}

// A running state holds facts that no seed can hold. Their identity is checked here.

const laneStateSchema = z.object({
  access: invitationStateSchema,
  governance: listSchema(keeperGovernanceSchema),
  publications: listSchema(publicationStateSchema),
  lifecycles: listSchema(resourceLifecycleSchema),
  tombstones: listSchema(tombstoneSnapshotSchema),
  repositoryHeads: listSchema(repositoryHeadSchema),
  retentionPolicies: listSchema(retentionPolicySchema),
  delegationGrants: listSchema(delegationGrantSchema),
  integrations: listSchema(integrationRecordSchema),
  resources: listSchema(seedResourceSchema),
  auditFacts: listSchema(auditFactSchema),
})
type LaneStates = z.output<typeof laneStateSchema>

export type StateViolation =
  | 'invalid-state'
  | 'duplicate-group-profile'
  | 'duplicate-membership'
  | 'duplicate-group-member-did'
  | 'duplicate-entitlement'
  | 'duplicate-invitation'
  | 'duplicate-governance'
  | 'duplicate-shared-did-governance'
  | 'duplicate-direct-keeper'
  | 'duplicate-recovery-mandate'
  | 'duplicate-proposal'
  | 'duplicate-publication'
  | 'duplicate-audience-placement'
  | 'duplicate-revision-token'
  | 'duplicate-revision-ordinal'
  | 'duplicate-lifecycle'
  | 'duplicate-tombstone-snapshot'
  | 'duplicate-repository-head'
  | 'duplicate-deletion-record'
  | 'duplicate-retention-policy'
  | 'duplicate-delegation-grant'
  | 'duplicate-integration-authority'
  | 'duplicate-attachment'

type StateCheck = readonly [StateViolation, (state: LaneStates) => boolean]

const STATE_VIOLATIONS: readonly StateCheck[] = [
  [
    'duplicate-group-profile',
    ({ access }) =>
      hasDuplicate(access.groups.groups, (a, b) => a.groupId === b.groupId),
  ],
  [
    'duplicate-membership',
    ({ access }) =>
      hasDuplicate(
        access.groups.memberships,
        (a, b) => a.groupId === b.groupId && sameHuman(a.member, b.member),
      ),
  ],
  [
    'duplicate-group-member-did',
    ({ access }) =>
      hasDuplicate(
        access.groups.memberships,
        (a, b) => a.groupId === b.groupId && a.member.did === b.member.did,
      ),
  ],
  [
    'duplicate-entitlement',
    ({ access }) =>
      hasDuplicate(access.groups.activeGrants, (a, b) =>
        sameDelegationGrant(a.grant, b.grant),
      ),
  ],
  [
    'duplicate-invitation',
    ({ access }) =>
      hasDuplicate(
        access.invitations,
        (a, b) => a.invitationId === b.invitationId,
      ),
  ],
  [
    'duplicate-governance',
    ({ governance }) =>
      hasDuplicate(governance, (a, b) =>
        sameRepository(a.repository, b.repository),
      ),
  ],
  [
    'duplicate-shared-did-governance',
    ({ governance }) =>
      hasDuplicate(governance, (a, b) =>
        sameSharedDid(a.repository, b.repository),
      ),
  ],
  [
    'duplicate-direct-keeper',
    ({ governance }) =>
      governance.some(({ directKeepers }) =>
        hasDuplicate(directKeepers, (a, b) => a.did === b.did),
      ),
  ],
  [
    'duplicate-recovery-mandate',
    ({ governance }) =>
      governance.some(({ recoveryMandates }) =>
        hasDuplicate(recoveryMandates, (a, b) => a.mandateId === b.mandateId),
      ),
  ],
  [
    'duplicate-proposal',
    ({ governance }) =>
      governance.some(({ proposals }) =>
        hasDuplicate(
          proposals,
          (a, b) => a.intent.proposalId === b.intent.proposalId,
        ),
      ),
  ],
  [
    'duplicate-publication',
    ({ publications }) =>
      hasDuplicate(publications, (a, b) =>
        sameResource(a.resource, b.resource),
      ),
  ],
  [
    'duplicate-audience-placement',
    ({ publications }) =>
      publications.some(({ audience }) =>
        hasDuplicate(audience, (a, b) =>
          samePlacement(a.placement, b.placement),
        ),
      ),
  ],
  [
    'duplicate-revision-token',
    ({ publications }) =>
      publications.some(({ revisions }) =>
        hasDuplicate(
          revisions,
          (a, b) => a.revision.token === b.revision.token,
        ),
      ),
  ],
  [
    'duplicate-revision-ordinal',
    ({ publications }) =>
      publications.some(({ revisions }) =>
        hasDuplicate(
          revisions,
          (a, b) => a.revision.ordinal === b.revision.ordinal,
        ),
      ),
  ],
  [
    'duplicate-lifecycle',
    ({ lifecycles }) =>
      hasDuplicate(lifecycles, (a, b) => sameResource(a.resource, b.resource)),
  ],
  [
    'duplicate-tombstone-snapshot',
    ({ tombstones }) => hasDuplicate(tombstones, sameSharedDid),
  ],
  [
    'duplicate-repository-head',
    ({ repositoryHeads }) => hasDuplicate(repositoryHeads, sameSharedDid),
  ],
  [
    'duplicate-deletion-record',
    ({ tombstones }) =>
      tombstones.some(({ deletions }) =>
        hasDuplicate(deletions, (a, b) => sameScope(a.tombstone, b.tombstone)),
      ),
  ],
  [
    'duplicate-retention-policy',
    ({ retentionPolicies }) =>
      hasDuplicate(retentionPolicies, (a, b) => sameScope(a.scope, b.scope)),
  ],
  [
    'duplicate-delegation-grant',
    ({ delegationGrants }) =>
      hasDuplicate(delegationGrants, (a, b) =>
        sameDelegationGrant(a.grant, b.grant),
      ),
  ],
  [
    'duplicate-integration-authority',
    ({ integrations }) =>
      hasDuplicate(integrations, (a, b) => a.integrationId === b.integrationId),
  ],
  [
    'duplicate-attachment',
    ({ resources }) =>
      resources.some(({ attachments }) =>
        hasDuplicate(attachments, (a, b) => a.reference === b.reference),
      ),
  ],
]

/** Every violation of a lane state schema or of a lane identity. */
export function stateViolations(state: unknown): readonly StateViolation[] {
  const parsed = laneStateSchema.safeParse(state)
  if (!parsed.success) return ['invalid-state']
  return STATE_VIOLATIONS.filter(([, violates]) => violates(parsed.data)).map(
    ([violation]) => violation,
  )
}

// Each entry fails the build if a type drifts.

type Primitive = string | number | boolean | null | undefined
type Deep<T> = T extends Primitive
  ? T
  : T extends readonly (infer E)[]
    ? readonly Deep<E>[]
    : { readonly [K in keyof T]: Deep<T[K]> }
type DeepRequired<T> = T extends Primitive
  ? T
  : T extends readonly (infer E)[]
    ? readonly DeepRequired<E>[]
    : { readonly [K in keyof T]-?: DeepRequired<T[K]> }
type KeyPaths<T> = T extends Primitive
  ? never
  : T extends readonly (infer E)[]
    ? KeyPaths<E>
    : {
        [K in keyof T & string]: K | `${K}.${KeyPaths<T[K]>}`
      }[keyof T & string]
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
// The deep-required pass catches an optional field that only one side has.
type Same<A, B> =
  Mutual<Deep<A>, Deep<B>> extends true
    ? Mutual<DeepRequired<A>, DeepRequired<B>>
    : false
// For a schema that is deliberately stricter than the lane type.
type Narrows<A, B> = [Deep<A>] extends [Deep<B>]
  ? Mutual<KeyPaths<A>, KeyPaths<B>>
  : false

type UndefinedKeys<T> = {
  [K in keyof T]-?: undefined extends T[K] ? K : never
}[keyof T]
type Flatten<T> = { [K in keyof T]: T[K] }
type OptionalUndefined<T> = Flatten<
  Omit<T, UndefinedKeys<T>> & Partial<Pick<T, UndefinedKeys<T>>>
>
// '_' marks a parameter that is lane state or a port.
type Named<P, N extends readonly string[]> = OptionalUndefined<{
  [
    I in keyof N & `${number}` as N[I] extends '_' ? never : N[I] & string
  ]: I extends keyof P ? P[I] : never
}>
type Operation = (...args: never[]) => unknown
type Arity<F extends Operation, N extends readonly string[]> = Mutual<
  Required<Parameters<F>>['length'],
  N['length']
>
type Args<
  S extends z.ZodType,
  F extends Operation,
  N extends readonly string[],
> =
  Arity<F, N> extends true ? Same<z.output<S>, Named<Parameters<F>, N>> : false
type NarrowArgs<
  S extends z.ZodType,
  F extends Operation,
  N extends readonly string[],
> =
  Arity<F, N> extends true
    ? Narrows<z.output<S>, Named<Parameters<F>, N>>
    : false
type Value<S extends z.ZodType, T> = Same<z.output<S>, T>
type Assert<T extends true> = T

type ReadPort<K extends keyof identity.ResolutionInputs> = ReturnType<
  identity.ResolutionInputs[K]
>
type ForkSelection = ForkSource['selected']
type Adopted = Extract<IntegrationAuthority, { kind: 'adopted' }>
type ApplicationRequest = Omit<
  Parameters<typeof allowsDelegatedAction>[0],
  'actor' | 'action'
> & { actor: ApplicationActor; action: DelegatedAction }

export type SharedFieldChecks = [
  Assert<Value<typeof resourceKeySchema, identity.ResourceKey>>,
  Assert<Value<typeof resourceKeySchema, publication.ResourceKey>>,
  Assert<Value<typeof resourceKeySchema, lifecycle.ResourceKey>>,
  Assert<Value<typeof revisionSchema, identity.RevisionIdentity>>,
  Assert<Value<typeof revisionSchema, publication.Revision>>,
  Assert<Value<typeof revisionSchema, lifecycle.Revision>>,
  Assert<Value<typeof placementSchema, identity.Placement>>,
  Assert<Value<typeof placementSchema, publication.Placement>>,
  Assert<Value<typeof grantSchema, identity.GrantIdentity>>,
  Assert<Value<typeof grantSchema, publication.Grant>>,
  Assert<Value<typeof grantSchema, lifecycle.Grant>>,
  Assert<Value<typeof actorSchema, publication.Actor>>,
  Assert<Value<typeof actorSchema, keepers.GovernanceActor>>,
  Assert<Value<typeof humanActorSchema, keepers.HumanActor>>,
  Assert<
    Value<typeof confirmedPublicationSchema, publication.ConfirmedPublication>
  >,
  Assert<
    Value<typeof confirmedPublicationSchema, identity.ConfirmedPublication>
  >,
  Assert<Narrows<z.output<typeof attributionSchema>, publication.Attribution>>,
  Assert<Value<typeof lifecycleSchema, identity.LifecycleDecision>>,
  Assert<Value<typeof lifecycleSchema, lifecycle.LifecyclePolicy>>,
  Assert<Value<typeof revisionReferenceSchema, identity.RevisionReference>>,
  Assert<Value<typeof audienceGrantSchema, identity.PlacementGrant>>,
  Assert<Value<typeof audienceGrantSchema, publication.AudienceGrant>>,
]

export type IdentityChecks = [
  Assert<Value<typeof attachmentSchema, identity.Attachment>>,
  Assert<Value<typeof contentCandidateSchema, identity.ContentCandidate>>,
  Assert<Value<typeof publicationFactsSchema, identity.PublicationFacts>>,
  Assert<
    Value<typeof publicationFactsSchema, ReadPort<'readPublicationFacts'>>
  >,
  Assert<Value<typeof lifecyclePortResultSchema, ReadPort<'readLifecycle'>>>,
  Assert<
    Value<typeof currentGrantsPortResultSchema, ReadPort<'readCurrentGrants'>>
  >,
  Assert<Value<typeof candidatesPortResultSchema, ReadPort<'readCandidates'>>>,
  Assert<
    Args<
      typeof buildPublicationViewArgs,
      typeof buildPublicationView,
      ['facts']
    >
  >,
  Assert<
    Args<
      typeof resolveConfirmedPublicationsArgs,
      typeof resolveConfirmedPublications,
      ['resource', 'facts']
    >
  >,
  Assert<
    Args<
      typeof readExactRevisionArgs,
      typeof readExactRevision,
      ['_', 'readerDid', 'reference']
    >
  >,
  Assert<
    Args<
      typeof readLatestRevisionArgs,
      typeof readLatestRevision,
      ['_', 'readerDid', 'resource']
    >
  >,
  Assert<
    Args<
      typeof readAttachmentArgs,
      typeof readAttachment,
      ['_', 'readerDid', 'reference', 'attachmentReference']
    >
  >,
  Assert<
    Args<
      typeof readPreviewArgs,
      typeof readPreview,
      ['_', 'readerDid', 'reference', 'attachmentReference']
    >
  >,
  Assert<
    Args<
      typeof readLinkedRevisionArgs,
      typeof readLinkedRevision,
      ['_', 'readerDid', 'target']
    >
  >,
]

type AddPort = Parameters<typeof addEntitlement>[2]
type WithdrawPort = Parameters<typeof withdrawEntitlement>[2]
type NotifyPort = Parameters<typeof changeMembershipRoles>[6]

export type GroupChecks = [
  Assert<Value<typeof entitlementDecisionSchema, ReturnType<AddPort>>>,
  Assert<Value<typeof withdrawalDecisionSchema, ReturnType<WithdrawPort>>>,
  Assert<Value<typeof notificationDecisionSchema, ReturnType<NotifyPort>>>,
  Assert<
    Args<
      typeof addEntitlementArgs,
      typeof addEntitlement,
      ['_', 'reference', '_']
    >
  >,
  Assert<
    Args<
      typeof withdrawEntitlementArgs,
      typeof withdrawEntitlement,
      ['_', 'reference', '_']
    >
  >,
  Assert<
    Args<
      typeof findMembershipArgs,
      typeof findMembership,
      ['_', 'groupId', 'actor']
    >
  >,
  Assert<Args<typeof findGroupArgs, typeof findGroup, ['_', 'groupId']>>,
  Assert<
    Args<
      typeof currentAccessPathsArgs,
      typeof currentAccessPaths,
      ['_', 'actor', 'spaceUri', 'action']
    >
  >,
  Assert<
    Args<
      typeof canManageMembershipArgs,
      typeof canManageMembership,
      ['_', 'actor', 'groupId', 'spaceUri']
    >
  >,
  Assert<
    Args<
      typeof grantablePathsArgs,
      typeof grantablePaths,
      ['_', 'actor', 'groupId', 'permission']
    >
  >,
  Assert<
    Args<typeof leaveGroupArgs, typeof leaveGroup, ['_', 'actor', 'groupId']>
  >,
  Assert<
    Args<
      typeof changeMembershipRolesArgs,
      typeof changeMembershipRoles,
      ['_', 'manager', 'groupId', 'member', 'spaceUri', 'roles', '_']
    >
  >,
  Assert<
    Args<typeof viewGroupArgs, typeof viewGroup, ['_', 'viewer', 'groupId']>
  >,
  Assert<
    Args<
      typeof issueInvitationArgs,
      typeof issueInvitation,
      ['_', 'inviter', 'offer', 'nowMs']
    >
  >,
  Assert<
    Args<
      typeof revokeInvitationArgs,
      typeof revokeInvitation,
      ['_', 'manager', 'invitationId']
    >
  >,
  Assert<
    Args<
      typeof previewInvitationArgs,
      typeof previewInvitation,
      ['_', 'recipient', 'invitationId', 'nowMs']
    >
  >,
  Assert<
    Args<
      typeof acceptInvitationArgs,
      typeof acceptInvitation,
      ['_', 'recipient', 'invitationId', 'reviewed', 'nowMs']
    >
  >,
]

export type KeeperChecks = [
  Assert<Value<typeof repositoryScopeSchema, keepers.RepositoryScope>>,
  Assert<Value<typeof criticalActionSchema, keepers.CriticalAction>>,
  Assert<Value<typeof proposalIntentSchema, keepers.ProposalIntent>>,
  Assert<Value<typeof keeperProposalSchema, keepers.KeeperProposal>>,
  Assert<Value<typeof recoveryMandateSchema, keepers.RecoveryMandate>>,
  Assert<Value<typeof keeperGovernanceSchema, keepers.KeeperGovernance>>,
  Assert<Value<typeof recoveryRequestSchema, RecoveryRequest>>,
  Assert<Value<typeof recoveryEvidenceSchema, VerifiedRecoveryEvidence>>,
  Assert<Value<typeof governanceEventSchema, keepers.GovernanceEvent>>,
  Assert<
    Value<typeof governanceDecisionSchema, keepers.CompletedGovernanceDecision>
  >,
  Assert<Value<typeof keeperRestorationSchema, KeeperRestoration>>,
  Assert<
    Args<
      typeof proposeArgs,
      typeof propose,
      ['_', 'intent', 'actor', 'nowMs', 'expiresAtMs']
    >
  >,
  Assert<
    Args<typeof approveArgs, typeof approve, ['_', 'intent', 'actor', 'nowMs']>
  >,
  Assert<
    Args<
      typeof acceptAppointmentArgs,
      typeof acceptAppointment,
      ['_', 'intent', 'actor', 'nowMs']
    >
  >,
  Assert<
    Args<typeof cancelArgs, typeof cancel, ['_', 'intent', 'actor', 'nowMs']>
  >,
  Assert<Args<typeof executeArgs, typeof execute, ['_', 'intent', 'nowMs']>>,
  Assert<
    Args<
      typeof restoreKeeperArgs,
      typeof restoreKeeper,
      ['_', 'request', 'actor', 'evidence']
    >
  >,
]

export type PublicationChecks = [
  Assert<Value<typeof boundLifecycleSchema, publication.LifecycleDecision>>,
  Assert<
    Narrows<z.output<typeof editAuthoritySchema>, publication.EditAuthority>
  >,
  Assert<
    Narrows<z.output<typeof audienceReviewSchema>, publication.AudienceReview>
  >,
  Assert<
    Narrows<z.output<typeof editDecisionsSchema>, publication.EditDecisions>
  >,
  Assert<
    Value<typeof placementAuthoritySchema, publication.PlacementAuthority>
  >,
  Assert<Value<typeof editDraftSchema, publication.EditDraft>>,
  Assert<Value<typeof acceptedRevisionSchema, publication.AcceptedRevision>>,
  Assert<Narrows<z.output<typeof editEventSchema>, publication.EditEvent>>,
  Assert<Value<typeof deliveryKeySchema, publication.DeliveryKey>>,
  Assert<Value<typeof deliveryStatusSchema, publication.DeliveryStatus>>,
  Assert<Value<typeof deliveryIntentSchema, publication.DeliveryIntent>>,
  Assert<
    Narrows<
      z.output<typeof publicationStateSchema>,
      publication.PublicationState
    >
  >,
  Assert<
    Args<
      typeof startPublicationArgs,
      typeof startPublication,
      ['resource', 'head']
    >
  >,
  Assert<
    NarrowArgs<
      typeof saveEditArgs,
      typeof saveEdit,
      ['_', 'draft', 'decisions']
    >
  >,
  Assert<
    Args<
      typeof sharePlacementArgs,
      typeof sharePlacement,
      ['_', 'audience', 'authority', 'lifecycle']
    >
  >,
  Assert<
    Args<
      typeof unsharePlacementArgs,
      typeof unsharePlacement,
      ['_', 'audience', 'authority']
    >
  >,
  Assert<
    Args<
      typeof checkDeliveryArgs,
      typeof checkDelivery,
      ['_', 'key', 'lifecycle']
    >
  >,
  Assert<
    Args<
      typeof recordDeliveryArgs,
      typeof recordDelivery,
      ['_', 'key', 'outcome', 'lifecycle']
    >
  >,
  Assert<
    Args<
      typeof viewPlacementStatusArgs,
      typeof viewPlacementStatus,
      ['_', 'placement', 'authority']
    >
  >,
]

export type LifecycleChecks = [
  Assert<Value<typeof resourceLifecycleSchema, lifecycle.ResourceLifecycle>>,
  Assert<
    Value<
      typeof archivePermissionSchema,
      lifecycle.ScopedPermission<'manage-archive'>
    >
  >,
  Assert<
    Value<
      typeof deletePermissionSchema,
      lifecycle.ScopedPermission<'delete-resource'>
    >
  >,
  Assert<
    Value<typeof forkPermissionSchema, lifecycle.ScopedPermission<'fork'>>
  >,
  Assert<
    Value<
      typeof createForkPermissionSchema,
      lifecycle.ScopedPermission<'create-fork'>
    >
  >,
  Assert<Value<typeof grantSnapshotSchema, lifecycle.GrantSnapshot>>,
  Assert<Value<typeof memberReadPathSchema, lifecycle.MemberReadPath>>,
  Assert<Value<typeof accessChangeSchema, lifecycle.AccessChange>>,
  Assert<Value<typeof deletionScopeSchema, lifecycle.DeletionScope>>,
  Assert<Value<typeof retentionPolicySchema, lifecycle.RetentionPolicy>>,
  Assert<Value<typeof retentionDisclosureSchema, RetentionDisclosure>>,
  Assert<Value<typeof deletionCleanupSchema, lifecycle.DeletionCleanup>>,
  Assert<Value<typeof tombstoneSchema, lifecycle.Tombstone>>,
  Assert<Value<typeof deletionRecordSchema, lifecycle.DeletionRecord>>,
  Assert<Value<typeof tombstoneSnapshotSchema, lifecycle.TombstoneSnapshot>>,
  Assert<
    Value<
      typeof repositoryDeletionDecisionSchema,
      lifecycle.RepositoryDeletionDecision
    >
  >,
  Assert<Value<typeof resourcePinSchema, ResourcePin>>,
  // JSON drops a key whose value is undefined, so these keys are optional.
  Assert<Value<typeof forkSourceSchema, OptionalUndefined<ForkSource>>>,
  Assert<Value<typeof forkSourceSchema.shape.selected, ForkSelection>>,
  Assert<
    Value<typeof forkDestinationSchema, OptionalUndefined<ForkDestination>>
  >,
  Assert<Value<typeof repositoryHeadSchema, RepositoryHead>>,
  Assert<Value<typeof hostHandoverSchema, FencedHostHandover>>,
  Assert<Value<typeof successionEvidenceSchema, SuccessionEvidence>>,
  Assert<
    Args<
      typeof lifecyclePolicyArgs,
      typeof lifecyclePolicy,
      ['resource', '_', '_']
    >
  >,
  Assert<
    Args<
      typeof consumeAccessChangeArgs,
      typeof consumeAccessChange,
      ['resource', 'current', 'paths', 'change']
    >
  >,
  Assert<
    Args<
      typeof archiveResourceArgs,
      typeof archiveResource,
      ['_', 'permission', '_']
    >
  >,
  Assert<
    Args<
      typeof restoreArchiveArgs,
      typeof restoreArchive,
      ['_', 'permission', '_', 'grants']
    >
  >,
  Assert<
    Args<
      typeof requestPersonalPrivacyArgs,
      typeof requestPersonalPrivacy,
      ['resource', 'subjectId']
    >
  >,
  Assert<
    Args<typeof discloseRetentionArgs, typeof discloseRetention, ['scope', '_']>
  >,
  Assert<
    Args<
      typeof deleteResourceArgs,
      typeof deleteResource,
      ['resource', 'permission', '_', 'reviewed', '_']
    >
  >,
  Assert<
    Args<
      typeof deleteRepositoryArgs,
      typeof deleteRepository,
      ['sharedDid', 'decision', '_', 'reviewed', '_']
    >
  >,
  Assert<
    Args<
      typeof canAllocateResourceArgs,
      typeof canAllocateResource,
      ['resource', '_']
    >
  >,
  Assert<
    Args<
      typeof recordCleanupArgs,
      typeof recordCleanup,
      ['_', 'scope', 'cleanup']
    >
  >,
  Assert<
    Args<
      typeof restoreCapturedResourceArgs,
      typeof restoreCapturedResource,
      ['capture', '_', '_']
    >
  >,
  Assert<
    Same<
      z.output<typeof forkResourceArgs>,
      {
        source: OptionalUndefined<ForkSource>
        destination: OptionalUndefined<ForkDestination>
        attribution: Parameters<typeof forkResource>[2]
      }
    >
  >,
  Assert<Arity<typeof forkResource, ['source', 'destination', 'attribution']>>,
  Assert<
    Args<
      typeof changeRepositoryHostArgs,
      typeof changeRepositoryHost,
      ['_', 'handover']
    >
  >,
  Assert<
    Args<
      typeof assessSuccessionArgs,
      typeof assessSuccession,
      ['original', 'destination', 'evidence']
    >
  >,
]

export type ApplicationChecks = [
  Assert<Value<typeof delegationGrantSchema, DelegationGrant>>,
  Assert<Value<typeof adoptionSchema, Adopted>>,
  Assert<Value<typeof integrationAuthoritySchema, IntegrationAuthority>>,
  Assert<
    Value<
      typeof integrationRecordSchema,
      Adopted | { kind: 'personal'; integrationId: string }
    >
  >,
  Assert<
    Value<
      typeof currentAuthorityPortResultSchema,
      ReturnType<ReadCurrentAuthority>
    >
  >,
  Assert<Value<typeof auditInputSchema, AuditInput>>,
  Assert<Value<typeof auditFactSchema, AuditFact>>,
  Assert<Value<typeof auditReadScopeSchema, AuditReadScope>>,
  Assert<Args<typeof createAuditFactArgs, typeof createAuditFact, ['input']>>,
  // The seam refuses a request that the lane always denies.
  Assert<
    Same<
      z.output<typeof allowsDelegatedActionArgs>,
      { request: ApplicationRequest }
    >
  >,
  Assert<Arity<typeof allowsDelegatedAction, ['request', '_', '_', '_']>>,
  Assert<Args<typeof viewAuditArgs, typeof viewAudit, ['_', 'scopes']>>,
]
