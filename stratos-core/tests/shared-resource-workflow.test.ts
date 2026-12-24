import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ZodType } from 'zod'
import * as seam from '../src/shared-resource/schema.js'
import { admitSeed, stateViolations } from '../src/shared-resource/schema.js'
import {
  startWorkflow,
  workflowOperations,
  type Environment,
  type WorkflowOperationName,
  type WorkflowState,
} from '../src/shared-resource/workflow.js'
import type { AuditFact } from '../src/shared-resource/applications/audit.js'

type Field =
  | {
      readonly type: 'id' | 'text' | 'version' | 'instant' | 'flag'
      readonly sample: unknown
      readonly optional?: boolean
    }
  | {
      readonly type: 'closed'
      readonly sample: unknown
      readonly values: readonly unknown[]
      readonly optional?: boolean
    }
  | {
      readonly type: 'list'
      readonly element: Field
      readonly exactlyOne?: boolean
      readonly optional?: boolean
    }
  | { readonly type: 'empty-list'; readonly optional?: boolean }
  | {
      readonly type: 'object'
      readonly fields: Readonly<Record<string, Field>>
      readonly strict?: boolean
      readonly dropped?: readonly string[]
      readonly optional?: boolean
    }

const id = (sample: string): Field => ({ type: 'id', sample })
const text = (sample: string): Field => ({ type: 'text', sample })
const version = (sample: number): Field => ({ type: 'version', sample })
const instant = (sample: number): Field => ({ type: 'instant', sample })
const flag = (sample: boolean): Field => ({ type: 'flag', sample })
const oneOf = (...values: [unknown, ...unknown[]]): Field => ({
  type: 'closed',
  sample: values[0],
  values,
})
const list = (element: Field): Field => ({ type: 'list', element })
const emptyList: Field = { type: 'empty-list' }
const object = (fields: Record<string, Field>) =>
  ({ type: 'object', fields }) as const
const strictObject = (fields: Record<string, Field>) =>
  ({ type: 'object', fields, strict: true }) as const
const optional = (field: Field): Field => ({ ...field, optional: true })

function sampleOf(field: Field): unknown {
  switch (field.type) {
    case 'object':
      return Object.fromEntries(
        Object.entries(field.fields).map(([key, child]) => [
          key,
          sampleOf(child),
        ]),
      )
    case 'list':
      return [sampleOf(field.element)]
    case 'empty-list':
      return []
    default:
      return field.sample
  }
}

interface Case {
  readonly label: string
  readonly value: unknown
  /** The parsed value. Absent means the schema must refuse. */
  readonly parsed?: { readonly value: unknown }
}

const rejects = (label: string, value: unknown): Case => ({ label, value })
const accepts = (label: string, value: unknown, parsed = value): Case => ({
  label,
  value,
  parsed: { value: parsed },
})

const UNSAFE_INTEGER = Number.MAX_SAFE_INTEGER + 1

function leafCases(
  field: Exclude<Field, { type: 'object' | 'list' | 'empty-list' }>,
): Case[] {
  switch (field.type) {
    case 'id':
      return [rejects('empty', ''), rejects('number', 7)]
    case 'text':
      return [accepts('empty', ''), rejects('number', 7)]
    case 'version':
      return [
        rejects('string', '1'),
        rejects('zero', 0),
        rejects('negative', -1),
        rejects('fraction', 1.5),
        rejects('unsafe', UNSAFE_INTEGER),
        accepts('one', 1),
        accepts('largest', Number.MAX_SAFE_INTEGER),
      ]
    case 'instant':
      return [
        rejects('string', '1'),
        rejects('fraction', 1.5),
        rejects('unsafe', UNSAFE_INTEGER),
        accepts('zero', 0),
        accepts('negative', -1),
      ]
    case 'flag':
      return [
        rejects('string', 'yes'),
        accepts('true', true),
        accepts('false', false),
      ]
    case 'closed':
      return [
        rejects('unknown value', 'unknown-value'),
        rejects('number', 7),
        ...field.values.map((value) => accepts(String(value), value)),
      ]
  }
}

function listCases(field: Extract<Field, { type: 'list' }>): Case[] {
  const element = sampleOf(field.element)
  const count = field.exactlyOne ? rejects : accepts
  return [
    rejects('not a list', {}),
    rejects('wrong element', [7]),
    rejects('sparse', new Array(1)),
    count('no element', []),
    count('two elements', [element, element]),
    ...casesOf(field.element).map((child): Case => ({
      label: `0 ${child.label}`,
      value: [child.value],
      parsed: child.parsed && { value: [child.parsed.value] },
    })),
  ]
}

function objectCases(field: Extract<Field, { type: 'object' }>): Case[] {
  const sample = sampleOf(field) as Record<string, unknown>
  const without = (key: string) =>
    Object.fromEntries(Object.entries(sample).filter(([name]) => name !== key))
  const extras = ['unexpected', ...(field.dropped ?? [])].map((key) => {
    const value = { ...sample, [key]: 'extra' }
    return field.strict
      ? rejects(`extra ${key}`, value)
      : accepts(`extra ${key}`, value, sample)
  })
  return [
    rejects('not an object', 'x'),
    ...extras,
    ...Object.entries(field.fields).flatMap(([key, child]) => [
      child.optional
        ? accepts(`missing ${key}`, without(key))
        : rejects(`missing ${key}`, without(key)),
      ...casesOf(child).map((nested): Case => ({
        label: `${key}.${nested.label}`,
        value: { ...sample, [key]: nested.value },
        parsed: nested.parsed && {
          value: { ...sample, [key]: nested.parsed.value },
        },
      })),
    ]),
  ]
}

function casesOf(field: Field): Case[] {
  switch (field.type) {
    case 'object':
      return objectCases(field)
    case 'list':
      return listCases(field)
    case 'empty-list':
      return [
        rejects('not a list', {}),
        rejects('an element', [{}]),
        rejects('sparse', new Array(1)),
      ]
    default:
      return leafCases(field)
  }
}

const mars = 'at:space/did:plc:bebop/zone.stratos.space.feed/mars'
const venus = 'at:space/did:plc:bebop/zone.stratos.space.feed/venus'
const marsPost = `${mars}/did:plc:spike/zone.stratos.feed.post/swordfish`

const resource = object({
  sharedDid: id('did:plc:bebop'),
  resourceId: id('bounty-board'),
})
const revision = object({ token: id('session-1'), ordinal: version(2) })
const placement = object({ spaceUri: id(mars), placementUri: id(marsPost) })
const grant = object({ grantId: id('crew'), generation: version(3) })
const confirmedFields = { resource, revision, placement, grant }
const confirmed = object(confirmedFields)
const reference = object({ resource, revision })
const audienceGrant = object({ placement, grant })
const lifecycleFields = {
  serving: oneOf('eligible', 'withheld'),
  editing: oneOf('open', 'frozen'),
  publication: oneOf('open', 'frozen'),
}
const lifecycle = object(lifecycleFields)
const boundLifecycle = object({ ...lifecycleFields, resource })

const human = object({
  kind: oneOf('human'),
  did: id('did:plc:spike'),
  subjectId: id('spike'),
})
const application = object({
  kind: oneOf('application'),
  appId: id('ein-app'),
})
const service = object({
  kind: oneOf('service'),
  did: id('did:web:bebop.example'),
})
const delegatedAttribution = object({
  representedDid: id('did:plc:bebop'),
  actor: application,
  issuerDid: id('did:plc:jet'),
})
const directAttribution = object({
  representedDid: id('did:plc:bebop'),
  actor: human,
})

const attachment = object({
  reference: id('poster'),
  content: text('wanted'),
  preview: optional(text('thumbnail')),
})
const candidate = object({
  ...confirmedFields,
  body: text('See you, space cowboy'),
  attachments: list(attachment),
})
const publicationFacts = object({
  accepted: list(reference),
  confirmed: list(confirmed),
})
const exactReadFields = { readerDid: id('did:plc:faye'), reference }
const attachmentRead = object({
  ...exactReadFields,
  attachmentReference: id('poster'),
})

const groupId = id('crew')
const role = oneOf('reader', 'contributor', 'publisher', 'manager')
const scopedRoleFields = { spaceUri: id(mars), role }
const scopedRole = object(scopedRoleFields)
const profile = object({
  groupId,
  name: text('Bebop crew'),
  listed: flag(true),
  membershipVisibility: oneOf('private', 'public'),
  meaningVersion: version(2),
})
const membership = object({
  groupId,
  member: human,
  roles: list(scopedRole),
  publicOptIn: flag(false),
})
const offerFields = {
  invitationId: id('invite-faye'),
  recipientDid: id('did:plc:faye'),
  groupId,
  permissions: list(scopedRole),
  expiresAtMs: instant(2_000),
}
const preview = object({
  invitationId: id('invite-faye'),
  inviterDid: id('did:plc:spike'),
  recipientDid: id('did:plc:faye'),
  groupId,
  groupName: text('Bebop crew'),
  meaningVersion: version(2),
  expiresAtMs: instant(2_000),
  permissions: list(object({ ...scopedRoleFields, grants: list(grant) })),
})
const accessAction = oneOf('read', 'contribute', 'publish', 'expand-audience')
const membershipTarget = object({ groupId, actor: human })
const recipientFields = {
  recipient: human,
  invitationId: id('invite-faye'),
  nowMs: instant(1_000),
}

const entitlementFields = {
  grant,
  spaceUri: id(mars),
  roles: list(role),
}
const directEntitlement = object({
  ...entitlementFields,
  kind: oneOf('direct'),
  grantee: human,
})
const groupEntitlement = object({
  ...entitlementFields,
  kind: oneOf('group'),
  groupId,
})

const repository = object({
  sharedDid: id('did:plc:bebop'),
  repositoryDid: id('did:plc:logbook'),
})
const targetedAction = object({
  kind: oneOf('appoint-keeper', 'remove-keeper', 'transfer-stewardship'),
  targetDid: id('did:plc:jet'),
})
const deleteAction = object({ kind: oneOf('delete-repository') })
const intentFields = {
  proposalId: id('proposal-1'),
  repository,
  governanceVersion: version(2),
  action: targetedAction,
}
const intent = object(intentFields)
const keeperProposal = object({
  intent,
  expiresAtMs: instant(2_000),
  proposer: human,
  approver: optional(human),
  acceptance: optional(human),
  status: oneOf('pending', 'cancelled', 'executed'),
})
const mandate = object({
  mandateId: id('mandate-1'),
  keeper: human,
  operatorAssistance: oneOf('enabled', 'disabled'),
})
const governanceFields = {
  repository,
  governanceVersion: version(1),
  phase: oneOf('initial-bootstrap', 'ordinary'),
  maxProposalLifetimeMs: version(60_000),
  directKeepers: list(human),
  proposals: list(keeperProposal),
  recoveryMandates: list(mandate),
}
const recoveryReason = oneOf('access-lost', 'identity-compromised')
const recoveryMethod = oneOf('designated', 'operator-assisted')
const recoveryRequest = object({
  operationId: id('restore-1'),
  repository,
  targetDid: id('did:plc:jet'),
  reason: optional(recoveryReason),
})
const evidence = object({
  kind: recoveryMethod,
  mandateId: id('mandate-1'),
  repository,
  governanceVersion: version(2),
  targetDid: id('did:plc:jet'),
  presenter: human,
})
const restoredFields = {
  kind: oneOf('keeper-restored'),
  operationId: id('restore-1'),
  repository,
}
const actorCall = { intent, actor: human, nowMs: instant(1_000) }

const editAuthorityFields = { resource, attribution: delegatedAttribution }
const editAuthority = object(editAuthorityFields)
const review = object({
  ...editAuthorityFields,
  audienceVersion: version(2),
  reviewed: list(audienceGrant),
})
const editDecisions = object({
  authority: optional(editAuthority),
  lifecycle: optional(boundLifecycle),
  review: optional(review),
})
const placementAuthority = object({
  resource,
  placement,
  operation: oneOf('share', 'unshare', 'view-status'),
})
const draft = object({
  expectedHead: revision,
  audienceVersion: version(2),
  token: id('session-2'),
  content: text('Bang'),
})
const acceptedRevision = object({ revision, content: text('Bang') })
const editEvent = object({
  resource,
  revision,
  attribution: delegatedAttribution,
})
const deliveryStatus = oneOf('pending', 'successful', 'failed')
const deliveryIntent = object({ key: confirmed, status: deliveryStatus })
const publicationState = object({
  resource,
  audienceVersion: version(2),
  audience: list(audienceGrant),
  head: acceptedRevision,
  revisions: list(acceptedRevision),
  edits: list(editEvent),
  intents: list(deliveryIntent),
  confirmed: list(confirmed),
})

const resourceLifecycle = object({
  resource,
  status: oneOf('active', 'archived'),
})
const permission = (action: string) =>
  object({ resource, action: oneOf(action) })
const grantSnapshot = object({
  resource,
  audienceVersion: version(2),
  grants: list(grant),
})
const readPath = object({
  resource,
  subjectId: id('faye'),
  spaceUri: id(mars),
  entitlementId: id('entitlement-1'),
  grant,
})
const departed = object({
  kind: oneOf('member-departed'),
  withdrawnPath: readPath,
})
const revoked = object({
  kind: oneOf('grant-revoked'),
  resource,
  grant,
})
const resourceScope = object({ kind: oneOf('resource'), resource })
const repositoryScopeFields = {
  kind: oneOf('repository'),
  sharedDid: id('did:plc:bebop'),
}
const retentionPolicy = object({
  scope: resourceScope,
  version: id('policy-1'),
  obligations: list(text('Keep the ledger')),
})
const disclosed = object({
  kind: oneOf('retention-disclosed'),
  policy: retentionPolicy,
})
const cleanupStatus = oneOf('pending', 'failed', 'complete', 'retained')
const cleanup = object({
  placements: cleanupStatus,
  attachments: cleanupStatus,
  backups: cleanupStatus,
  foreign: cleanupStatus,
})
const repositoryTombstone = object({
  ...repositoryScopeFields,
  decisionId: id('decision-1'),
})
const deletionRecord = object({ tombstone: resourceScope, cleanup })
const tombstoneSnapshot = object({
  sharedDid: id('did:plc:bebop'),
  deletions: list(deletionRecord),
})
const repositoryDecision = object({
  kind: oneOf('executed'),
  decisionId: id('decision-1'),
  sharedDid: id('did:plc:bebop'),
  action: object({ kind: oneOf('delete-repository') }),
})
const selection = object({
  pin: reference,
  state: text('Bang'),
  attachmentIds: list(id('poster')),
})
const readableSelection = object({
  ...confirmedFields,
  attachmentIds: list(id('poster')),
  sourceAttributionVisible: flag(true),
})
const forkSource = object({
  lifecycle: resourceLifecycle,
  tombstones: optional(tombstoneSnapshot),
  selected: selection,
  confirmed: optional(confirmed),
  readable: optional(readableSelection),
  permission: optional(permission('fork')),
})
const forkDestination = object({
  resource,
  firstToken: id('fork-1'),
  reservation: optional(permission('create-fork')),
  tombstones: optional(tombstoneSnapshot),
})
const repositoryHead = object({
  sharedDid: id('did:plc:bebop'),
  writableHost: id('https://ganymede.example'),
  generation: version(1),
  pins: list(reference),
})
const handover = object({
  kind: oneOf('source-fenced-destination-ready'),
  sharedDid: id('did:plc:bebop'),
  sourceHost: id('https://ganymede.example'),
  sourceGeneration: version(1),
  destinationHost: id('https://europa.example'),
})
const successionFields = { original: reference, destination: resource }
const acceptance = (action: string) =>
  object({
    kind: oneOf('executed'),
    sharedDid: id('did:plc:bebop'),
    action: object({ ...successionFields, kind: oneOf(action) }),
  })
const successionEvidence = object({
  sourceAcceptance: optional(acceptance('accept-source-succession')),
  destinationAcceptance: optional(acceptance('accept-destination-succession')),
  grantReview: optional(object(successionFields)),
  verifiedPrivateContinuity: optional(object(successionFields)),
})

const delegatedAction = oneOf('edit', 'publish')
const validityFields = {
  startsAtMs: instant(0),
  expiresAtMs: instant(2_000),
  revoked: flag(false),
}
const scopeFields = {
  representedDid: id('did:plc:bebop'),
  resource,
  collection: id('zone.stratos.feed.post'),
  spaceUris: list(id(mars)),
  action: delegatedAction,
}
const delegationGrant = object({
  ...validityFields,
  grant,
  issuerDid: id('did:plc:jet'),
  appId: id('ein-app'),
  integrationId: id('integration-1'),
  scope: optional(
    object(
      Object.fromEntries(
        Object.entries(scopeFields).map(([key, field]) => [
          key,
          optional(field),
        ]),
      ),
    ),
  ),
})
const adoption = object({
  ...validityFields,
  kind: oneOf('adopted'),
  integrationId: id('integration-1'),
  organizationDid: id('did:plc:issp'),
  appId: id('ein-app'),
  grant,
})
const personal = object({ kind: oneOf('personal') })
const delegatedRequest = object({
  ...scopeFields,
  actor: application,
  grant,
  issuerDid: id('did:plc:jet'),
  nowMs: instant(1_000),
})
const operationId = id('operation-1')
const auditContext = {
  representedDid: id('did:plc:bebop'),
  actor: application,
  issuerDid: id('did:plc:jet'),
  operationId,
}
const auditOutcomes: Record<string, Record<string, Field>> = {
  edit: { resource, revision },
  publication: {
    ...confirmedFields,
    attempt: version(1),
    result: oneOf('confirmed', 'failed', 'withheld'),
  },
  'grant-change': {
    resource,
    spaceUri: id(mars),
    grant,
    result: oneOf('added', 'removed'),
  },
  'keeper-approval': { result: oneOf('recorded', 'denied') },
  recovery: {
    reason: oneOf('keeper-unavailable', 'quorum-unavailable'),
    result: oneOf('approved', 'denied'),
  },
  'repository-lifecycle': {
    transition: oneOf('depart', 'delete'),
    result: oneOf('applied', 'denied'),
  },
  'resource-lifecycle': {
    resource,
    transition: oneOf('archive', 'restore', 'delete', 'fork'),
    result: oneOf('applied', 'denied'),
  },
}
const auditFor = (operation: string, context: Record<string, Field>) =>
  object({
    ...context,
    operation: oneOf(operation),
    ...auditOutcomes[operation],
  })
const minimizedHuman = object({
  kind: oneOf('human', 'service'),
  did: id('did:plc:spike'),
})
const directAuditContext = {
  representedDid: id('did:plc:bebop'),
  actor: human,
  operationId,
}
const personalRecord = object({
  kind: oneOf('personal'),
  integrationId: id('integration-2'),
})
const forkHolder = object({ holder: human, resource })
const keeperScope = object({
  representedDid: id('did:plc:bebop'),
  kind: oneOf('keeper'),
})
const spaceScope = object({
  representedDid: id('did:plc:bebop'),
  kind: oneOf('space-manager'),
  spaceUri: id(mars),
})
const resourceManagerScope = object({
  representedDid: id('did:plc:bebop'),
  kind: oneOf('resource-manager'),
  resource,
})

const seedGovernance = object({
  ...governanceFields,
  phase: oneOf('initial-bootstrap'),
  directKeepers: { type: 'list', element: human, exactlyOne: true },
  proposals: emptyList,
})
const seedResource = strictObject({
  resource,
  head: acceptedRevision,
  attachments: list(attachment),
})
const seedForkDestination = strictObject({ resource })
const seedFields = strictObject({
  groups: list(profile),
  memberships: list(membership),
  governance: list(seedGovernance),
  resources: list(seedResource),
  forkDestinations: list(seedForkDestination),
  lifecycles: list(resourceLifecycle),
  tombstones: list(
    object({
      sharedDid: id('did:plc:bebop'),
      deletions: emptyList,
    }),
  ),
  repositoryHeads: list(repositoryHead),
  retentionPolicies: list(retentionPolicy),
  delegationGrants: list(delegationGrant),
  integrations: list(adoption),
  forkPermissions: list(forkHolder),
  forkReservations: list(forkHolder),
  initialSharers: list(forkHolder),
})

type Row = [name: keyof typeof seam, field: Field, variant?: string]

const rows: Row[] = [
  ['actorSchema', human, 'human'],
  ['actorSchema', application, 'application'],
  ['actorSchema', service, 'service'],
  ['instantSchema', instant(1_000)],
  ['humanActorSchema', human],
  ['serviceActorSchema', service],
  ['resourceKeySchema', resource],
  ['revisionSchema', revision],
  ['placementSchema', placement],
  ['grantSchema', grant],
  ['confirmedPublicationSchema', confirmed],
  ['audienceVersionSchema', version(2)],
  ['attributionSchema', delegatedAttribution, 'delegated'],
  ['attributionSchema', directAttribution, 'human'],
  [
    'attributionSchema',
    object({ representedDid: id('did:plc:bebop'), actor: service }),
    'service',
  ],
  ['lifecycleSchema', lifecycle],
  ['revisionReferenceSchema', reference],
  ['audienceGrantSchema', audienceGrant],
  ['attachmentSchema', attachment],
  ['contentCandidateSchema', candidate],
  ['publicationFactsSchema', publicationFacts],
  ['lifecyclePortResultSchema', lifecycle],
  ['currentGrantsPortResultSchema', list(audienceGrant)],
  ['candidatesPortResultSchema', list(candidate)],
  ['buildPublicationViewArgs', object({ facts: publicationFacts })],
  [
    'resolveConfirmedPublicationsArgs',
    object({ resource, facts: publicationFacts }),
  ],
  ['readExactRevisionArgs', object(exactReadFields)],
  [
    'readLatestRevisionArgs',
    object({ readerDid: id('did:plc:faye'), resource }),
  ],
  ['readAttachmentArgs', attachmentRead],
  ['readPreviewArgs', attachmentRead],
  [
    'readLinkedRevisionArgs',
    object({ readerDid: id('did:plc:faye'), target: reference }),
  ],
  ['entitlementDecisionSchema', directEntitlement, 'direct'],
  ['entitlementDecisionSchema', groupEntitlement, 'group'],
  ['withdrawalDecisionSchema', flag(true)],
  ['notificationDecisionSchema', flag(true)],
  ['addEntitlementArgs', object({ reference: grant })],
  ['withdrawEntitlementArgs', object({ reference: grant })],
  ['findMembershipArgs', membershipTarget],
  ['findGroupArgs', object({ groupId })],
  [
    'currentAccessPathsArgs',
    object({ actor: human, spaceUri: id(mars), action: accessAction }),
  ],
  [
    'canManageMembershipArgs',
    object({ actor: human, groupId, spaceUri: id(mars) }),
  ],
  [
    'grantablePathsArgs',
    object({ actor: human, groupId, permission: scopedRole }),
  ],
  ['leaveGroupArgs', membershipTarget],
  [
    'changeMembershipRolesArgs',
    object({
      manager: human,
      groupId,
      member: human,
      spaceUri: id(mars),
      roles: list(role),
    }),
  ],
  ['viewGroupArgs', object({ viewer: human, groupId })],
  [
    'issueInvitationArgs',
    object({
      inviter: human,
      offer: object(offerFields),
      nowMs: instant(1_000),
    }),
  ],
  [
    'revokeInvitationArgs',
    object({ manager: human, invitationId: id('invite-faye') }),
  ],
  ['previewInvitationArgs', object(recipientFields)],
  ['acceptInvitationArgs', object({ ...recipientFields, reviewed: preview })],
  ['repositoryScopeSchema', repository],
  ['criticalActionSchema', targetedAction, 'targeted'],
  ['criticalActionSchema', deleteAction, 'delete'],
  ['proposalIntentSchema', intent],
  ['keeperProposalSchema', keeperProposal],
  ['recoveryMandateSchema', mandate],
  ['keeperGovernanceSchema', object(governanceFields)],
  ['recoveryRequestSchema', recoveryRequest],
  ['recoveryEvidenceSchema', evidence],
  [
    'governanceEventSchema',
    object({
      kind: oneOf(
        'governance-proposed',
        'governance-approved',
        'appointment-accepted',
        'governance-cancelled',
      ),
      intent,
    }),
  ],
  [
    'governanceDecisionSchema',
    object({ kind: oneOf('governance-executed'), intent }),
  ],
  [
    'keeperRestorationSchema',
    object({
      audit: object({
        ...restoredFields,
        method: recoveryMethod,
        reason: recoveryReason,
      }),
      notification: object({
        ...restoredFields,
        recipientDid: id('did:plc:jet'),
      }),
    }),
  ],
  ['proposeArgs', object({ ...actorCall, expiresAtMs: instant(2_000) })],
  ['approveArgs', { ...object(actorCall), dropped: ['expiresAtMs'] }],
  ['acceptAppointmentArgs', object(actorCall)],
  ['cancelArgs', object(actorCall)],
  [
    'executeArgs',
    {
      ...object({ intent, nowMs: instant(1_000) }),
      dropped: ['actor', 'expiresAtMs'],
    },
  ],
  [
    'restoreKeeperArgs',
    object({
      request: recoveryRequest,
      actor: human,
      evidence: optional(evidence),
    }),
  ],
  ['boundLifecycleSchema', boundLifecycle],
  ['editAuthoritySchema', editAuthority],
  ['audienceReviewSchema', review],
  ['editDecisionsSchema', editDecisions],
  ['placementAuthoritySchema', placementAuthority],
  ['editDraftSchema', draft],
  ['acceptedRevisionSchema', acceptedRevision],
  ['editEventSchema', editEvent],
  ['deliveryKeySchema', confirmed],
  ['deliveryStatusSchema', deliveryStatus],
  ['deliveryIntentSchema', deliveryIntent],
  ['publicationStateSchema', publicationState],
  ['startPublicationArgs', object({ resource, head: acceptedRevision })],
  ['saveEditArgs', object({ draft, decisions: editDecisions })],
  [
    'sharePlacementArgs',
    object({
      audience: audienceGrant,
      authority: optional(placementAuthority),
      lifecycle: optional(boundLifecycle),
    }),
  ],
  [
    'unsharePlacementArgs',
    {
      ...object({
        audience: audienceGrant,
        authority: optional(placementAuthority),
      }),
      dropped: ['lifecycle'],
    },
  ],
  [
    'checkDeliveryArgs',
    object({ key: confirmed, lifecycle: optional(boundLifecycle) }),
  ],
  [
    'recordDeliveryArgs',
    object({
      key: confirmed,
      lifecycle: optional(boundLifecycle),
      outcome: oneOf('successful', 'failed'),
    }),
  ],
  [
    'viewPlacementStatusArgs',
    object({ placement, authority: optional(placementAuthority) }),
  ],
  ['resourceLifecycleSchema', resourceLifecycle],
  ['archivePermissionSchema', permission('manage-archive')],
  ['deletePermissionSchema', permission('delete-resource')],
  ['forkPermissionSchema', permission('fork')],
  ['createForkPermissionSchema', permission('create-fork')],
  ['grantSnapshotSchema', grantSnapshot],
  ['memberReadPathSchema', readPath],
  ['accessChangeSchema', departed, 'departed'],
  ['accessChangeSchema', revoked, 'revoked'],
  ['deletionScopeSchema', resourceScope, 'resource'],
  ['deletionScopeSchema', object(repositoryScopeFields), 'repository'],
  ['retentionPolicySchema', retentionPolicy],
  [
    'retentionDisclosureSchema',
    object({ kind: oneOf('retention-unavailable') }),
    'unavailable',
  ],
  ['retentionDisclosureSchema', disclosed, 'disclosed'],
  ['deletionCleanupSchema', cleanup],
  ['tombstoneSchema', resourceScope, 'resource'],
  ['tombstoneSchema', repositoryTombstone, 'repository'],
  ['deletionRecordSchema', deletionRecord],
  ['tombstoneSnapshotSchema', tombstoneSnapshot],
  ['repositoryDeletionDecisionSchema', repositoryDecision],
  ['resourcePinSchema', reference],
  ['forkSourceSchema', forkSource],
  ['forkDestinationSchema', forkDestination],
  ['repositoryHeadSchema', repositoryHead],
  ['hostHandoverSchema', handover],
  ['successionEvidenceSchema', successionEvidence],
  ['lifecyclePolicyArgs', object({ resource })],
  [
    'consumeAccessChangeArgs',
    object({
      resource,
      current: optional(grantSnapshot),
      paths: list(readPath),
      change: departed,
    }),
  ],
  [
    'archiveResourceArgs',
    object({ permission: optional(permission('manage-archive')) }),
  ],
  [
    'restoreArchiveArgs',
    object({
      permission: optional(permission('manage-archive')),
      grants: optional(grantSnapshot),
    }),
  ],
  ['requestPersonalPrivacyArgs', object({ resource, subjectId: id('faye') })],
  ['discloseRetentionArgs', object({ scope: resourceScope })],
  [
    'deleteResourceArgs',
    object({
      resource,
      permission: optional(permission('delete-resource')),
      reviewed: optional(disclosed),
    }),
  ],
  [
    'deleteRepositoryArgs',
    object({
      sharedDid: id('did:plc:bebop'),
      decision: optional(repositoryDecision),
      reviewed: optional(disclosed),
    }),
  ],
  ['canAllocateResourceArgs', object({ resource })],
  ['recordCleanupArgs', object({ scope: resourceScope, cleanup })],
  ['restoreCapturedResourceArgs', object({ capture: resourceLifecycle })],
  [
    'forkResourceArgs',
    object({
      source: forkSource,
      destination: forkDestination,
      attribution: oneOf('private', 'public'),
    }),
  ],
  ['changeRepositoryHostArgs', object({ handover: optional(handover) })],
  [
    'assessSuccessionArgs',
    object({ ...successionFields, evidence: successionEvidence }),
  ],
  ['delegationGrantSchema', delegationGrant],
  ['integrationAuthoritySchema', personal, 'personal'],
  ['integrationAuthoritySchema', adoption, 'adopted'],
  ['delegatedActionRequestSchema', delegatedRequest],
  ['currentAuthorityPortResultSchema', flag(true)],
  ...Object.keys(auditOutcomes).flatMap((operation): Row[] => [
    [
      'auditInputSchema',
      auditFor(operation, auditContext),
      `delegated ${operation}`,
    ],
    [
      'auditInputSchema',
      auditFor(operation, directAuditContext),
      `direct ${operation}`,
    ],
    [
      'auditFactSchema',
      auditFor(operation, auditContext),
      `delegated ${operation}`,
    ],
    [
      'auditFactSchema',
      auditFor(operation, { ...directAuditContext, actor: minimizedHuman }),
      `direct ${operation}`,
    ],
  ]),
  ['auditReadScopeSchema', keeperScope, 'keeper'],
  ['auditReadScopeSchema', spaceScope, 'space manager'],
  ['auditReadScopeSchema', resourceManagerScope, 'resource manager'],
  ['createAuditFactArgs', object({ input: auditFor('edit', auditContext) })],
  ['allowsDelegatedActionArgs', object({ request: delegatedRequest })],
  ['viewAuditArgs', object({ scopes: list(keeperScope) })],
  ['integrationRecordSchema', personalRecord, 'personal'],
  ['integrationRecordSchema', adoption, 'adopted'],
  ['forkHolderSchema', forkHolder],
  ['initialSharerSchema', forkHolder],
  ['seedSchema', seedFields],
]

function schemaNamed(name: keyof typeof seam): ZodType {
  return seam[name] as ZodType
}

describe('seam schemas', () => {
  it('has a field table for every exported schema', () => {
    const exported = Object.entries(seam)
      .filter(([, value]) => typeof value === 'object')
      .map(([name]) => name)
    const covered = new Set<string>(rows.map(([name]) => name))
    expect(exported.filter((name) => !covered.has(name))).toEqual([])
  })

  describe.each(rows)('%s %#', (name, field, variant) => {
    const schema = schemaNamed(name)

    it(`keeps every declared field ${variant ?? ''}`, () => {
      const sample = sampleOf(field)
      expect(schema.safeParse(sample)).toStrictEqual({
        success: true,
        data: sample,
      })
    })

    it('refuses and drops by field', () => {
      const failures = casesOf(field).flatMap(({ label, value, parsed }) => {
        const result = schema.safeParse(value)
        if (!parsed) return result.success ? [`accepted ${label}`] : []
        if (!result.success) return [`refused ${label}`]
        expect(result.data, label).toStrictEqual(parsed.value)
        return []
      })
      expect(failures).toEqual([])
    })
  })

  it.each([
    ['lifecyclePortResultSchema'],
    ['currentAuthorityPortResultSchema'],
    ['entitlementDecisionSchema'],
    ['withdrawalDecisionSchema'],
  ] as const)('lets the %s port supply no decision', (name) => {
    expect(schemaNamed(name).safeParse(undefined).success).toBe(true)
  })

  it('requires a notification decision', () => {
    const result = seam.notificationDecisionSchema.safeParse(undefined)
    expect(result.success).toBe(false)
  })

  describe('placement refinement', () => {
    const message = 'spaceUri must be the space of placementUri'

    it('accepts a record in its own space', () => {
      const value = { spaceUri: mars, placementUri: marsPost }
      expect(seam.placementSchema.safeParse(value).success).toBe(true)
    })

    it.each([
      ['another space', { spaceUri: venus, placementUri: marsPost }],
      ['a space URI as placement', { spaceUri: mars, placementUri: mars }],
      [
        'a legacy spelling',
        {
          spaceUri: mars,
          placementUri: 'at://did:plc:bebop/space/zone.stratos.space.feed/mars', // legacy
        },
      ],
      ['two invalid URIs', { spaceUri: 'mars', placementUri: 'post' }],
    ])('refuses %s', (_label, value) => {
      const result = seam.placementSchema.safeParse(value)
      expect(result.error?.issues.map((issue) => issue.message)).toEqual([
        message,
      ])
    })

    it('applies inside a lane argument', () => {
      const key = sampleOf(confirmed) as object
      const foreign = { spaceUri: venus, placementUri: marsPost }
      expect(seam.checkDeliveryArgs.safeParse({ key }).success).toBe(true)
      expect(
        seam.checkDeliveryArgs.safeParse({
          key: { ...key, placement: foreign },
        }).success,
      ).toBe(false)
    })
  })

  describe('issuer refinement', () => {
    const representedDid = 'did:plc:bebop'
    const issuerDid = 'did:plc:jet'

    it.each([
      ['application', application, true],
      ['human', human, false],
      ['service', service, false],
    ])('requires an issuer only for %s', (_label, actor, delegated) => {
      const bare = { representedDid, actor: sampleOf(actor) }
      const issued = { ...bare, issuerDid }
      for (const schema of [seam.attributionSchema, seam.auditInputSchema]) {
        const extra = { operationId: 'op', operation: 'keeper-approval' }
        const complete = (value: object) => ({
          ...value,
          ...extra,
          result: 'recorded',
        })
        expect(schema.safeParse(complete(bare)).success).toBe(!delegated)
        expect(schema.safeParse(complete(issued)).success).toBe(delegated)
      }
    })

    it('keeps an explicit undefined issuer on a direct action', () => {
      const value = {
        representedDid,
        actor: sampleOf(human),
        issuerDid: undefined,
      }
      expect(seam.attributionSchema.safeParse(value).data).toStrictEqual(value)
    })

    it('refuses an issuer on a direct audit fact', () => {
      const fact = sampleOf(
        auditFor('edit', { ...directAuditContext, actor: minimizedHuman }),
      ) as object
      expect(seam.auditFactSchema.safeParse(fact).success).toBe(true)
      expect(
        seam.auditFactSchema.safeParse({ ...fact, issuerDid }).success,
      ).toBe(false)
    })
  })

  it('minimizes the actor of an audit fact', () => {
    const fact = sampleOf(auditFor('edit', directAuditContext))
    expect(seam.auditFactSchema.safeParse(fact).data?.actor).toStrictEqual({
      kind: 'human',
      did: 'did:plc:spike',
    })
  })

  describe('represented DID precondition', () => {
    const message = 'representedDid must be the resource sharedDid'
    const resourced = [
      'edit',
      'publication',
      'grant-change',
      'resource-lifecycle',
    ]

    it.each(
      resourced.flatMap((operation) => [
        ['auditInputSchema', operation] as const,
        ['auditFactSchema', operation] as const,
      ]),
    )('%s refuses a foreign resource for %s', (name, operation) => {
      const fact = sampleOf(auditFor(operation, auditContext)) as object
      const schema = schemaNamed(name)
      expect(schema.safeParse(fact).success).toBe(true)
      const result = schema.safeParse({
        ...fact,
        representedDid: 'did:plc:vicious',
      })
      expect(result.error?.issues.map((issue) => issue.message)).toEqual([
        message,
      ])
    })

    it.each(['keeper-approval', 'recovery', 'repository-lifecycle'])(
      'accepts any represented DID for %s',
      (operation) => {
        const fact = sampleOf(auditFor(operation, auditContext)) as object
        const value = { ...fact, representedDid: 'did:plc:vicious' }
        expect(seam.auditInputSchema.safeParse(value).success).toBe(true)
      },
    )
  })

  describe('edit authority refinement', () => {
    const message = 'representedDid must be the resource sharedDid'
    const authority = sampleOf(editAuthority) as {
      attribution: object
    }
    const foreign = {
      ...authority,
      attribution: {
        ...authority.attribution,
        representedDid: 'did:plc:vicious',
      },
    }

    it('accepts an editor who represents the resource DID', () => {
      expect(seam.editAuthoritySchema.safeParse(authority).success).toBe(true)
    })

    it('refuses an editor who represents another DID', () => {
      const result = seam.editAuthoritySchema.safeParse(foreign)
      expect(result.error?.issues.map((issue) => issue.message)).toEqual([
        message,
      ])
    })

    it('applies inside the arguments of saveEdit', () => {
      const call = (value: object) =>
        seam.saveEditArgs.safeParse({
          draft: sampleOf(draft),
          decisions: { authority: value },
        }).success
      expect(call(authority)).toBe(true)
      expect(call(foreign)).toBe(false)
    })
  })

  it('refuses a delegated request from a person', () => {
    const request = sampleOf(delegatedRequest) as object
    const value = { ...request, actor: sampleOf(human) }
    expect(seam.delegatedActionRequestSchema.safeParse(value).success).toBe(
      false,
    )
  })
})

const spike = { kind: 'human', did: 'did:plc:spike', subjectId: 'spike' }
const jet = { kind: 'human', did: 'did:plc:jet', subjectId: 'jet' }
const board = { sharedDid: 'did:plc:bebop', resourceId: 'bounty-board' }
const log = { sharedDid: 'did:plc:bebop', resourceId: 'ship-log' }
const sequel = { sharedDid: 'did:plc:bebop', resourceId: 'sequel' }
const crew = {
  groupId: 'crew',
  name: 'Bebop crew',
  listed: true,
  membershipVisibility: 'private',
  meaningVersion: 1,
}
const spikeMembership = {
  groupId: 'crew',
  member: spike,
  roles: [{ spaceUri: mars, role: 'manager' }],
  publicOptIn: true,
}
const governance = {
  repository: {
    sharedDid: 'did:plc:bebop',
    repositoryDid: 'did:plc:logbook',
  },
  governanceVersion: 1,
  phase: 'initial-bootstrap',
  maxProposalLifetimeMs: 60_000,
  directKeepers: [spike],
  proposals: [] as unknown[],
  recoveryMandates: [
    { mandateId: 'mandate-1', keeper: jet, operatorAssistance: 'enabled' },
  ],
}
const boardSeed = {
  resource: board,
  head: { revision: { token: 'session-1', ordinal: 1 }, content: 'Bang' },
  attachments: [{ reference: 'poster', content: 'wanted' }],
}
const boardLifecycle = { resource: board, status: 'active' }
const snapshot = { sharedDid: 'did:plc:bebop', deletions: [] as unknown[] }
const sequelLifecycle = { resource: sequel, status: 'active' }
const head = {
  sharedDid: 'did:plc:bebop',
  writableHost: 'https://ganymede.example',
  generation: 1,
  pins: [{ resource: board, revision: { token: 'session-1', ordinal: 1 } }],
}
const personalAuthority = {
  kind: 'personal',
  integrationId: 'integration-2',
}
const forkPermission = { holder: spike, resource: board }
const forkReservation = { holder: spike, resource: sequel }
const boardPolicy = {
  scope: { kind: 'resource', resource: board },
  version: 'policy-1',
  obligations: ['Keep the ledger'],
}
const repositoryPolicy = {
  ...boardPolicy,
  scope: { kind: 'repository', sharedDid: 'did:plc:bebop' },
}
const delegation = {
  grant: { grantId: 'ein', generation: 1 },
  issuerDid: 'did:plc:jet',
  appId: 'ein-app',
  integrationId: 'integration-1',
  startsAtMs: 0,
  expiresAtMs: 2_000,
  revoked: false,
}
const adopted = {
  kind: 'adopted',
  integrationId: 'integration-1',
  organizationDid: 'did:plc:issp',
  appId: 'ein-app',
  grant: { grantId: 'ein', generation: 1 },
  startsAtMs: 0,
  expiresAtMs: 2_000,
  revoked: false,
}
const seed = {
  groups: [crew],
  memberships: [spikeMembership],
  governance: [governance],
  resources: [boardSeed],
  forkDestinations: [{ resource: sequel }],
  lifecycles: [boardLifecycle, sequelLifecycle],
  tombstones: [snapshot],
  repositoryHeads: [head],
  retentionPolicies: [boardPolicy],
  delegationGrants: [delegation],
  integrations: [adopted],
  forkPermissions: [forkPermission],
  forkReservations: [forkReservation],
  initialSharers: [forkPermission, forkReservation],
}

function expectRefused(input: unknown, reason: string): void {
  const before = structuredClone(input)
  expect(() => admitSeed(input)).not.toThrow()
  expect(admitSeed(input)).toStrictEqual({ kind: 'refused', reason })
  expect(input).toStrictEqual(before)
}

describe('seed admission', () => {
  it('admits a whole seed', () => {
    expect(admitSeed(seed)).toStrictEqual({ kind: 'admitted', seed })
  })

  it.each([
    ['a seeded resource', forkPermission],
    ['a reserved fork destination', forkReservation],
  ])('admits an initial sharer of %s', (_label, row) => {
    const value = { ...seed, initialSharers: [row] }
    expect(admitSeed(value)).toStrictEqual({ kind: 'admitted', seed: value })
  })

  it('admits an empty seed', () => {
    const empty = Object.fromEntries(Object.keys(seed).map((key) => [key, []]))
    expect(admitSeed(empty)).toStrictEqual({ kind: 'admitted', seed: empty })
  })

  it('admits rows that share only part of an identity', () => {
    const foreignBoard = { ...board, sharedDid: 'did:plc:redtail' }
    const foreignSequel = { ...sequel, sharedDid: 'did:plc:redtail' }
    const elsewhere = ['did:plc:redtail', 'did:plc:hammerhead']
    const jetPair = { holder: jet, resource: board }
    const otherSubject = {
      holder: { ...spike, subjectId: 'vicious' },
      resource: board,
    }
    const otherResource = { holder: spike, resource: log }
    const wider = {
      groups: [crew, { ...crew, groupId: 'syndicate' }],
      memberships: [
        spikeMembership,
        { ...spikeMembership, groupId: 'syndicate' },
        { ...spikeMembership, member: jet },
        { ...spikeMembership, member: { ...spike, did: 'did:plc:julia' } },
      ],
      governance: [
        {
          ...governance,
          recoveryMandates: [
            ...governance.recoveryMandates,
            { ...governance.recoveryMandates[0], mandateId: 'mandate-2' },
          ],
        },
        {
          ...governance,
          repository: {
            ...governance.repository,
            sharedDid: 'did:plc:redtail',
          },
        },
      ],
      resources: [
        {
          ...boardSeed,
          attachments: [
            ...boardSeed.attachments,
            { reference: 'map', content: 'wanted' },
          ],
        },
        // The same attachment reference in another head.
        { ...boardSeed, resource: log },
        { ...boardSeed, resource: foreignBoard },
      ],
      forkDestinations: [{ resource: sequel }, { resource: foreignSequel }],
      lifecycles: [
        boardLifecycle,
        sequelLifecycle,
        { ...boardLifecycle, resource: log },
        { ...boardLifecycle, resource: foreignBoard },
        { ...sequelLifecycle, resource: foreignSequel },
      ],
      // The last DID holds no resource yet.
      tombstones: [
        snapshot,
        ...elsewhere.map((sharedDid) => ({ ...snapshot, sharedDid })),
      ],
      repositoryHeads: [
        // Two resources at equal revisions are two pins.
        {
          ...head,
          pins: [...head.pins, { ...head.pins[0], resource: log }],
        },
        {
          ...head,
          sharedDid: 'did:plc:redtail',
          pins: [{ ...head.pins[0], resource: foreignBoard }],
        },
        { ...head, sharedDid: 'did:plc:hammerhead', pins: [] },
      ],
      retentionPolicies: [
        boardPolicy,
        { ...boardPolicy, scope: { kind: 'resource', resource: log } },
        repositoryPolicy,
        {
          ...repositoryPolicy,
          scope: { kind: 'repository', sharedDid: 'did:plc:redtail' },
        },
      ],
      delegationGrants: [
        delegation,
        { ...delegation, grant: { grantId: 'ein', generation: 2 } },
        {
          ...delegation,
          grant: { grantId: 'ed', generation: 1 },
          integrationId: 'integration-2',
        },
      ],
      integrations: [
        adopted,
        personalAuthority,
        { ...adopted, integrationId: 'integration-3' },
        { ...personalAuthority, integrationId: 'integration-4' },
      ],
      // One resource takes two DIDs, and one DID takes two resources.
      initialSharers: [
        forkPermission,
        jetPair,
        otherResource,
        forkReservation,
        { holder: jet, resource: foreignSequel },
      ],
      forkPermissions: [
        forkPermission,
        jetPair,
        otherSubject,
        { holder: { ...spike, did: 'did:plc:julia' }, resource: board },
        otherResource,
      ],
      forkReservations: [
        forkReservation,
        { holder: jet, resource: sequel },
        { ...otherSubject, resource: sequel },
        { holder: { ...spike, did: 'did:plc:julia' }, resource: sequel },
        { holder: spike, resource: foreignSequel },
      ],
    }
    expect(admitSeed(wider)).toStrictEqual({ kind: 'admitted', seed: wider })
  })

  // A copy that differs outside the identity is still the same identity.
  it.each([
    [
      'group profile',
      'duplicate-group-profile',
      { groups: [crew, { ...crew, name: 'Other' }] },
    ],
    [
      'membership',
      'duplicate-membership',
      {
        memberships: [
          spikeMembership,
          { ...spikeMembership, publicOptIn: false },
        ],
      },
    ],
    [
      'group member DID',
      'duplicate-group-member-did',
      {
        memberships: [
          spikeMembership,
          { ...spikeMembership, member: { ...spike, subjectId: 'vicious' } },
        ],
      },
    ],
    [
      'shared DID in governance',
      'duplicate-shared-did-governance',
      {
        governance: [
          governance,
          {
            ...governance,
            repository: {
              ...governance.repository,
              repositoryDid: 'did:plc:archive',
            },
          },
        ],
      },
    ],
    [
      'governance state',
      'duplicate-governance',
      {
        governance: [governance, { ...governance, governanceVersion: 2 }],
      },
    ],
    [
      'recovery mandate',
      'duplicate-recovery-mandate',
      {
        governance: [
          {
            ...governance,
            recoveryMandates: [
              ...governance.recoveryMandates,
              { ...governance.recoveryMandates[0], keeper: spike },
            ],
          },
        ],
      },
    ],
    [
      'publication head',
      'duplicate-resource',
      { resources: [boardSeed, { ...boardSeed, attachments: [] }] },
    ],
    [
      'resource and fork destination',
      'duplicate-resource',
      { forkDestinations: [{ resource: board }] },
    ],
    [
      'fork destination',
      'duplicate-resource',
      { forkDestinations: [{ resource: sequel }, { resource: sequel }] },
    ],
    [
      'attachment reference',
      'duplicate-attachment',
      {
        resources: [
          {
            ...boardSeed,
            attachments: [
              ...boardSeed.attachments,
              { reference: 'poster', content: 'reward' },
            ],
          },
        ],
      },
    ],
    [
      'repository head',
      'duplicate-repository-head',
      { repositoryHeads: [head, { ...head, generation: 2 }] },
    ],
    [
      'lifecycle',
      'duplicate-lifecycle',
      {
        lifecycles: [boardLifecycle, { ...boardLifecycle, status: 'archived' }],
      },
    ],
    [
      'tombstone snapshot',
      'duplicate-tombstone-snapshot',
      { tombstones: [snapshot, snapshot] },
    ],
    [
      'resource retention policy',
      'duplicate-retention-policy',
      {
        retentionPolicies: [
          boardPolicy,
          { ...boardPolicy, version: 'policy-2' },
        ],
      },
    ],
    [
      'repository retention policy',
      'duplicate-retention-policy',
      {
        retentionPolicies: [
          repositoryPolicy,
          { ...repositoryPolicy, version: 'policy-2' },
        ],
      },
    ],
    [
      'delegation grant',
      'duplicate-delegation-grant',
      { delegationGrants: [delegation, { ...delegation, appId: 'other' }] },
    ],
    [
      'adoption',
      'duplicate-integration-authority',
      {
        integrations: [
          adopted,
          { ...adopted, grant: { grantId: 'ein', generation: 2 } },
        ],
      },
    ],
    [
      'personal authority',
      'duplicate-integration-authority',
      { integrations: [adopted, personalAuthority, personalAuthority] },
    ],
    [
      'authority of either kind',
      'duplicate-integration-authority',
      {
        integrations: [
          adopted,
          { ...personalAuthority, integrationId: 'integration-1' },
        ],
      },
    ],
    [
      'fork permission',
      'duplicate-fork-permission',
      { forkPermissions: [forkPermission, forkPermission] },
    ],
    [
      'fork reservation',
      'duplicate-fork-reservation',
      { forkReservations: [forkReservation, forkReservation] },
    ],
    [
      'initial sharer',
      'duplicate-initial-sharer',
      {
        initialSharers: [
          forkPermission,
          {
            ...forkPermission,
            holder: { ...spike, subjectId: 'vicious' },
          },
        ],
      },
    ],
  ])('refuses a duplicate %s', (_label, reason, change) => {
    expectRefused({ ...seed, ...change }, reason)
  })

  // These identities belong to facts that a seed holds none of, or one of.
  const entitlement = {
    kind: 'direct',
    grantee: spike,
    grant: { grantId: 'spike', generation: 1 },
    spaceUri: mars,
    roles: ['reader'],
  }
  const invitation = {
    invitationId: 'invite-faye',
    recipientDid: 'did:plc:faye',
    groupId: 'crew',
    permissions: [{ spaceUri: mars, role: 'reader' }],
    expiresAtMs: 2_000,
    inviter: spike,
    status: 'pending',
  }
  const proposal = {
    intent: {
      proposalId: 'proposal-1',
      repository: governance.repository,
      governanceVersion: 1,
      action: { kind: 'appoint-keeper', targetDid: jet.did },
    },
    expiresAtMs: 2_000,
    proposer: spike,
    status: 'pending',
  }
  const deletion = {
    tombstone: { kind: 'resource', resource: board },
    cleanup: {
      placements: 'pending',
      attachments: 'pending',
      backups: 'pending',
      foreign: 'pending',
    },
  }
  const audience = {
    placement: { spaceUri: mars, placementUri: marsPost },
    grant: { grantId: 'crew', generation: 1 },
  }
  const withGovernance = (change: object) => ({
    governance: [{ ...governance, ...change }],
  })
  const withResource = (change: object) => ({
    resources: [{ ...boardSeed, ...change }],
  })

  it.each([
    ['a duplicate entitlement', { activeGrants: [entitlement, entitlement] }],
    ['a pending invitation', { invitations: [invitation] }],
    ['a duplicate invitation', { invitations: [invitation, invitation] }],
    [
      'a duplicate direct keeper',
      withGovernance({ directKeepers: [spike, spike] }),
    ],
    ['a second direct keeper', withGovernance({ directKeepers: [spike, jet] })],
    ['no direct keeper', withGovernance({ directKeepers: [] })],
    ['an ordinary phase', withGovernance({ phase: 'ordinary' })],
    ['a pending proposal', withGovernance({ proposals: [proposal] })],
    [
      'a duplicate proposal',
      withGovernance({ proposals: [proposal, proposal] }),
    ],
    ['a publication state', { publications: [] }],
    [
      'a duplicate audience placement',
      withResource({ audience: [audience, audience] }),
    ],
    [
      'a duplicate revision token',
      withResource({ revisions: [boardSeed.head, boardSeed.head] }),
    ],
    [
      'a duplicate revision ordinal',
      withResource({
        revisions: [
          boardSeed.head,
          { revision: { token: 'session-2', ordinal: 1 }, content: '' },
        ],
      }),
    ],
    ['a confirmed publication', withResource({ confirmed: [] })],
    [
      'a head on a fork destination',
      { forkDestinations: [{ resource: sequel, head: boardSeed.head }] },
    ],
    [
      'a deletion record',
      { tombstones: [{ ...snapshot, deletions: [deletion] }] },
    ],
    [
      'a duplicate deletion record',
      { tombstones: [{ ...snapshot, deletions: [deletion, deletion] }] },
    ],
    ['an audit fact', { auditFacts: [] }],
  ])('refuses %s', (_label, change) => {
    expectRefused({ ...seed, ...change }, 'invalid-seed')
  })

  const foreignSequel = { ...sequel, sharedDid: 'did:plc:redtail' }
  const foreignDestination = {
    forkDestinations: [{ resource: sequel }, { resource: foreignSequel }],
    lifecycles: [
      boardLifecycle,
      sequelLifecycle,
      { ...sequelLifecycle, resource: foreignSequel },
    ],
  }
  const redtailSnapshot = { ...snapshot, sharedDid: 'did:plc:redtail' }
  const redtailHead = { ...head, sharedDid: 'did:plc:redtail', pins: [] }
  const pin = head.pins[0]
  const pinned = (...pins: object[]) => ({
    repositoryHeads: [{ ...head, pins }],
  })
  const unlisted = { ...board, resourceId: 'unlisted' }

  it.each([
    [
      'a resource without a lifecycle',
      'resource-without-lifecycle',
      { resources: [boardSeed, { ...boardSeed, resource: log }] },
    ],
    [
      'a fork destination without a lifecycle',
      'resource-without-lifecycle',
      { lifecycles: [boardLifecycle] },
    ],
    [
      'a lifecycle without a resource',
      'lifecycle-without-resource',
      {
        lifecycles: [
          boardLifecycle,
          sequelLifecycle,
          { ...boardLifecycle, resource: log },
        ],
      },
    ],
    [
      'a resource without a tombstone snapshot',
      'resource-without-tombstone-snapshot',
      { tombstones: [redtailSnapshot] },
    ],
    [
      'a fork destination without a tombstone snapshot',
      'resource-without-tombstone-snapshot',
      { ...foreignDestination, repositoryHeads: [head, redtailHead] },
    ],
    [
      'a resource without a repository head',
      'resource-without-repository-head',
      { repositoryHeads: [redtailHead] },
    ],
    [
      'a fork destination without a repository head',
      'resource-without-repository-head',
      { ...foreignDestination, tombstones: [snapshot, redtailSnapshot] },
    ],
    [
      'a delegation grant without an integration authority',
      'delegation-without-integration-authority',
      {
        delegationGrants: [
          delegation,
          {
            ...delegation,
            grant: { grantId: 'ed', generation: 1 },
            integrationId: 'integration-9',
          },
        ],
      },
    ],
    ['a pin listed twice', 'duplicate-repository-pin', pinned(pin, pin)],
    [
      'a pin at another ordinal',
      'repository-pin-without-seeded-head',
      pinned(pin, { ...pin, revision: { ...pin.revision, ordinal: 2 } }),
    ],
    [
      'a pin at another token',
      'repository-pin-without-seeded-head',
      pinned({ ...pin, revision: { ...pin.revision, token: 'session-2' } }),
    ],
    [
      'a pin of an unlisted resource',
      'repository-pin-without-seeded-head',
      pinned({ ...pin, resource: unlisted }),
    ],
    [
      'a pin of a fork destination',
      'repository-pin-without-seeded-head',
      pinned({ ...pin, resource: sequel }),
    ],
    [
      'a pin under another shared DID',
      'repository-pin-without-seeded-head',
      { repositoryHeads: [head, { ...head, sharedDid: 'did:plc:redtail' }] },
    ],
    [
      'a fork permission for a fork destination',
      'fork-permission-without-resource',
      { forkPermissions: [forkPermission, { holder: jet, resource: sequel }] },
    ],
    [
      'a fork permission for an unlisted resource',
      'fork-permission-without-resource',
      { forkPermissions: [{ holder: spike, resource: unlisted }] },
    ],
    [
      'a fork reservation for a seeded resource',
      'fork-reservation-without-destination',
      { forkReservations: [forkReservation, { holder: jet, resource: board }] },
    ],
    [
      'a fork reservation for an unlisted key',
      'fork-reservation-without-destination',
      { forkReservations: [{ holder: spike, resource: unlisted }] },
    ],
    [
      'an initial sharer of neither a resource nor a destination',
      'initial-sharer-without-resource',
      {
        initialSharers: [forkPermission, { holder: jet, resource: unlisted }],
      },
    ],
  ])('refuses %s', (_label, reason, change) => {
    expectRefused({ ...seed, ...change }, reason)
  })

  it.each([
    ['a malformed row', { ...seed, groups: [{ ...crew, meaningVersion: 0 }] }],
    [
      'a malformed head',
      {
        ...seed,
        ...withResource({
          head: { revision: { token: 'a', ordinal: 0 }, content: '' },
        }),
      },
    ],
    ['a missing collection', { ...seed, memberships: undefined }],
    [
      'a malformed repository head',
      { ...seed, repositoryHeads: [{ ...head, generation: 0 }] },
    ],
    [
      'a malformed fork destination',
      { ...seed, forkDestinations: [{ resource: { sharedDid: 'x' } }] },
    ],
    [
      'a personal authority without an integration ID',
      { ...seed, integrations: [adopted, { kind: 'personal' }] },
    ],
    [
      'a fork permission without a subject',
      {
        ...seed,
        forkPermissions: [
          { holder: { kind: 'human', did: spike.did }, resource: board },
        ],
      },
    ],
    [
      'a fork reservation without a resource',
      { ...seed, forkReservations: [{ holder: spike }] },
    ],
    ['no seed', undefined],
    ['null', null],
    ['text', 'seed'],
    ['a list', [seed]],
  ])('refuses %s', (_label, input) => {
    expectRefused(input, 'invalid-seed')
  })

  it('names the exactly-one-keeper rule', () => {
    const result = seam.seedSchema.safeParse({
      ...seed,
      ...withGovernance({ directKeepers: [] }),
    })
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'A seed names exactly one direct keeper',
    ])
  })
})

const nerv = 'did:plc:nerv'
const logbook = { sharedDid: nerv, repositoryDid: 'did:plc:logbook' }
const spaceOf = (name: string) =>
  `at:space/${nerv}/zone.stratos.space.feed/${name}`
const workshop = spaceOf('workshop')
const planning = spaceOf('planning')
const placementIn = (spaceUri: string, rkey = 'handbook') => ({
  spaceUri,
  placementUri: `${spaceUri}/${nerv}/zone.stratos.feed.post/${rkey}`,
})
const inWorkshop = placementIn(workshop)
const inPlanning = placementIn(planning)
const handbook = { sharedDid: nerv, resourceId: 'handbook' }
const report = { sharedDid: nerv, resourceId: 'report' }
const rebuild = { sharedDid: nerv, resourceId: 'rebuild' }
const geofront = { sharedDid: 'did:plc:seele', resourceId: 'successor' }
const original = { token: 'handbook-1', ordinal: 1 }
const originalPin = { resource: handbook, revision: original }

const person = (name: string) =>
  ({ kind: 'human', did: `did:plc:${name}`, subjectId: name }) as const
const misato = person('misato')
const misatoSecond = {
  kind: 'human',
  did: 'did:plc:misato-second',
  subjectId: 'misato',
} as const
const ritsuko = person('ritsuko')
const rei = person('rei')
const asuka = person('asuka')
const shinji = person('shinji')
const kensuke = person('kensuke')
const maya = person('maya')
const toji = person('toji')
const magi = { kind: 'application', appId: 'magi' } as const
const melchior = { kind: 'application', appId: 'melchior' } as const
const dummyPlug = { kind: 'service', did: 'did:web:backup.example' } as const

const allRoles = ['reader', 'contributor', 'publisher', 'manager']
const memberOf = (
  member: object,
  roles: readonly [string, readonly string[]][],
) => ({
  groupId: 'pilots',
  member,
  roles: roles.flatMap(([spaceUri, names]) =>
    names.map((role) => ({ spaceUri, role })),
  ),
  publicOptIn: false,
})
const entitlements: Record<string, object> = {
  'g-workshop': {
    kind: 'group',
    groupId: 'pilots',
    grant: { grantId: 'g-workshop', generation: 1 },
    spaceUri: workshop,
    roles: allRoles,
  },
  'g-planning': {
    kind: 'group',
    groupId: 'pilots',
    grant: { grantId: 'g-planning', generation: 1 },
    spaceUri: planning,
    roles: allRoles,
  },
  'g-extra': {
    kind: 'group',
    groupId: 'pilots',
    grant: { grantId: 'g-extra', generation: 1 },
    spaceUri: workshop,
    roles: ['reader', 'contributor', 'manager'],
  },
  'd-toji': {
    kind: 'direct',
    grantee: toji,
    grant: { grantId: 'd-toji', generation: 1 },
    spaceUri: workshop,
    roles: ['reader', 'publisher'],
  },
}
const delegationFor = (
  grantId: string,
  action: 'edit' | 'publish',
  integrationId: string,
  issuerDid: string,
) => ({
  grant: { grantId, generation: 1 },
  issuerDid,
  appId: integrationId === 'adopted' ? 'melchior' : 'magi',
  integrationId,
  startsAtMs: 0,
  expiresAtMs: 10_000,
  revoked: false,
  scope: {
    representedDid: nerv,
    resource: handbook,
    collection: 'zone.stratos.feed.post',
    spaceUris: [workshop, planning],
    action,
  },
})
const magiEdit = { grantId: 'magi-edit', generation: 1 }
const magiPublish = { grantId: 'magi-publish', generation: 1 }
const adoptedEdit = { grantId: 'melchior-edit', generation: 1 }

const headOf = (token: string, content: string) => ({
  revision: { token, ordinal: 1 },
  content,
})
const kaji = person('kaji')
const lifecycleFor = (key: object) => ({ resource: key, status: 'active' })
const policyFor = (scope: object) => ({
  scope,
  version: 'retention-1',
  obligations: ['Keep the audit ledger'],
})

const nervSeed = {
  groups: [
    {
      groupId: 'pilots',
      name: 'Pilots',
      listed: true,
      membershipVisibility: 'private',
      meaningVersion: 1,
    },
    {
      groupId: 'bridge',
      name: 'Bridge crew',
      listed: false,
      membershipVisibility: 'private',
      meaningVersion: 1,
    },
  ],
  memberships: [
    memberOf(rei, [
      [workshop, allRoles],
      [planning, allRoles],
    ]),
    memberOf(maya, [[workshop, ['publisher', 'contributor']]]),
    memberOf(kensuke, [[workshop, ['reader']]]),
    memberOf(shinji, [[planning, ['reader']]]),
  ],
  governance: [
    {
      repository: logbook,
      governanceVersion: 1,
      phase: 'initial-bootstrap',
      maxProposalLifetimeMs: 5_000,
      directKeepers: [misato],
      proposals: [],
      recoveryMandates: [
        {
          mandateId: 'second-did',
          keeper: misatoSecond,
          operatorAssistance: 'enabled',
        },
        {
          mandateId: 'ritsuko',
          keeper: ritsuko,
          operatorAssistance: 'disabled',
        },
      ],
    },
  ],
  resources: [
    {
      resource: handbook,
      head: headOf('handbook-1', 'Entry plug checklist'),
      attachments: [
        { reference: 'diagram', content: 'full', preview: 'thumbnail' },
      ],
    },
    {
      resource: report,
      head: headOf('report-1', 'Entry plug checklist'),
      attachments: [],
    },
    {
      resource: geofront,
      head: headOf('successor-1', 'Successor text'),
      attachments: [],
    },
  ],
  forkDestinations: [{ resource: rebuild }],
  lifecycles: [handbook, report, geofront, rebuild].map(lifecycleFor),
  tombstones: [nerv, 'did:plc:seele'].map((sharedDid) => ({
    sharedDid,
    deletions: [],
  })),
  repositoryHeads: [
    {
      sharedDid: nerv,
      writableHost: 'https://tokyo3.example',
      generation: 1,
      pins: [originalPin],
    },
    {
      sharedDid: 'did:plc:seele',
      writableHost: 'https://berlin.example',
      generation: 1,
      pins: [],
    },
  ],
  retentionPolicies: [
    policyFor({ kind: 'resource', resource: handbook }),
    policyFor({ kind: 'repository', sharedDid: nerv }),
  ],
  delegationGrants: [
    delegationFor('magi-edit', 'edit', 'personal', rei.did),
    delegationFor('magi-publish', 'publish', 'personal', rei.did),
    delegationFor('melchior-edit', 'edit', 'adopted', 'did:plc:kaji'),
  ],
  integrations: [
    { kind: 'personal', integrationId: 'personal' },
    {
      kind: 'adopted',
      integrationId: 'adopted',
      organizationDid: nerv,
      appId: 'melchior',
      grant: adoptedEdit,
      startsAtMs: 0,
      expiresAtMs: 10_000,
      revoked: false,
    },
  ],
  forkPermissions: [{ holder: kensuke, resource: handbook }],
  forkReservations: [{ holder: kensuke, resource: rebuild }],
  initialSharers: [
    ...[handbook, report, geofront, rebuild].map((resource) => ({
      holder: rei,
      resource,
    })),
    { holder: maya, resource: handbook },
  ],
}

const berlin = {
  sharedDid: 'did:plc:seele',
  repositoryDid: 'did:plc:archive',
}
/** A second governed shared DID, with its own keeper. */
const twoRepositories = {
  ...nervSeed,
  governance: [
    ...nervSeed.governance,
    {
      repository: berlin,
      governanceVersion: 1,
      phase: 'initial-bootstrap',
      maxProposalLifetimeMs: 5_000,
      directKeepers: [kaji],
      proposals: [],
      recoveryMandates: [
        { mandateId: 'keel', keeper: toji, operatorAssistance: 'disabled' },
      ],
    },
  ],
}

/** Toji alone issues the application delegations. */
const tojiDelegations = {
  ...nervSeed,
  delegationGrants: [
    delegationFor('magi-edit', 'edit', 'personal', toji.did),
    delegationFor('magi-publish', 'publish', 'personal', toji.did),
  ],
}

interface World {
  nowMs: unknown
  outcome: unknown
  evidence: unknown
  handover: unknown
  grant: (actor: HumanLike, reference: { grantId: string }) => unknown
  withdrawal: (actor: HumanLike) => unknown
  asked: unknown[]
}
interface HumanLike {
  did: string
}

function newWorld(): World {
  return {
    nowMs: 1_000,
    outcome: 'successful',
    evidence: undefined,
    handover: undefined,
    grant: (actor, reference) =>
      actor.did === rei.did ? entitlements[reference.grantId] : undefined,
    withdrawal: (actor) => actor.did === rei.did,
    asked: [],
  }
}

function environmentOf(world: World): Environment {
  return {
    readNowMs: () => world.nowMs,
    authorizeSpaceGrant: (actor, reference) => {
      world.asked.push(['grant', actor.did, reference.grantId])
      return world.grant(actor, reference)
    },
    authorizeGrantWithdrawal: (actor, entitlement) => {
      world.asked.push(['withdraw', actor.did, entitlement.grant.grantId])
      return world.withdrawal(actor)
    },
    attemptDelivery: (key) => {
      world.asked.push(['deliver', key.revision.token])
      return world.outcome
    },
    verifyRecovery: () => world.evidence,
    readHostHandover: () => world.handover,
  }
}

type Name = WorkflowOperationName

let operationCounter = 0
const nextOperation = () => `op-${++operationCounter}`

/** One authority and the environment around it. */
class Authority {
  readonly world = newWorld()
  state: WorkflowState

  constructor(seedValue: unknown = nervSeed) {
    const started = startWorkflow(seedValue, environmentOf(this.world))
    if (started.kind !== 'started') throw new Error(started.reason)
    this.state = started.state
  }

  fork(): Authority {
    const copy = new Authority()
    Object.assign(copy.world, this.world)
    copy.state = { ...this.state, environment: environmentOf(copy.world) }
    return copy
  }

  /** Run an operation that must be accepted. */
  run(name: Name, actor: unknown, request: object): unknown {
    const outcome = workflowOperations[name](this.state, actor, request)
    if (outcome.kind !== 'accepted')
      throw new Error(`${name} was refused: ${outcome.reason}`)
    expect(stateViolations(laneStatesOf(outcome.state))).toEqual([])
    this.state = outcome.state
    return outcome.value
  }

  /** Run an operation that must be refused with the identical state. */
  refuse(name: Name, actor: unknown, request: object, reason: string): void {
    const before = this.state
    const outcome = workflowOperations[name](before, actor, request)
    expect(outcome, name).toMatchObject({ kind: 'refused', reason })
    expect(outcome.state, name).toBe(before)
  }

  act(name: Name, actor: unknown, request: object = {}): unknown {
    return this.run(name, actor, {
      operationId: nextOperation(),
      ...request,
    })
  }

  publication(resource: object = handbook) {
    return this.state.publications.find(
      (entry) => JSON.stringify(entry.resource) === JSON.stringify(resource),
    )!
  }

  head(resource: object = handbook) {
    return this.publication(resource).head.revision
  }

  grantSpaces(...grantIds: string[]): this {
    for (const grantId of grantIds)
      this.act('grantSpaceAccess', rei, {
        reference: { grantId, generation: 1 },
      })
    return this
  }

  share(placement: object, resource: object = handbook): unknown {
    return this.act('sharePlacement', rei, { resource, placement })
  }

  /** The delivery key of one revision on the active grant of a placement. */
  key(
    placement: typeof inWorkshop,
    revision: object = this.head(),
    resource: object = handbook,
  ) {
    const active = this.publication(resource).audience.find(
      (entry) => entry.placement.spaceUri === placement.spaceUri,
    )!
    return { resource, revision, ...active }
  }

  deliver(placement: typeof inWorkshop, resource: object = handbook): unknown {
    return this.run('deliverPublication', rei, {
      key: this.key(placement, this.head(resource), resource),
    })
  }

  review(
    actor: unknown = rei,
    delegation?: object,
    resource: object = handbook,
  ): unknown {
    return this.run('reviewAudience', actor, { resource, delegation })
  }

  draft(token: string, content: string, resource: object = handbook) {
    const publication = this.publication(resource)
    return {
      resource,
      expectedHead: publication.head.revision,
      audienceVersion: publication.audienceVersion,
      token,
      content,
    }
  }

  edit(token: string, content: string, actor: unknown = rei): unknown {
    this.review(actor)
    return this.act('saveEdit', actor, this.draft(token, content))
  }

  latest(actor: unknown, resource: object = handbook): unknown {
    const outcome = workflowOperations.readLatest(this.state, actor, {
      resource,
    })
    expect(outcome.state).toBe(this.state)
    return outcome.kind === 'accepted' ? outcome.value : outcome.reason
  }

  exact(actor: unknown, revision: object, resource: object = handbook) {
    const outcome = workflowOperations.readRevision(this.state, actor, {
      reference: { resource, revision },
    })
    return outcome.kind === 'accepted' ? outcome.value : outcome.reason
  }

  facts(operation: string) {
    return this.state.auditFacts.filter((fact) => fact.operation === operation)
  }
}

function laneStatesOf(state: WorkflowState) {
  return { ...state, ...state.seed, ...laneRows(state) }
}

function laneRows(state: WorkflowState) {
  const {
    access,
    governance,
    publications,
    lifecycles,
    tombstones,
    repositoryHeads,
    auditFacts,
  } = state
  return {
    access,
    governance,
    publications,
    lifecycles,
    tombstones,
    repositoryHeads,
    auditFacts,
  }
}

/** Both placements are shared and hold the seeded head. */
function published(seedValue: unknown = nervSeed): Authority {
  const authority = new Authority(seedValue).grantSpaces(
    'g-workshop',
    'g-planning',
  )
  authority.share(inWorkshop)
  authority.share(inPlanning)
  authority.deliver(inWorkshop)
  authority.deliver(inPlanning)
  return authority
}

describe('workflow', () => {
  it('starts only from an admitted seed', () => {
    const environment = environmentOf(newWorld())
    expect(startWorkflow({}, environment)).toStrictEqual({
      kind: 'refused',
      reason: 'invalid-seed',
    })
    const started = startWorkflow(nervSeed, environment)
    expect(started).toMatchObject({
      kind: 'started',
      state: {
        access: { groups: { activeGrants: [] }, invitations: [] },
        auditFacts: [],
        records: { operationIds: [], audienceGrantCount: 0 },
      },
    })
    const state = new Authority().state
    expect(state.publications.map(({ resource }) => resource)).toEqual([
      handbook,
      report,
      geofront,
    ])
    expect(state.publications[0]).toMatchObject({
      audience: [],
      confirmed: [],
    })
    expect(state.access.groups.memberships).toHaveLength(4)
    expect(stateViolations(laneStatesOf(state))).toEqual([])
  })

  it.each(Object.keys(workflowOperations) as Name[])(
    '%s refuses a value that is not a request',
    (name) => {
      const authority = published()
      authority.refuse(name, rei, undefined as never, 'invalid-request')
      authority.refuse(name, undefined, {}, 'invalid-request')
    },
  )

  it('refuses every operation when the clock supplies no instant', () => {
    const authority = published()
    authority.world.nowMs = 'noon'
    authority.refuse('readAudit', rei, {}, 'invalid-request')
    authority.refuse(
      'readLatest',
      rei,
      { resource: handbook },
      'invalid-request',
    )
  })

  describe('space grants', () => {
    it('passes the actor and the reference to the space authority', () => {
      const authority = new Authority()
      const value = authority.act('grantSpaceAccess', rei, {
        operationId: 'grant-1',
        reference: { grantId: 'g-workshop', generation: 1 },
      })
      expect(authority.world.asked).toEqual([['grant', rei.did, 'g-workshop']])
      expect(value).toStrictEqual({
        actor: rei,
        operationId: 'grant-1',
        reference: { grantId: 'g-workshop', generation: 1 },
        spaceUri: workshop,
        result: 'added',
      })
      expect(authority.state.access.groups.activeGrants).toEqual([
        entitlements['g-workshop'],
      ])
      expect(authority.state.records.spaceGrantChanges).toEqual([value])
      expect(authority.state.records.operationIds).toEqual(['grant-1'])
      expect(authority.state.auditFacts).toEqual([])
    })

    it.each([
      ['no decision', () => undefined],
      ['a malformed decision', () => ({ kind: 'group' })],
    ])('refuses on %s', (_label, grant) => {
      const authority = new Authority()
      authority.world.grant = grant
      const request = {
        operationId: 'grant-1',
        reference: { grantId: 'g-workshop', generation: 1 },
      }
      authority.refuse(
        'grantSpaceAccess',
        rei,
        request,
        grant() ? 'invalid-request' : 'denied',
      )
    })

    it('refuses a decision for another reference and a second grant', () => {
      const authority = new Authority().grantSpaces('g-workshop')
      authority.refuse(
        'grantSpaceAccess',
        rei,
        {
          operationId: 'again',
          reference: { grantId: 'g-workshop', generation: 1 },
        },
        'denied',
      )
      authority.world.grant = () => entitlements['g-planning']
      authority.refuse(
        'grantSpaceAccess',
        rei,
        {
          operationId: 'other',
          reference: { grantId: 'g-extra', generation: 1 },
        },
        'denied',
      )
    })

    it('records one audit fact for each affected resource', () => {
      const authority = new Authority().grantSpaces('g-workshop')
      authority.share(inWorkshop)
      authority.share(placementIn(workshop, 'report'), report)
      authority.act('grantSpaceAccess', rei, {
        operationId: 'extra',
        reference: { grantId: 'g-extra', generation: 1 },
      })
      const fact = (resource: object, result: string, id: string) => ({
        actor: { kind: 'human', did: rei.did },
        representedDid: nerv,
        operationId: id,
        operation: 'grant-change',
        resource,
        spaceUri: workshop,
        grant: { grantId: 'g-extra', generation: 1 },
        result,
      })
      expect(
        authority.state.auditFacts.filter(
          (entry) => entry.operationId === 'extra',
        ),
      ).toStrictEqual([
        fact(handbook, 'added', 'extra'),
        fact(report, 'added', 'extra'),
      ])
      const removed = authority.act('withdrawSpaceAccess', rei, {
        operationId: 'gone',
        reference: { grantId: 'g-extra', generation: 1 },
      })
      expect(removed).toMatchObject({ result: 'removed', spaceUri: workshop })
      expect(
        authority.state.auditFacts.filter(
          (entry) => entry.operationId === 'gone',
        ),
      ).toStrictEqual([
        fact(handbook, 'removed', 'gone'),
        fact(report, 'removed', 'gone'),
      ])
      expect(authority.state.access.groups.activeGrants).toHaveLength(1)
    })

    it('refuses an application as the actor of a grant', () => {
      new Authority().refuse(
        'grantSpaceAccess',
        magi,
        {
          operationId: 'app',
          reference: { grantId: 'g-workshop', generation: 1 },
        },
        'invalid-request',
      )
    })

    it.each([
      ['a refusal', false],
      ['no decision', undefined],
      ['a malformed decision', 'yes'],
    ])('keeps a grant on %s to withdraw it', (_label, decision) => {
      const authority = new Authority().grantSpaces('g-workshop')
      authority.world.withdrawal = () => decision
      authority.refuse(
        'withdrawSpaceAccess',
        rei,
        {
          operationId: 'withdraw',
          reference: { grantId: 'g-workshop', generation: 1 },
        },
        'denied',
      )
      expect(authority.world.asked.at(-1)).toEqual([
        'withdraw',
        rei.did,
        'g-workshop',
      ])
    })

    it('refuses to withdraw a grant that is not active', () => {
      new Authority().refuse(
        'withdrawSpaceAccess',
        rei,
        {
          operationId: 'withdraw',
          reference: { grantId: 'g-workshop', generation: 1 },
        },
        'denied',
      )
    })
  })

  describe('groups', () => {
    const offer = {
      invitationId: 'invite-asuka',
      recipientDid: asuka.did,
      groupId: 'pilots',
      permissions: [{ spaceUri: workshop, role: 'reader' }],
      expiresAtMs: 2_000,
    }
    const invitation = { invitationId: 'invite-asuka' }
    const invited = () => {
      const authority = new Authority().grantSpaces('g-workshop')
      authority.run('inviteMember', rei, { offer })
      return authority
    }

    it('issues, revokes and refuses a revoked invitation', () => {
      const authority = invited()
      expect(authority.state.access.invitations).toMatchObject([
        { invitationId: 'invite-asuka', status: 'pending' },
      ])
      authority.refuse('inviteMember', rei, { offer }, 'denied')
      authority.refuse('revokeInvitation', kensuke, invitation, 'denied')
      authority.run('revokeInvitation', rei, invitation)
      authority.refuse('previewInvitation', asuka, invitation, 'denied')
    })

    it('requires the recorded preview of the same person and invitation', () => {
      const authority = invited()
      authority.run('inviteMember', rei, {
        offer: { ...offer, invitationId: 'second' },
      })
      authority.refuse('acceptInvitation', asuka, invitation, 'review-required')
      authority.run('previewInvitation', asuka, { invitationId: 'second' })
      authority.refuse('acceptInvitation', asuka, invitation, 'review-required')
      authority.run('previewInvitation', asuka, invitation)
      authority.run('previewInvitation', asuka, invitation)
      expect(authority.state.records.invitationReviews).toHaveLength(2)
      authority.refuse(
        'acceptInvitation',
        { ...asuka, subjectId: 'another' },
        invitation,
        'review-required',
      )
      const intents = authority.run('acceptInvitation', asuka, invitation)
      expect(intents).toStrictEqual([
        {
          kind: 'membership-accepted',
          groupId: 'pilots',
          recipientDid: asuka.did,
          spaceUri: workshop,
        },
      ])
      expect(authority.state.records.notices).toStrictEqual(intents)
    })

    it('refuses an expired invitation by the environment clock', () => {
      const authority = invited()
      authority.run('previewInvitation', asuka, invitation)
      authority.world.nowMs = 2_000
      authority.refuse('previewInvitation', asuka, invitation, 'denied')
      authority.refuse('acceptInvitation', asuka, invitation, 'rejected')
    })

    it('changes roles, notifies and refuses what changes nothing', () => {
      const authority = new Authority().grantSpaces('g-workshop')
      const change = {
        groupId: 'pilots',
        memberDid: kensuke.did,
        spaceUri: workshop,
        roles: ['reader', 'contributor'],
      }
      const intents = authority.run('changeMemberRoles', rei, change)
      expect(intents).toStrictEqual([
        {
          kind: 'roles-changed',
          groupId: 'pilots',
          recipientDid: kensuke.did,
          spaceUri: workshop,
        },
      ])
      expect(authority.state.records.notices).toStrictEqual(intents)
      authority.refuse('changeMemberRoles', rei, change, 'unchanged')
      // An outsider gets one answer for a member and for a stranger.
      for (const memberDid of [kensuke.did, toji.did])
        authority.refuse(
          'changeMemberRoles',
          shinji,
          { ...change, memberDid },
          'denied',
        )
      authority.refuse(
        'changeMemberRoles',
        rei,
        { ...change, memberDid: toji.did },
        'denied',
      )
      authority.refuse(
        'changeMemberRoles',
        rei,
        { ...change, groupId: 'other' },
        'denied',
      )
    })

    it('changes the membership of the named group only', () => {
      const elsewhere = {
        ...memberOf({ ...kensuke, subjectId: 'bridge-kensuke' }, []),
        groupId: 'bridge',
      }
      const authority = new Authority({
        ...nervSeed,
        memberships: [elsewhere, ...nervSeed.memberships],
      }).grantSpaces('g-workshop')
      authority.run('changeMemberRoles', rei, {
        groupId: 'pilots',
        memberDid: kensuke.did,
        spaceUri: workshop,
        roles: ['contributor'],
      })
      expect(authority.state.access.groups.memberships[0]).toStrictEqual(
        elsewhere,
      )
    })

    it('answers a departure with the membership and nothing else', () => {
      const authority = published().grantSpaces('d-toji', 'g-extra')
      for (const member of [kensuke, rei])
        expect(
          authority.run('leaveGroup', member, { groupId: 'pilots' }),
        ).toStrictEqual({ groupId: 'pilots', memberDid: member.did })
      expect(authority.state.records.remainingAccess).toStrictEqual([
        { actor: kensuke, paths: [] },
        { actor: rei, paths: [] },
      ])
      authority.refuse('leaveGroup', rei, { groupId: 'pilots' }, 'unchanged')
    })

    it('keeps a direct path when a member leaves the group', () => {
      const authority = published().grantSpaces('d-toji')
      // The report is placed in planning only. The handbook is in both.
      authority.share(placementIn(planning, 'report'), report)
      authority.deliver(
        placementIn(planning, 'report') as typeof inWorkshop,
        report,
      )
      authority.world.grant = () => ({
        ...entitlements['d-toji'],
        grantee: shinji,
        grant: { grantId: 'd-shinji', generation: 1 },
      })
      authority.grantSpaces('d-shinji')
      const audience = authority.publication().audience[0]
      expect(authority.latest(shinji, report)).toMatchObject({
        body: 'Entry plug checklist',
      })

      authority.run('leaveGroup', shinji, { groupId: 'pilots' })

      expect(authority.latest(shinji)).toMatchObject({ revision: original })
      expect(authority.latest(shinji, report)).toBe('missing')
      expect(authority.state.records.remainingAccess).toStrictEqual([
        {
          actor: shinji,
          paths: [
            {
              resource: handbook,
              subjectId: 'shinji',
              spaceUri: workshop,
              entitlementId: 'd-shinji',
              grant: audience.grant,
            },
          ],
        },
      ])
    })

    it('consumes one of two paths that share an audience grant', () => {
      const authority = published()
      authority.world.grant = () => ({
        ...entitlements['d-toji'],
        grantee: kensuke,
        grant: { grantId: 'd-kensuke', generation: 1 },
      })
      authority.grantSpaces('d-kensuke')
      const audience = authority.publication().audience[0]
      authority.run('leaveGroup', kensuke, { groupId: 'pilots' })
      expect(authority.state.records.remainingAccess[0].paths).toStrictEqual([
        {
          resource: handbook,
          subjectId: 'kensuke',
          spaceUri: workshop,
          entitlementId: 'd-kensuke',
          grant: audience.grant,
        },
      ])
    })

    it('shows only the opted-in view of a listed group', () => {
      const authority = new Authority()
      expect(
        authority.run('viewGroup', toji, { groupId: 'pilots' }),
      ).toStrictEqual({
        profile: { groupId: 'pilots', name: 'Pilots' },
        memberDids: [],
      })
      authority.refuse('viewGroup', toji, { groupId: 'unknown' }, 'missing')
    })
  })

  describe('sharing and editing', () => {
    it('allocates a new grant context for each share', () => {
      const authority = new Authority().grantSpaces('g-workshop', 'g-planning')
      expect(authority.share(inWorkshop)).toStrictEqual({
        placement: inWorkshop,
        grant: { grantId: 'audience-1', generation: 1 },
      })
      expect(authority.share(inPlanning)).toStrictEqual({
        placement: inPlanning,
        grant: { grantId: 'audience-2', generation: 1 },
      })
      authority.act('unsharePlacement', rei, {
        resource: handbook,
        placement: inWorkshop,
      })
      expect(authority.share(inWorkshop)).toStrictEqual({
        placement: inWorkshop,
        grant: { grantId: 'audience-3', generation: 2 },
      })
    })

    it('needs a current publisher or manager path to share', () => {
      const authority = new Authority().grantSpaces('g-workshop')
      const request = {
        operationId: 'share',
        resource: handbook,
        placement: inWorkshop,
      }
      authority.refuse('sharePlacement', kensuke, request, 'denied')
      authority.refuse('sharePlacement', magi, request, 'invalid-request')
      authority.refuse(
        'sharePlacement',
        rei,
        { ...request, resource: rebuild },
        'denied',
      )
      authority.refuse(
        'sharePlacement',
        rei,
        { ...request, placement: inPlanning },
        'denied',
      )
      authority.run('sharePlacement', maya, request)
      authority.refuse(
        'sharePlacement',
        maya,
        { ...request, operationId: 'twice' },
        'invalid-grant',
      )
    })

    it('needs an active placement and the same path to unshare', () => {
      const authority = published()
      const request = {
        operationId: 'unshare',
        resource: handbook,
        placement: inWorkshop,
      }
      authority.refuse('unsharePlacement', kensuke, request, 'denied')
      authority.refuse(
        'unsharePlacement',
        rei,
        { ...request, resource: report },
        'denied',
      )
      authority.refuse(
        'unsharePlacement',
        rei,
        { ...request, resource: rebuild },
        'denied',
      )
      const grant = authority.publication().audience[1].grant
      const value = authority.run('unsharePlacement', rei, request)
      expect(authority.facts('grant-change').at(-1)).toMatchObject({
        operationId: 'unshare',
        spaceUri: workshop,
        result: 'removed',
      })
      expect(value).toStrictEqual({
        resource: handbook,
        placement: inWorkshop,
      })
      expect(authority.state.records.remainingAccess).toStrictEqual([
        {
          actor: rei,
          paths: [
            {
              resource: handbook,
              subjectId: 'rei',
              spaceUri: planning,
              entitlementId: 'g-planning',
              grant,
            },
          ],
        },
      ])
    })

    it('shows delivery status only for a managed or published space', () => {
      const authority = published()
      const request = { resource: handbook, placement: inPlanning }
      expect(authority.run('viewPlacementStatus', rei, request)).toStrictEqual([
        { revision: original, status: 'successful' },
      ])
      authority.refuse('viewPlacementStatus', maya, request, 'denied')
      authority.refuse('viewPlacementStatus', shinji, request, 'denied')
      authority.refuse(
        'viewPlacementStatus',
        rei,
        { ...request, resource: report },
        'denied',
      )
      authority.refuse(
        'viewPlacementStatus',
        rei,
        { ...request, resource: rebuild },
        'denied',
      )
    })

    it('needs edit authority in every active audience space', () => {
      const authority = published()
      authority.refuse('reviewAudience', maya, { resource: handbook }, 'denied')
      authority.refuse(
        'reviewAudience',
        kensuke,
        { resource: handbook },
        'denied',
      )
      authority.refuse(
        'saveEdit',
        maya,
        { ...authority.draft('maya-1', 'x'), operationId: 'maya' },
        'denied',
      )
      expect(authority.review()).toEqual({
        resource: handbook,
        attribution: { representedDid: nerv, actor: rei },
        audienceVersion: 3,
        reviewed: authority.publication().audience,
      })
    })

    it('refuses an edit of a resource with no placement or no publication', () => {
      const authority = new Authority().grantSpaces('g-workshop')
      for (const resource of [handbook, rebuild])
        authority.refuse('reviewAudience', rei, { resource }, 'denied')
      authority.refuse(
        'saveEdit',
        rei,
        { ...authority.draft('x', 'x'), operationId: 'none' },
        'denied',
      )
    })

    it('requires a recorded review of the current audience', () => {
      const authority = published()
      const save = () => ({
        ...authority.draft('handbook-2', 'Revised'),
        operationId: 'save',
      })
      authority.refuse('saveEdit', rei, save(), 'review-required')
      authority.review()
      authority.act('unsharePlacement', rei, {
        resource: handbook,
        placement: inPlanning,
      })
      authority.refuse('saveEdit', rei, save(), 'review-required')
      authority.review()
      authority.review()
      expect(authority.state.records.audienceReviews).toHaveLength(1)
      expect(authority.run('saveEdit', rei, save())).toStrictEqual({
        token: 'handbook-2',
        ordinal: 2,
      })
    })

    it('keeps one review for each person and resource', () => {
      const authority = published()
      authority.share(placementIn(workshop, 'report'), report)
      authority.grantSpaces()
      authority.run('inviteMember', rei, {
        offer: {
          invitationId: 'asuka',
          recipientDid: asuka.did,
          groupId: 'pilots',
          permissions: [
            { spaceUri: workshop, role: 'contributor' },
            { spaceUri: planning, role: 'contributor' },
          ],
          expiresAtMs: 2_000,
        },
      })
      authority.run('previewInvitation', asuka, { invitationId: 'asuka' })
      authority.run('acceptInvitation', asuka, { invitationId: 'asuka' })
      authority.review(rei)
      authority.review(asuka)
      authority.review(rei, undefined, report)
      authority.review(magi, magiEdit)
      expect(authority.state.records.audienceReviews).toHaveLength(4)
      authority.run('saveEdit', rei, {
        ...authority.draft('handbook-2', 'Revised'),
        operationId: 'by-rei',
      })
    })

    it('keeps the review of each human, by DID and subject', () => {
      const sameDid = { ...rei, subjectId: 'rei-other' }
      const sameSubject = { ...rei, did: 'did:plc:rei-twin' }
      const authority = published()
      for (const [name, grantee] of [
        ['same-did', sameDid],
        ['same-subject', sameSubject],
      ] as const)
        for (const [spaceName, spaceUri] of [
          ['workshop', workshop],
          ['planning', planning],
        ] as const) {
          const grantId = `d-${name}-${spaceName}`
          entitlements[grantId] = {
            kind: 'direct',
            grantee,
            grant: { grantId, generation: 1 },
            spaceUri,
            roles: ['reader', 'contributor'],
          }
          authority.grantSpaces(grantId)
        }
      authority.review(rei)
      authority.review(sameDid)
      authority.review(sameSubject)
      expect(authority.state.records.audienceReviews).toHaveLength(3)
      authority.run('saveEdit', rei, {
        ...authority.draft('handbook-2', 'Revised'),
        operationId: 'by-rei',
      })
    })

    it('refuses a reused revision token', () => {
      const authority = published()
      authority.review()
      authority.refuse(
        'saveEdit',
        rei,
        { ...authority.draft('handbook-1', 'x'), operationId: 'reuse' },
        'invalid-revision',
      )
    })

    it('delivers only for a publisher of that space', () => {
      const authority = new Authority().grantSpaces('g-workshop', 'g-planning')
      authority.share(inWorkshop)
      authority.share(inPlanning)
      const key = authority.key(inPlanning)
      for (const actor of [maya, shinji, dummyPlug, magi])
        authority.refuse('deliverPublication', actor, { key }, 'denied')
      authority.refuse(
        'deliverPublication',
        rei,
        { key: { ...key, resource: rebuild } },
        'denied',
      )
      const asked = authority.world.asked.length
      authority.refuse(
        'deliverPublication',
        rei,
        { key: { ...key, grant: { grantId: 'old', generation: 1 } } },
        'discarded-stale',
      )
      authority.refuse(
        'deliverPublication',
        rei,
        { key: { ...key, revision: { token: 'none', ordinal: 9 } } },
        'unknown-intent',
      )
      expect(authority.world.asked).toHaveLength(asked)
      authority.world.outcome = 'maybe'
      authority.refuse('deliverPublication', rei, { key }, 'invalid-request')
      authority.world.outcome = 'successful'
      expect(authority.run('deliverPublication', rei, { key })).toBe(
        'successful',
      )
      authority.refuse('deliverPublication', rei, { key }, 'already-delivered')
    })

    it('attributes each attempt to the operation that made the intent', () => {
      const authority = new Authority().grantSpaces('g-workshop')
      authority.act('sharePlacement', rei, {
        operationId: 'first-share',
        resource: handbook,
        placement: inWorkshop,
      })
      const key = authority.key(inWorkshop)
      authority.world.outcome = 'failed'
      expect(authority.run('deliverPublication', rei, { key })).toBe('failed')
      authority.world.outcome = 'successful'
      authority.run('deliverPublication', maya, { key })
      authority.review(rei)
      authority.act('saveEdit', rei, {
        operationId: 'second-edit',
        ...authority.draft('handbook-2', 'Revised'),
      })
      authority.deliver(inWorkshop)
      expect(
        authority
          .facts('publication')
          .map((fact) => [
            fact.operationId,
            fact.actor,
            fact.operation === 'publication' && fact.attempt,
            fact.operation === 'publication' && fact.result,
          ]),
      ).toStrictEqual([
        ['first-share', { kind: 'human', did: rei.did }, 1, 'failed'],
        ['first-share', { kind: 'human', did: maya.did }, 2, 'confirmed'],
        ['second-edit', { kind: 'human', did: rei.did }, 1, 'confirmed'],
      ])
    })
  })

  describe('reads', () => {
    const media = (name: Name, actor: unknown, authority: Authority) =>
      workflowOperations[name](authority.state, actor, {
        reference: originalPin,
        attachmentReference: 'diagram',
      })

    it('serves a confirmed revision to a current reader only', () => {
      const authority = published()
      expect(authority.latest(kensuke)).toStrictEqual({
        revision: original,
        body: 'Entry plug checklist',
      })
      expect(authority.exact(kensuke, original)).toStrictEqual(
        authority.latest(kensuke),
      )
      for (const actor of [toji, misato])
        expect(authority.latest(actor)).toBe('missing')
      expect(authority.latest(rei, rebuild)).toBe('missing')
      expect(authority.latest(rei, report)).toBe('missing')
      authority.refuse(
        'readLatest',
        magi,
        { resource: handbook },
        'invalid-request',
      )
    })

    it('serves attachments and previews of an authorized revision', () => {
      const authority = published()
      expect(media('readAttachment', kensuke, authority)).toMatchObject({
        kind: 'accepted',
        value: 'full',
      })
      expect(media('readPreview', kensuke, authority)).toMatchObject({
        kind: 'accepted',
        value: 'thumbnail',
      })
      for (const name of ['readAttachment', 'readPreview'] as const)
        expect(media(name, toji, authority)).toMatchObject({
          kind: 'refused',
          reason: 'missing',
        })
      authority.edit('handbook-2', 'Revised')
      authority.deliver(inWorkshop)
      authority.refuse(
        'readAttachment',
        kensuke,
        {
          reference: { resource: handbook, revision: authority.head() },
          attachmentReference: 'diagram',
        },
        'missing',
      )
      expect(media('readAttachment', kensuke, authority)).toMatchObject({
        value: 'full',
      })
    })

    it('gives one generic warning for an unavailable link', () => {
      const authority = published()
      expect(
        authority.run('readLinked', kensuke, { target: originalPin }),
      ).toStrictEqual({
        revision: original,
        body: 'Entry plug checklist',
      })
      for (const target of [
        { resource: report, revision: { token: 'report-1', ordinal: 1 } },
        { resource: rebuild, revision: original },
      ])
        authority.refuse(
          'readLinked',
          kensuke,
          { target },
          'unavailable-dependency',
        )
    })
  })

  describe('governance', () => {
    const request = (proposalId: string, repository: object = logbook) => ({
      repository,
      proposalId,
      operationId: nextOperation(),
    })
    const appoint = (proposalId: string) => ({
      ...request(proposalId),
      action: { kind: 'appoint-keeper', targetDid: ritsuko.did },
      expiresAtMs: 3_000,
    })
    const otherRepository = { ...logbook, repositoryDid: 'did:plc:other' }

    it('records a proposal with the stored governance version', () => {
      const authority = new Authority()
      const effect = authority.run(
        'proposeKeeperAction',
        misato,
        appoint('appoint'),
      )
      expect(effect).toMatchObject({
        kind: 'governance-proposed',
        intent: { governanceVersion: 1, repository: logbook },
      })
      authority.refuse(
        'proposeKeeperAction',
        misato,
        { ...appoint('x'), repository: otherRepository },
        'denied',
      )
      authority.refuse('proposeKeeperAction', toji, appoint('toji'), 'denied')
      expect(authority.facts('keeper-approval')).toHaveLength(1)
    })

    it('records no approval for an acceptance or a cancellation', () => {
      const authority = new Authority()
      authority.run('proposeKeeperAction', misato, appoint('appoint'))
      expect(
        authority.run('acceptKeeperAppointment', ritsuko, request('appoint')),
      ).toMatchObject({ kind: 'appointment-accepted' })
      expect(
        authority.run('cancelKeeperAction', misato, request('appoint')),
      ).toMatchObject({ kind: 'governance-cancelled' })
      expect(authority.facts('keeper-approval')).toHaveLength(1)
      authority.refuse(
        'executeKeeperAction',
        misato,
        request('appoint'),
        'denied',
      )
    })

    it('needs a stored proposal and a direct keeper to execute', () => {
      const authority = new Authority()
      authority.refuse('approveKeeperAction', misato, request('none'), 'denied')
      authority.refuse('executeKeeperAction', misato, request('none'), 'denied')
      authority.run('proposeKeeperAction', misato, appoint('appoint'))
      authority.refuse(
        'executeKeeperAction',
        misato,
        request('appoint'),
        'denied',
      )
      authority.run('acceptKeeperAppointment', ritsuko, request('appoint'))
      authority.refuse(
        'executeKeeperAction',
        ritsuko,
        request('appoint'),
        'denied',
      )
      expect(
        authority.run('executeKeeperAction', misato, request('appoint')),
      ).toMatchObject({ kind: 'governance-executed' })
      expect(authority.state.governance[0]).toMatchObject({
        phase: 'ordinary',
        governanceVersion: 2,
        directKeepers: [misato, ritsuko],
      })
      expect(authority.facts('repository-lifecycle')).toEqual([])
    })

    const evidenceFor = (change: object = {}) => ({
      kind: 'designated',
      mandateId: 'ritsuko',
      repository: logbook,
      governanceVersion: 2,
      targetDid: ritsuko.did,
      presenter: toji,
      ...change,
    })
    const recovery = (reason = 'access-lost') => ({
      request: {
        operationId: nextOperation(),
        repository: logbook,
        targetDid: ritsuko.did,
        reason,
      },
    })
    /** Misato and a second subject keeper, then the second one is removed. */
    function twoKeepers(): Authority {
      const authority = new Authority()
      authority.run('proposeKeeperAction', misato, {
        ...appoint('toji'),
        action: { kind: 'appoint-keeper', targetDid: toji.did },
      })
      authority.run('acceptKeeperAppointment', toji, request('toji'))
      authority.run('executeKeeperAction', misato, request('toji'))
      return authority
    }

    it('restores a named keeper from verified evidence only', () => {
      const authority = twoKeepers()
      authority.refuse('restoreKeeper', toji, recovery(), 'denied')
      authority.world.evidence = { kind: 'designated' }
      authority.refuse('restoreKeeper', toji, recovery(), 'invalid-request')
      authority.world.evidence = evidenceFor()
      authority.refuse(
        'restoreKeeper',
        toji,
        {
          request: { ...recovery().request, repository: otherRepository },
        },
        'denied',
      )
      const effect = authority.run('restoreKeeper', toji, recovery())
      expect(authority.state.records.recoveries).toStrictEqual([
        { actor: toji, restoration: effect },
      ])
      expect(authority.facts('recovery')).toMatchObject([
        { reason: 'keeper-unavailable', result: 'approved' },
      ])
      expect(authority.state.governance[0].directKeepers).toHaveLength(3)
    })

    it.each([
      ['one keeper', [misato], 'quorum-unavailable'],
      ['one human with two DIDs', [misato, misatoSecond], 'quorum-unavailable'],
      [
        'two subjects behind one DID name',
        [misato, { ...toji, did: misato.did }],
        'quorum-unavailable',
      ],
      [
        'one pair beside a keeper who pairs with nobody',
        [misato, toji, { ...toji, did: misato.did }],
        'keeper-unavailable',
      ],
    ])('audits the quorum with %s', (_label, directKeepers, reason) => {
      const seedValue = {
        ...nervSeed,
        governance: [{ ...nervSeed.governance[0], directKeepers: [misato] }],
      }
      const authority = new Authority(seedValue)
      // A recovery needs the ordinary phase.
      authority.state = {
        ...authority.state,
        governance: [
          {
            ...authority.state.governance[0],
            phase: 'ordinary',
            governanceVersion: 2,
            directKeepers: directKeepers as never,
          },
        ],
      }
      authority.world.evidence = evidenceFor()
      const outcome = workflowOperations.restoreKeeper(
        authority.state,
        toji,
        recovery('identity-compromised'),
      )
      expect(outcome.state.auditFacts).toMatchObject([{ reason }])
      expect(outcome.state.records.recoveries[0].restoration.audit.reason).toBe(
        'identity-compromised',
      )
    })
  })

  describe('lifecycle', () => {
    const target = (resource: object = handbook) => ({ resource })
    const retention = { scope: { kind: 'resource', resource: handbook } }

    it('archives and restores only for a manager of an active placement', () => {
      const authority = published().grantSpaces('d-toji')
      for (const actor of [maya, toji, misato])
        authority.refuse(
          'archiveResource',
          actor,
          { ...target(), operationId: 'a' },
          'denied',
        )
      for (const resource of [report, rebuild])
        authority.refuse(
          'archiveResource',
          rei,
          { resource, operationId: 'a' },
          'denied',
        )
      authority.refuse(
        'restoreArchive',
        rei,
        { ...target(), operationId: 'r' },
        'unchanged',
      )
      expect(authority.act('archiveResource', rei, target())).toStrictEqual({
        resource: handbook,
        status: 'archived',
      })
      authority.refuse(
        'archiveResource',
        rei,
        { ...target(), operationId: 'a' },
        'unchanged',
      )
      authority.refuse(
        'restoreArchive',
        maya,
        { ...target(), operationId: 'r' },
        'denied',
      )
      expect(authority.act('restoreArchive', rei, target())).toStrictEqual({
        resource: handbook,
        status: 'active',
      })
      expect(
        authority
          .facts('resource-lifecycle')
          .map(
            (fact) =>
              fact.operation === 'resource-lifecycle' && fact.transition,
          ),
      ).toEqual(['archive', 'restore'])
    })

    it('freezes sharing, editing and delivery while archived', () => {
      const authority = published()
      authority.edit('handbook-2', 'Revised')
      authority.review()
      authority.act('archiveResource', rei, target())
      authority.refuse(
        'saveEdit',
        rei,
        { ...authority.draft('handbook-3', 'x'), operationId: 'frozen' },
        'frozen',
      )
      authority.refuse(
        'deliverPublication',
        rei,
        { key: authority.key(inWorkshop) },
        'frozen',
      )
      authority.act('unsharePlacement', rei, {
        resource: handbook,
        placement: inPlanning,
      })
      authority.refuse(
        'sharePlacement',
        rei,
        { ...target(), placement: inPlanning, operationId: 's' },
        'frozen',
      )
    })

    it('deletes only for a keeper who reviewed the current retention', () => {
      const authority = published()
      const request = { ...target(), operationId: 'delete' }
      authority.refuse('reviewRetention', rei, retention, 'denied')
      authority.refuse(
        'reviewRetention',
        misato,
        { scope: { kind: 'resource', resource: report } },
        'retention-unavailable',
      )
      authority.refuse('deleteResource', rei, request, 'denied')
      authority.refuse('deleteResource', misato, request, 'unchanged')
      // A review of another scope does not cover this deletion.
      authority.run('reviewRetention', misato, {
        scope: { kind: 'repository', sharedDid: nerv },
      })
      authority.refuse('deleteResource', misato, request, 'unchanged')
      authority.run('reviewRetention', misato, retention)
      authority.run('reviewRetention', misato, retention)
      expect(
        authority.state.records.retentionReviews.map(
          ({ disclosure }) => disclosure.policy.scope.kind,
        ),
      ).toEqual(['repository', 'resource'])
      expect(authority.run('deleteResource', misato, request)).toMatchObject({
        tombstone: { kind: 'resource', resource: handbook },
        cleanup: { placements: 'pending', backups: 'pending' },
      })
      expect(authority.facts('resource-lifecycle')).toMatchObject([
        { operationId: 'delete', transition: 'delete', result: 'applied' },
      ])
      expect(authority.latest(rei)).toBe('missing')
      authority.refuse(
        'deleteResource',
        misato,
        { ...target(), operationId: 'again' },
        'unchanged',
      )
      expect(authority.state.tombstones[1].deletions).toEqual([])
    })

    it('replays a backup for a service actor and changes nothing', () => {
      const authority = published()
      const capture = { capture: { resource: handbook, status: 'archived' } }
      const before = authority.state
      expect(authority.run('restoreBackup', dummyPlug, capture)).toStrictEqual({
        resource: handbook,
        status: 'active',
      })
      expect(authority.state).toBe(before)
      for (const actor of [misato, magi])
        authority.refuse('restoreBackup', actor, capture, 'invalid-request')
      authority.refuse(
        'restoreBackup',
        dummyPlug,
        {
          capture: {
            resource: { ...handbook, resourceId: 'none' },
            status: 'active',
          },
        },
        'missing',
      )
    })

    it('records a privacy request without any membership change', () => {
      const authority = published()
      const value = authority.run('requestPrivacy', rei, target())
      expect(value).toStrictEqual({
        kind: 'personal-privacy-requested',
        resource: handbook,
        subjectId: 'rei',
      })
      expect(authority.state.records.privacyRequests).toStrictEqual([value])
      expect(authority.state.access.groups.memberships).toHaveLength(4)
    })

    it('moves a repository host only on verified handover evidence', () => {
      const authority = published()
      const move = { sharedDid: nerv }
      authority.refuse('changeRepositoryHost', rei, move, 'denied')
      authority.refuse(
        'changeRepositoryHost',
        misato,
        { sharedDid: 'did:plc:seele' },
        'denied',
      )
      authority.refuse('changeRepositoryHost', misato, move, 'unchanged')
      authority.world.handover = { kind: 'ready' }
      authority.refuse('changeRepositoryHost', misato, move, 'invalid-request')
    })

    it('reports a same-DID succession only to a keeper of the source', () => {
      const authority = published()
      const move = { original: originalPin, destination: report }
      authority.refuse('assessSuccession', rei, move, 'denied')
      expect(authority.run('assessSuccession', misato, move)).toStrictEqual({
        kind: 'same-did',
        original: originalPin,
        missing: [],
      })
    })
  })

  describe('delegation', () => {
    const review = (actor: unknown, delegation?: object) =>
      [
        'reviewAudience',
        actor,
        { resource: handbook, delegation },
        'denied',
      ] as const

    it('lets an application edit under a current personal delegation', () => {
      const authority = published()
      authority.review(magi, magiEdit)
      authority.refuse(...review(magi))
      authority.refuse(...review(magi, magiPublish))
      authority.refuse(...review(magi, adoptedEdit))
      authority.refuse(...review(melchior, magiEdit))
      // The delegation scope names one resource.
      authority.share(placementIn(workshop, 'report'), report)
      authority.refuse(
        'reviewAudience',
        magi,
        { resource: report, delegation: magiEdit },
        'denied',
      )
      authority.world.nowMs = 10_000
      authority.refuse(...review(magi, magiEdit))
    })

    it('stops a personal delegation when the issuer loses the right', () => {
      const authority = published()
      authority.review(magi, magiEdit)
      authority.act('withdrawSpaceAccess', rei, {
        reference: { grantId: 'g-planning', generation: 1 },
      })
      authority.refuse(...review(magi, magiEdit))
    })

    it('finds an issuer who holds only direct grants', () => {
      const seedValue = {
        ...nervSeed,
        delegationGrants: [
          delegationFor('magi-edit', 'edit', 'personal', toji.did),
        ],
      }
      const authority = new Authority(seedValue)
      authority.world.grant = () => ({
        ...entitlements['d-toji'],
        roles: ['contributor', 'manager'],
      })
      authority.grantSpaces('d-toji')
      authority.world.grant = newWorld().grant
      authority.grantSpaces('g-workshop')
      authority.share(inWorkshop)
      authority.review(magi, magiEdit)
      // Two subjects behind one DID supply no issuer identity.
      authority.world.grant = () => ({
        ...entitlements['d-toji'],
        grantee: { ...toji, subjectId: 'impostor' },
        grant: { grantId: 'd-other', generation: 1 },
      })
      authority.grantSpaces('d-other')
      authority.refuse(...review(magi, magiEdit))
    })

    it('continues an adopted integration only for the adopting DID', () => {
      const adopted = (organizationDid: string) =>
        new Authority({
          ...nervSeed,
          integrations: [
            nervSeed.integrations[0],
            { ...nervSeed.integrations[1], organizationDid },
          ],
        }).grantSpaces('g-workshop')
      const own = adopted(nerv)
      own.share(inWorkshop)
      own.review(melchior, adoptedEdit)
      const foreign = adopted('did:plc:seele')
      foreign.share(inWorkshop)
      foreign.refuse(...review(melchior, adoptedEdit))
    })

    it('gives an application no human operation', () => {
      const authority = published()
      for (const name of [
        'sharePlacement',
        'unsharePlacement',
        'archiveResource',
        'deleteResource',
        'inviteMember',
        'readAudit',
      ] as const)
        authority.refuse(name, magi, {}, 'invalid-request')
      authority.refuse(
        'proposeKeeperAction',
        magi,
        {
          repository: logbook,
          proposalId: 'magi',
          operationId: 'magi',
          action: { kind: 'delete-repository' },
          expiresAtMs: 2_000,
        },
        'denied',
      )
    })
  })

  describe('audit reads', () => {
    it('limits each reader to the current scopes', () => {
      const authority = published()
      authority.edit('handbook-2', 'Revised')
      authority.deliver(inWorkshop)
      authority.deliver(inPlanning)
      authority.run('proposeKeeperAction', misato, {
        repository: logbook,
        proposalId: 'appoint',
        operationId: 'appoint',
        action: { kind: 'appoint-keeper', targetDid: ritsuko.did },
        expiresAtMs: 3_000,
      })
      const view = (actor: unknown) =>
        (authority.run('readAudit', actor, {}) as AuditFact[]).map(
          (fact) => fact.operation,
        )
      expect(view(misato)).toEqual(['keeper-approval'])
      // Rei manages both spaces and the shared resource.
      expect(new Set(view(rei))).toEqual(
        new Set(['grant-change', 'publication', 'edit']),
      )
      expect(view(rei)).toHaveLength(authority.state.auditFacts.length - 1)
      for (const actor of [maya, kensuke, toji])
        authority.refuse('readAudit', actor, {}, 'denied')
    })

    it('keeps space history for a manager after the audience leaves', () => {
      const authority = published()
      for (const placement of [inWorkshop, inPlanning])
        authority.act('unsharePlacement', rei, {
          resource: handbook,
          placement,
        })
      expect(authority.run('readAudit', rei, {})).toStrictEqual(
        authority.state.auditFacts,
      )
      expect(authority.facts('edit')).toEqual([])
    })
  })

  describe('second repository', () => {
    it('takes the keeper of the named repository only', () => {
      const authority = new Authority(twoRepositories)
      const scope = { kind: 'resource', resource: handbook }
      authority.run('reviewRetention', misato, { scope })
      authority.refuse('reviewRetention', kaji, { scope }, 'denied')
      authority.world.handover = {
        kind: 'source-fenced-destination-ready',
        sharedDid: berlin.sharedDid,
        sourceHost: 'https://berlin.example',
        sourceGeneration: 1,
        destinationHost: 'https://hamburg.example',
      }
      const move = { sharedDid: berlin.sharedDid }
      authority.refuse('changeRepositoryHost', misato, move, 'denied')
      expect(authority.run('changeRepositoryHost', kaji, move)).toMatchObject({
        writableHost: 'https://hamburg.example',
      })
      expect(authority.state.repositoryHeads[0].generation).toBe(1)
    })

    it('denies a proposal step for an unknown repository', () => {
      new Authority().refuse(
        'approveKeeperAction',
        misato,
        { repository: berlin, proposalId: 'x', operationId: 'x' },
        'denied',
      )
    })

    it('records the second approval', () => {
      const authority = new Authority()
      appoint(authority, ritsuko)
      authority.run(
        'proposeKeeperAction',
        misato,
        proposal('delete', { kind: 'delete-repository' }),
      )
      authority.run('approveKeeperAction', ritsuko, keeperRequest('delete'))
      expect(
        authority.facts('keeper-approval').map(({ actor }) => actor),
      ).toStrictEqual(
        [misato, misato, ritsuko].map(({ did }) => ({ kind: 'human', did })),
      )
    })
  })

  describe('edit and publish actions', () => {
    const shared = (roles: readonly string[]) => {
      const authority = new Authority(tojiDelegations)
      authority.world.grant = () => ({ ...entitlements['d-toji'], roles })
      authority.grantSpaces('d-toji')
      authority.world.grant = newWorld().grant
      authority.grantSpaces('g-workshop')
      authority.share(inWorkshop)
      return authority
    }
    const deliveries = (authority: Authority) =>
      [
        [toji, undefined],
        [magi, magiPublish],
      ] as const

    it('lets a publisher deliver but not edit', () => {
      const authority = shared(['publisher'])
      for (const [actor, delegation] of deliveries(authority)) {
        const copy = authority.fork()
        copy.run('deliverPublication', actor, {
          key: copy.key(inWorkshop),
          delegation,
        })
      }
      for (const [actor, delegation] of [
        [toji, undefined],
        [magi, magiEdit],
      ] as const)
        authority.refuse(
          'reviewAudience',
          actor,
          { resource: handbook, delegation },
          'denied',
        )
    })

    it('lets a contributor edit but not deliver', () => {
      const authority = shared(['contributor'])
      authority.review(toji)
      authority.review(magi, magiEdit)
      for (const [actor, delegation] of deliveries(authority))
        authority.refuse(
          'deliverPublication',
          actor,
          { key: authority.key(inWorkshop), delegation },
          'denied',
        )
    })
  })

  describe('review records', () => {
    it('keeps a separate review for each application', () => {
      const authority = published()
      authority.review(magi, magiEdit)
      authority.review(melchior, adoptedEdit)
      authority.review(magi, magiEdit)
      expect(
        authority.state.records.audienceReviews.map(
          ({ attribution }) => attribution.actor,
        ),
      ).toStrictEqual([melchior, magi])
    })

    it('does not confuse an application with a person of the same name', () => {
      const namesake = { kind: 'application', appId: rei.did }
      const authority = new Authority({
        ...nervSeed,
        delegationGrants: [
          {
            ...delegationFor('namesake', 'edit', 'personal', rei.did),
            appId: rei.did,
          },
        ],
      }).grantSpaces('g-workshop')
      authority.share(inWorkshop)
      authority.review(rei)
      authority.review(namesake, { grantId: 'namesake', generation: 1 })
      expect(authority.state.records.audienceReviews).toHaveLength(2)
    })

    it('ignores a delegation that a person names', () => {
      const authority = published()
      authority.run('reviewAudience', rei, {
        resource: handbook,
        delegation: magiEdit,
      })
      authority.act('saveEdit', rei, {
        ...authority.draft('handbook-2', 'Revised'),
        delegation: magiEdit,
      })
      expect(authority.facts('edit')[0]).not.toHaveProperty('issuerDid')
    })
  })

  describe('correlation and scopes', () => {
    it('records a space grant only for resources in that space', () => {
      const authority = published()
      authority.share(placementIn(planning, 'report'), report)
      authority.act('grantSpaceAccess', rei, {
        operationId: 'extra',
        reference: { grantId: 'g-extra', generation: 1 },
      })
      expect(
        authority.state.auditFacts
          .filter((fact) => fact.operationId === 'extra')
          .map((fact) => 'resource' in fact && fact.resource),
      ).toStrictEqual([handbook])
    })

    it('correlates with the share even when a space grant has its ID', () => {
      const authority = new Authority().grantSpaces('g-workshop')
      authority.share(placementIn(workshop, 'report'), report)
      const collision = { grantId: 'audience-2', generation: 1 }
      authority.world.grant = () => ({
        ...entitlements['g-extra'],
        grant: collision,
      })
      authority.act('grantSpaceAccess', rei, {
        operationId: 'space-grant',
        reference: collision,
      })
      authority.act('sharePlacement', rei, {
        operationId: 'the-share',
        resource: handbook,
        placement: inWorkshop,
      })
      expect(authority.key(inWorkshop).grant).toStrictEqual(collision)
      authority.deliver(inWorkshop)
      expect(authority.facts('publication')).toMatchObject([
        { operationId: 'the-share' },
      ])
    })

    it('shows facts of a shared DID that has no repository state', () => {
      const authority = new Authority().grantSpaces('g-workshop')
      authority.share(placementIn(workshop, 'successor'), geofront)
      expect(authority.run('readAudit', rei, {})).toStrictEqual(
        authority.state.auditFacts,
      )
    })

    it('ends manager audit access with the manager grant', () => {
      const authority = published()
      for (const grantId of ['g-workshop', 'g-planning'])
        authority.act('withdrawSpaceAccess', rei, {
          reference: { grantId, generation: 1 },
        })
      authority.refuse('readAudit', rei, {}, 'denied')
    })

    it('refuses an unshare that cannot advance the audience version', () => {
      const authority = published()
      const [first, ...others] = authority.state.publications
      authority.state = {
        ...authority.state,
        publications: [
          { ...first, audienceVersion: Number.MAX_SAFE_INTEGER },
          ...others,
        ],
      }
      authority.refuse(
        'unsharePlacement',
        rei,
        { resource: handbook, placement: inWorkshop, operationId: 'max' },
        'invalid-version',
      )
    })

    it('denies a fork of a resource without a publication', () => {
      published().refuse(
        'forkResource',
        kensuke,
        {
          source: { resource: rebuild, revision: original },
          destination: rebuild,
          firstToken: 'x',
          attribution: 'private',
          operationId: 'x',
        },
        'denied',
      )
    })
  })

  describe('operation IDs', () => {
    it('runs an audited operation once', () => {
      const authority = published()
      authority.review()
      const request = {
        ...authority.draft('handbook-2', 'Revised'),
        operationId: 'edit-once',
      }
      authority.run('saveEdit', rei, request)
      authority.refuse('saveEdit', rei, request, 'duplicate-operation')
      authority.refuse(
        'archiveResource',
        rei,
        { resource: handbook, operationId: 'edit-once' },
        'duplicate-operation',
      )
      expect(authority.facts('edit')).toHaveLength(1)
    })
  })
})

const wholeResource = (resource: object) => ({ resource })

/** Rei invites Asuka as a contributor in both audience spaces. */
const asukaOffer = (invitationId = 'invite-asuka') => ({
  offer: {
    invitationId,
    recipientDid: asuka.did,
    groupId: 'pilots',
    permissions: [
      { spaceUri: workshop, role: 'contributor' },
      { spaceUri: planning, role: 'contributor' },
    ],
    expiresAtMs: 2_000,
  },
})

function joinAsuka(authority: Authority): Authority {
  const invitation = { invitationId: 'invite-asuka' }
  authority.run('inviteMember', rei, asukaOffer())
  authority.run('previewInvitation', asuka, invitation)
  authority.run('acceptInvitation', asuka, invitation)
  return authority
}

function bodies(authority: Authority, actor: unknown, count: number) {
  return Array.from({ length: count }, (_, index) =>
    authority.exact(actor, {
      token: `handbook-${index + 1}`,
      ordinal: index + 1,
    }),
  )
}

const keeperRequest = (proposalId: string) => ({
  repository: logbook,
  proposalId,
  operationId: nextOperation(),
})
const proposal = (proposalId: string, action: object) => ({
  ...keeperRequest(proposalId),
  action,
  expiresAtMs: 4_000,
})

function appoint(authority: Authority, keeper: { did: string }): void {
  const id = `appoint-${keeper.did}`
  authority.run(
    'proposeKeeperAction',
    misato,
    proposal(id, { kind: 'appoint-keeper', targetDid: keeper.did }),
  )
  authority.run('acceptKeeperAppointment', keeper, keeperRequest(id))
  authority.run('executeKeeperAction', misato, keeperRequest(id))
}

describe('scenario (a): invite, change the preview, accept afresh', () => {
  const invitation = { invitationId: 'invite-asuka' }

  it('grants nothing before acceptance and refuses a changed preview', () => {
    const authority = published()
    authority.run('inviteMember', rei, asukaOffer())
    expect(authority.latest(asuka)).toBe('missing')
    authority.refuse('reviewAudience', asuka, wholeResource(handbook), 'denied')
    const first = authority.run('previewInvitation', asuka, invitation)

    // The meaning changes: a second grant now backs the same permission.
    authority.grantSpaces('g-extra')
    authority.refuse('acceptInvitation', asuka, invitation, 'review-required')
    expect(authority.state.access.groups.memberships).toHaveLength(4)
    expect(authority.latest(asuka)).toBe('missing')

    const second = authority.run('previewInvitation', asuka, invitation)
    expect(second).not.toStrictEqual(first)
    authority.run('acceptInvitation', asuka, invitation)
    expect(authority.state.access.invitations).toMatchObject([
      { status: 'accepted' },
    ])
    expect(authority.state.access.groups.memberships.at(-1)).toMatchObject({
      member: asuka,
      publicOptIn: false,
    })
  })

  it('lets the contributor edit but not expand audiences', () => {
    const authority = joinAsuka(published())
    authority.edit('handbook-2', 'Asuka revision', asuka)
    expect(authority.facts('edit')).toMatchObject([
      { actor: { kind: 'human', did: asuka.did }, representedDid: nerv },
    ])
    const audience = authority.publication().audience
    const placement = placementIn(workshop, 'copy')
    authority.refuse(
      'sharePlacement',
      asuka,
      { resource: report, placement, operationId: 'expand' },
      'denied',
    )
    authority.refuse(
      'unsharePlacement',
      asuka,
      { resource: handbook, placement: inWorkshop, operationId: 'shrink' },
      'denied',
    )
    authority.refuse(
      'viewPlacementStatus',
      asuka,
      { resource: handbook, placement: inWorkshop },
      'denied',
    )
    expect(authority.publication().audience).toBe(audience)
    expect(authority.publication(report).audience).toEqual([])
  })

  it('keeps the contributions of a contributor who leaves', () => {
    const authority = joinAsuka(published())
    authority.edit('handbook-2', 'Asuka revision', asuka)
    authority.deliver(inWorkshop)
    const publication = authority.publication()
    authority.run('leaveGroup', asuka, { groupId: 'pilots' })
    expect(authority.publication()).toBe(publication)
    expect(publication.edits).toMatchObject([
      { attribution: { actor: asuka, representedDid: nerv } },
    ])
    expect(authority.latest(kensuke)).toMatchObject({
      body: 'Asuka revision',
    })
    expect(authority.latest(asuka)).toBe('missing')
    expect(authority.state.access.groups.memberships).toHaveLength(4)
  })

  it('does not activate an invitation after the inviter loses authority', () => {
    const authority = published()
    authority.run('inviteMember', rei, asukaOffer())
    authority.run('previewInvitation', asuka, invitation)
    authority.run('leaveGroup', rei, { groupId: 'pilots' })
    authority.refuse('acceptInvitation', asuka, invitation, 'rejected')
    expect(authority.latest(asuka)).toBe('missing')
  })
})

describe('scenario (b): two guarded saves race', () => {
  const base = () => {
    const authority = joinAsuka(published())
    authority.review(rei)
    authority.review(asuka)
    return authority
  }

  it.each([
    ['Rei first', rei, asuka],
    ['Asuka first', asuka, rei],
  ])('keeps one lineage with %s', (_label, winner, loser) => {
    const authority = base()
    const winning = {
      ...authority.draft('handbook-2', 'Winner'),
      operationId: 'winner',
    }
    const losing = {
      ...authority.draft('handbook-2b', 'Loser'),
      operationId: 'loser',
    }
    const draft = structuredClone(losing)
    authority.run('saveEdit', winner, winning)
    const afterWinner = authority.state
    authority.refuse('saveEdit', loser, losing, 'conflict')

    // The loser keeps the draft. Nothing new exists.
    expect(losing).toStrictEqual(draft)
    expect(authority.state).toBe(afterWinner)
    const publication = authority.publication()
    expect(publication.head.content).toBe('Winner')
    expect(publication.revisions.map(({ content }) => content)).toEqual([
      'Entry plug checklist',
      'Winner',
    ])
    expect(publication.intents).toHaveLength(4)
    expect(publication.edits).toHaveLength(1)
    expect(authority.facts('edit')).toMatchObject([{ operationId: 'winner' }])
    expect(authority.state.records.operationIds).not.toContain('loser')

    // A fresh head and review make the preserved draft an edit.
    authority.run('saveEdit', loser, {
      ...losing,
      expectedHead: authority.head(),
    })
    expect(authority.head()).toStrictEqual({
      token: 'handbook-2b',
      ordinal: 3,
    })
  })

  it('requires a new review when the audience changes during editing', () => {
    const authority = base()
    const draft = {
      ...authority.draft('handbook-2', 'Draft'),
      operationId: 'draft',
    }
    authority.act('unsharePlacement', rei, {
      resource: handbook,
      placement: inPlanning,
    })
    authority.refuse('saveEdit', asuka, draft, 'review-required')
    authority.review(asuka)
    authority.refuse('saveEdit', asuka, draft, 'conflict')
    expect(authority.publication().revisions).toHaveLength(1)
  })
})

describe('scenario (c): one edit, two placements, one failure', () => {
  function partial(): Authority {
    const authority = published()
    authority.edit('handbook-2', 'Second')
    authority.deliver(inWorkshop)
    authority.world.outcome = 'failed'
    authority.deliver(inPlanning)
    authority.world.outcome = 'successful'
    return authority
  }
  const second = { token: 'handbook-2', ordinal: 2 }

  it('shows each reader only the authorized published state', () => {
    const authority = partial()
    expect(authority.latest(kensuke)).toStrictEqual({
      revision: second,
      body: 'Second',
    })
    expect(authority.latest(shinji)).toStrictEqual({
      revision: original,
      body: 'Entry plug checklist',
    })
    // The unpublished revision and a missing one give the same answer.
    expect(authority.exact(shinji, second)).toBe('missing')
    expect(authority.exact(shinji, { token: 'none', ordinal: 9 })).toBe(
      'missing',
    )
    expect(authority.latest(toji)).toBe('missing')
    expect(authority.publication().confirmed).toHaveLength(3)
  })

  it('shows a manager only the scoped delivery status', () => {
    const authority = partial()
    const status = (actor: unknown, placement: object) =>
      authority.run('viewPlacementStatus', actor, {
        resource: handbook,
        placement,
      })
    expect(status(rei, inPlanning)).toStrictEqual([
      { revision: original, status: 'successful' },
      { revision: second, status: 'failed' },
    ])
    expect(status(maya, inWorkshop)).toStrictEqual([
      { revision: original, status: 'successful' },
      { revision: second, status: 'successful' },
    ])
    authority.refuse(
      'viewPlacementStatus',
      maya,
      { resource: handbook, placement: inPlanning },
      'denied',
    )
  })

  it('retries under the original generation without a second edit', () => {
    const authority = partial()
    const revisions = authority.publication().revisions
    const key = authority.key(inPlanning, second)
    expect(key.grant.generation).toBe(1)
    authority.run('deliverPublication', rei, { key })
    expect(authority.publication().revisions).toBe(revisions)
    expect(authority.facts('edit')).toHaveLength(1)
    const editId = authority.facts('edit')[0].operationId
    expect(
      authority
        .facts('publication')
        .filter((fact) => fact.operationId === editId),
    ).toMatchObject([
      { attempt: 1, result: 'confirmed' },
      { attempt: 1, result: 'failed' },
      { attempt: 2, result: 'confirmed' },
    ])
    expect(authority.latest(shinji)).toMatchObject({ revision: second })
  })

  it('keeps each published revision readable while its grant is active', () => {
    const authority = partial()
    expect(bodies(authority, kensuke, 2)).toEqual([
      { revision: original, body: 'Entry plug checklist' },
      { revision: second, body: 'Second' },
    ])
  })

  it('delivers each placement in revision order', () => {
    const authority = partial()
    authority.edit('handbook-3', 'Third')
    authority.refuse(
      'deliverPublication',
      rei,
      { key: authority.key(inPlanning) },
      'out-of-order',
    )
  })

  it('cancels old jobs when a placement is withdrawn and shared again', () => {
    const authority = partial()
    authority.edit('handbook-3', 'Third')
    const stale = authority.key(inPlanning, second)
    authority.act('unsharePlacement', rei, {
      resource: handbook,
      placement: inPlanning,
    })
    // Withdrawal removes all history through that grant.
    expect(bodies(authority, shinji, 3)).toEqual([
      'missing',
      'missing',
      'missing',
    ])
    authority.share(inPlanning)
    const fresh = authority.key(inPlanning)
    expect(fresh.grant.generation).toBe(2)
    expect(fresh.grant).not.toStrictEqual(stale.grant)

    const before = authority.publication().confirmed
    authority.refuse(
      'deliverPublication',
      rei,
      { key: stale },
      'discarded-stale',
    )
    expect(authority.publication().confirmed).toBe(before)
    expect(authority.latest(shinji)).toBe('missing')

    // The new audience starts at the latest accepted revision.
    authority.run('deliverPublication', rei, { key: fresh })
    expect(bodies(authority, shinji, 3)).toEqual([
      'missing',
      'missing',
      { revision: { token: 'handbook-3', ordinal: 3 }, body: 'Third' },
    ])
  })
})

describe('scenario (d): an application acts for the shared DID', () => {
  it('keeps actor, issuer and represented DID apart through a retry', () => {
    const authority = published()
    authority.review(magi, magiEdit)
    const draft = {
      ...authority.draft('handbook-2', 'Automated'),
      operationId: 'magi-edit-1',
      delegation: magiEdit,
    }
    authority.run('saveEdit', magi, draft)
    const attribution = {
      actor: { kind: 'application', appId: 'magi' },
      issuerDid: rei.did,
      representedDid: nerv,
    }
    expect(authority.facts('edit')).toStrictEqual([
      {
        ...attribution,
        operationId: 'magi-edit-1',
        operation: 'edit',
        resource: handbook,
        revision: { token: 'handbook-2', ordinal: 2 },
      },
    ])
    expect(authority.publication().edits).toMatchObject([{ attribution }])

    const deliver = () =>
      authority.run('deliverPublication', magi, {
        key: authority.key(inWorkshop),
        delegation: magiPublish,
      })
    authority.refuse(
      'deliverPublication',
      magi,
      { key: authority.key(inWorkshop), delegation: magiEdit },
      'denied',
    )
    authority.world.outcome = 'failed'
    deliver()
    authority.world.outcome = 'successful'
    deliver()
    authority.refuse('saveEdit', magi, draft, 'duplicate-operation')
    expect(
      authority
        .facts('publication')
        .filter((fact) => fact.operationId === 'magi-edit-1'),
    ).toMatchObject([
      { ...attribution, attempt: 1, result: 'failed' },
      { ...attribution, attempt: 2, result: 'confirmed' },
    ])
    expect(authority.facts('edit')).toHaveLength(1)
  })

  it('gives an application no audience or keeper authority', () => {
    const authority = published()
    const before = authority.state
    authority.refuse(
      'sharePlacement',
      magi,
      { resource: report, placement: inWorkshop, operationId: 'magi' },
      'invalid-request',
    )
    appoint(authority, ritsuko)
    authority.run(
      'proposeKeeperAction',
      misato,
      proposal('delete', { kind: 'delete-repository' }),
    )
    authority.refuse(
      'approveKeeperAction',
      magi,
      keeperRequest('delete'),
      'denied',
    )
    authority.world.evidence = {
      kind: 'designated',
      mandateId: 'second-did',
      repository: logbook,
      governanceVersion: 2,
      targetDid: misatoSecond.did,
      presenter: ritsuko,
    }
    authority.refuse(
      'restoreKeeper',
      magi,
      {
        request: {
          operationId: 'magi-recovery',
          repository: logbook,
          targetDid: misatoSecond.did,
          reason: 'access-lost',
        },
      },
      'denied',
    )
    expect(authority.state.publications).toBe(before.publications)
  })

  it('stops with the issuer, but keeps an adopted integration', () => {
    const authority = published()
    authority.review(magi, magiEdit)
    authority.review(melchior, adoptedEdit)
    authority.run('leaveGroup', rei, { groupId: 'pilots' })
    authority.refuse(
      'saveEdit',
      magi,
      {
        ...authority.draft('handbook-2', 'x'),
        operationId: 'late',
        delegation: magiEdit,
      },
      'denied',
    )
    authority.run('saveEdit', melchior, {
      ...authority.draft('handbook-2', 'Adopted'),
      operationId: 'adopted',
      delegation: adoptedEdit,
    })
    expect(authority.facts('edit')).toMatchObject([
      { actor: { appId: 'melchior' }, issuerDid: 'did:plc:kaji' },
    ])
  })
})

describe('scenario (e): archive, withdraw, restore, tombstone, replay', () => {
  const target = { resource: handbook }
  const retention = { scope: { kind: 'resource', resource: handbook } }

  function archived(): { authority: Authority; capture: object } {
    const authority = published()
    authority.edit('handbook-2', 'Second')
    authority.deliver(inWorkshop)
    const capture = { capture: authority.state.lifecycles[0] }
    authority.review()
    authority.act('archiveResource', rei, target)
    return { authority, capture }
  }

  it('keeps authorized reads and freezes activity while archived', () => {
    const { authority } = archived()
    expect(authority.latest(kensuke)).toMatchObject({ body: 'Second' })
    expect(authority.latest(shinji)).toMatchObject({
      revision: original,
    })
    authority.refuse(
      'saveEdit',
      rei,
      { ...authority.draft('handbook-3', 'x'), operationId: 'frozen' },
      'frozen',
    )
    authority.refuse(
      'deliverPublication',
      rei,
      { key: authority.key(inPlanning) },
      'frozen',
    )
  })

  it('restores activity without restoring a withdrawn audience', () => {
    const { authority } = archived()
    const withdrawn = authority.key(inPlanning)
    authority.act('unsharePlacement', rei, {
      ...target,
      placement: inPlanning,
    })
    expect(authority.latest(shinji)).toBe('missing')
    authority.act('restoreArchive', rei, target)
    expect(authority.publication().audience).toMatchObject([
      { placement: inWorkshop },
    ])
    expect(authority.latest(shinji)).toBe('missing')
    authority.refuse(
      'deliverPublication',
      rei,
      { key: withdrawn },
      'discarded-stale',
    )
    expect(authority.latest(kensuke)).toMatchObject({ body: 'Second' })
    authority.edit('handbook-3', 'Third')
    expect(authority.head()).toStrictEqual({
      token: 'handbook-3',
      ordinal: 3,
    })
  })

  it('cannot restore a resource that has no active placement', () => {
    const { authority } = archived()
    for (const placement of [inWorkshop, inPlanning])
      authority.act('unsharePlacement', rei, { ...target, placement })
    authority.refuse(
      'restoreArchive',
      rei,
      { ...target, operationId: 'restore' },
      'denied',
    )
  })

  it('denies serving after deletion and resurrects nothing', () => {
    const { authority, capture } = archived()
    const key = authority.key(inPlanning)
    authority.run('reviewRetention', misato, retention)
    authority.act('deleteResource', misato, target)
    for (const actor of [rei, kensuke, shinji]) {
      expect(authority.latest(actor)).toBe('missing')
      expect(authority.exact(actor, original)).toBe('missing')
      authority.refuse(
        'readAttachment',
        actor,
        { reference: originalPin, attachmentReference: 'diagram' },
        'missing',
      )
    }
    const deletions = authority.state.tombstones[0].deletions
    expect(deletions).toMatchObject([
      { cleanup: { attachments: 'pending', foreign: 'pending' } },
    ])

    authority.refuse('restoreBackup', dummyPlug, capture, 'missing')
    authority.refuse(
      'restoreArchive',
      rei,
      { ...target, operationId: 'undo' },
      'unchanged',
    )
    authority.refuse('deliverPublication', rei, { key }, 'frozen')
    authority.refuse(
      'sharePlacement',
      rei,
      {
        ...target,
        placement: placementIn(workshop, 'again'),
        operationId: 'again',
      },
      'frozen',
    )
    expect(authority.state.tombstones[0].deletions).toBe(deletions)
    // Another resource of the repository stays eligible.
    authority.share(placementIn(workshop, 'report'), report)
    authority.deliver(
      placementIn(workshop, 'report') as typeof inWorkshop,
      report,
    )
  })
})

describe('scenario (f): keepers govern without reading', () => {
  const deletion = { kind: 'delete-repository' }

  it('approves without any content right', () => {
    const authority = published()
    appoint(authority, ritsuko)
    authority.run('proposeKeeperAction', misato, proposal('delete', deletion))
    authority.run('approveKeeperAction', ritsuko, keeperRequest('delete'))
    for (const keeper of [misato, ritsuko]) {
      expect(authority.latest(keeper)).toBe('missing')
      authority.refuse(
        'reviewAudience',
        keeper,
        wholeResource(handbook),
        'denied',
      )
      authority.refuse(
        'viewPlacementStatus',
        keeper,
        { resource: handbook, placement: inWorkshop },
        'denied',
      )
    }
    const view = authority.run('readAudit', ritsuko, {}) as AuditFact[]
    expect(new Set(view.map((fact) => fact.operation))).toEqual(
      new Set(['keeper-approval']),
    )
  })

  it('counts neither a replay nor a second DID of one human', () => {
    const authority = new Authority()
    appoint(authority, ritsuko)
    // A mandate restores a second DID of Misato.
    authority.world.evidence = {
      kind: 'operator-assisted',
      mandateId: 'second-did',
      repository: logbook,
      governanceVersion: 2,
      targetDid: misatoSecond.did,
      presenter: ritsuko,
    }
    authority.run('restoreKeeper', ritsuko, {
      request: {
        operationId: 'restore',
        repository: logbook,
        targetDid: misatoSecond.did,
        reason: 'access-lost',
      },
    })
    authority.run('proposeKeeperAction', misato, proposal('delete', deletion))
    for (const same of [misato, misatoSecond])
      authority.refuse(
        'approveKeeperAction',
        same,
        keeperRequest('delete'),
        'denied',
      )
    authority.refuse(
      'executeKeeperAction',
      misato,
      keeperRequest('delete'),
      'denied',
    )
    authority.run('approveKeeperAction', ritsuko, keeperRequest('delete'))
    authority.refuse(
      'approveKeeperAction',
      ritsuko,
      keeperRequest('delete'),
      'denied',
    )
  })

  it('denies a lone keeper a transfer or a repository deletion', () => {
    const authority = new Authority()
    for (const action of [
      deletion,
      { kind: 'transfer-stewardship', targetDid: ritsuko.did },
    ])
      authority.refuse(
        'proposeKeeperAction',
        misato,
        proposal('bootstrap', action),
        'denied',
      )
  })

  it('applies a consumed repository deletion to every key', () => {
    const authority = published()
    authority.share(placementIn(workshop, 'report'), report)
    authority.deliver(
      placementIn(workshop, 'report') as typeof inWorkshop,
      report,
    )
    appoint(authority, ritsuko)
    authority.run('proposeKeeperAction', misato, proposal('delete', deletion))
    authority.run('approveKeeperAction', ritsuko, keeperRequest('delete'))
    // Without a retention review, the decision is not consumed.
    authority.refuse(
      'executeKeeperAction',
      misato,
      keeperRequest('delete'),
      'retention-unavailable',
    )
    const scope = { kind: 'repository', sharedDid: nerv }
    authority.run('reviewRetention', ritsuko, { scope })
    authority.refuse(
      'executeKeeperAction',
      misato,
      keeperRequest('delete'),
      'retention-unavailable',
    )
    authority.run('reviewRetention', misato, { scope })
    const request = keeperRequest('delete')
    expect(authority.run('executeKeeperAction', misato, request)).toMatchObject(
      {
        tombstone: { kind: 'repository', decisionId: 'delete' },
      },
    )
    expect(authority.facts('repository-lifecycle')).toMatchObject([
      {
        operationId: request.operationId,
        representedDid: nerv,
        transition: 'delete',
      },
    ])
    for (const resource of [handbook, report])
      expect(authority.latest(kensuke, resource)).toBe('missing')
    authority.refuse(
      'forkResource',
      kensuke,
      {
        source: originalPin,
        destination: rebuild,
        firstToken: 'rebuild-1',
        attribution: 'private',
        operationId: 'late-fork',
      },
      'denied',
    )
    authority.refuse(
      'executeKeeperAction',
      misato,
      keeperRequest('delete'),
      'denied',
    )
    // The other shared DID keeps its state.
    expect(authority.state.tombstones[1].deletions).toEqual([])
  })
})

describe('scenario (g): move, fork and pin', () => {
  const forkRequest = (attribution = 'private') => ({
    source: originalPin,
    destination: rebuild,
    firstToken: 'rebuild-1',
    attribution,
    operationId: nextOperation(),
  })

  it('moves the host of one DID and keeps identities and revisions', () => {
    const authority = published()
    const { publications, access, seed: admitted } = authority.state
    const read = authority.latest(kensuke)
    authority.world.handover = {
      kind: 'source-fenced-destination-ready',
      sharedDid: nerv,
      sourceHost: 'https://tokyo3.example',
      sourceGeneration: 1,
      destinationHost: 'https://matsushiro.example',
    }
    expect(
      authority.run('changeRepositoryHost', misato, { sharedDid: nerv }),
    ).toStrictEqual({
      sharedDid: nerv,
      writableHost: 'https://matsushiro.example',
      generation: 2,
    })
    // The pins move with the host and stay inside the authority.
    expect(authority.state.repositoryHeads[0].pins).toStrictEqual([originalPin])
    expect(authority.state.publications).toBe(publications)
    expect(authority.state.access).toBe(access)
    expect(authority.state.seed).toBe(admitted)
    expect(authority.latest(kensuke)).toStrictEqual(read)
    // The same evidence cannot move the host twice.
    authority.refuse(
      'changeRepositoryHost',
      misato,
      { sharedDid: nerv },
      'unchanged',
    )
  })

  it('forks one authorized revision into an independent resource', () => {
    const authority = published()
    authority.edit('handbook-2', 'Second')
    authority.deliver(inWorkshop)
    const source = authority.publication()
    const fork = authority.run('forkResource', kensuke, forkRequest())
    expect(fork).toMatchObject({
      pin: {
        resource: rebuild,
        revision: { token: 'rebuild-1', ordinal: 1 },
      },
      state: 'Entry plug checklist',
      attachmentIds: ['diagram'],
      grants: [],
      privateProvenance: originalPin,
    })
    expect(fork).not.toHaveProperty('publicAttribution')
    expect(authority.state.records.forks).toStrictEqual([
      {
        resource: rebuild,
        privateProvenance: originalPin,
        publicAttribution: undefined,
      },
    ])
    expect(authority.publication(rebuild)).toMatchObject({
      head: { content: 'Entry plug checklist' },
      revisions: [{ content: 'Entry plug checklist' }],
      audience: [],
      confirmed: [],
    })
    expect(authority.publication()).toBe(source)
    expect(authority.latest(kensuke, rebuild)).toBe('missing')
    authority.refuse('forkResource', kensuke, forkRequest(), 'denied')

    // The fork has its own grants. Withdrawal of the source leaves it.
    const placement = placementIn(workshop, 'rebuild') as typeof inWorkshop
    authority.share(placement, rebuild)
    authority.deliver(placement, rebuild)
    authority.act('unsharePlacement', rei, {
      resource: handbook,
      placement: inWorkshop,
    })
    expect(authority.latest(kensuke)).toBe('missing')
    expect(authority.latest(kensuke, rebuild)).toStrictEqual({
      revision: { token: 'rebuild-1', ordinal: 1 },
      body: 'Entry plug checklist',
    })
    authority.refuse(
      'readAttachment',
      kensuke,
      {
        reference: {
          resource: rebuild,
          revision: { token: 'rebuild-1', ordinal: 1 },
        },
        attachmentReference: 'diagram',
      },
      'missing',
    )
  })

  it('names the source only through an explicit choice', () => {
    const authority = published()
    expect(
      authority.run('forkResource', kensuke, forkRequest('public')),
    ).toMatchObject({ publicAttribution: originalPin })
    expect(authority.state.records.forks).toMatchObject([
      { publicAttribution: originalPin },
    ])
    expect(authority.facts('resource-lifecycle')).toMatchObject([
      { resource: rebuild, transition: 'fork' },
    ])
  })

  it.each([
    ['a reader without the permission', shinji],
    ['a manager without the permission', rei],
  ])('refuses a fork by %s', (_label, actor) => {
    published().refuse('forkResource', actor, forkRequest(), 'denied')
  })

  it('refuses a fork of a revision that the holder cannot read', () => {
    const authority = published()
    authority.edit('handbook-2', 'Second')
    authority.refuse(
      'forkResource',
      kensuke,
      {
        ...forkRequest(),
        source: { resource: handbook, revision: authority.head() },
      },
      'denied',
    )
    authority.run('leaveGroup', kensuke, { groupId: 'pilots' })
    authority.refuse('forkResource', kensuke, forkRequest(), 'denied')
  })

  it.each([
    ['no permission', { forkPermissions: [] }],
    ['no reservation', { forkReservations: [] }],
  ])('refuses a fork with %s', (_label, change) => {
    const authority = new Authority({ ...nervSeed, ...change }).grantSpaces(
      'g-workshop',
    )
    authority.share(inWorkshop)
    authority.deliver(inWorkshop)
    authority.refuse('forkResource', kensuke, forkRequest(), 'denied')
  })

  it('refuses a destination that is not reserved', () => {
    published().refuse(
      'forkResource',
      kensuke,
      { ...forkRequest(), destination: report },
      'denied',
    )
  })

  it('reads an exact pin with a successor present', () => {
    const authority = published()
    const successor = placementIn(workshop, 'successor') as typeof inWorkshop
    authority.share(successor, geofront)
    authority.deliver(successor, geofront)
    authority.edit('handbook-2', 'Second')
    authority.deliver(inWorkshop)
    expect(authority.exact(kensuke, original)).toStrictEqual({
      revision: original,
      body: 'Entry plug checklist',
    })
    expect(
      authority.run('assessSuccession', misato, {
        original: originalPin,
        destination: geofront,
      }),
    ).toStrictEqual({
      kind: 'succession-gated',
      original: originalPin,
      missing: [
        'source-acceptance',
        'destination-acceptance',
        'grant-review',
        'verified-private-continuity',
      ],
    })
  })

  it('keeps equal content in separate resources', () => {
    const authority = published()
    const equal = placementIn(workshop, 'report') as typeof inWorkshop
    authority.share(equal, report)
    const other = authority.publication(report)
    authority.edit('handbook-2', 'Second')
    expect(authority.publication(report)).toBe(other)
    expect(authority.latest(kensuke, report)).toBe('missing')
    authority.deliver(equal, report)
    expect(authority.latest(kensuke, report)).toMatchObject({
      body: 'Entry plug checklist',
    })
    expect(authority.publication().audience).toHaveLength(2)
  })
})

describe('scenario (h): a share needs authority over the resource', () => {
  const lab = 'at:space/did:plc:seele/zone.stratos.space.feed/lab'
  const inLab = {
    spaceUri: lab,
    placementUri: `${lab}/did:plc:seele/zone.stratos.feed.post/handbook`,
  }
  const kaworu = person('kaworu')
  const keel = person('keel')
  const unlisted = { sharedDid: nerv, resourceId: 'unlisted' }
  const labSeed = {
    ...nervSeed,
    memberships: [
      ...nervSeed.memberships,
      { ...memberOf(keel, [[lab, allRoles]]), groupId: 'bridge' },
    ],
  }
  const labGrants: Record<string, object> = {
    'd-kaworu': {
      kind: 'direct',
      grantee: kaworu,
      grant: { grantId: 'd-kaworu', generation: 1 },
      spaceUri: lab,
      roles: ['reader', 'publisher'],
    },
    'g-lab': {
      kind: 'group',
      groupId: 'bridge',
      grant: { grantId: 'g-lab', generation: 1 },
      spaceUri: lab,
      roles: allRoles,
    },
  }

  /** A published handbook beside the grants of an unrelated space. */
  function withLab(): Authority {
    const authority = new Authority(labSeed).grantSpaces(
      'g-workshop',
      'g-planning',
    )
    authority.world.grant = (_actor, { grantId }) => labGrants[grantId]
    authority.grantSpaces('d-kaworu', 'g-lab')
    authority.world.grant = newWorld().grant
    authority.share(inWorkshop)
    authority.deliver(inWorkshop)
    return authority
  }

  const shareOf = (resource: object) => ({
    resource,
    placement: inLab,
    operationId: 'foreign-share',
  })

  it.each([
    ['an unrelated publisher', kaworu],
    ['an unrelated manager', keel],
  ])('answers %s like a missing key and changes nothing', (_label, actor) => {
    const authority = withLab()
    const before = authority.state
    // A placed resource, an unplaced one and a missing key give one answer.
    for (const resource of [handbook, report, unlisted])
      authority.refuse('sharePlacement', actor, shareOf(resource), 'denied')

    expect(authority.latest(actor)).toBe('missing')
    const key = authority.key(inWorkshop)
    for (const forged of [
      key,
      { ...key, placement: inLab },
      { ...key, placement: inLab, resource: unlisted },
    ])
      authority.refuse('deliverPublication', actor, { key: forged }, 'denied')
    for (const resource of [handbook, unlisted]) {
      authority.refuse(
        'archiveResource',
        actor,
        { resource, operationId: 'foreign-archive' },
        'denied',
      )
      authority.refuse(
        'viewPlacementStatus',
        actor,
        { resource, placement: inLab },
        'denied',
      )
      authority.refuse(
        'unsharePlacement',
        actor,
        { resource, placement: inLab, operationId: 'foreign-unshare' },
        'denied',
      )
    }
    expect(authority.state).toBe(before)

    // The contributors of the resource keep their edit.
    authority.edit('handbook-2', 'Still ours')
    expect(authority.head().ordinal).toBe(2)
  })

  it('needs a target path even with authority over the resource', () => {
    withLab().refuse('sharePlacement', rei, shareOf(handbook), 'denied')
  })

  it('lets a holder of both paths add a further space', () => {
    const authority = withLab()
    authority.world.grant = () => ({
      ...labGrants['d-kaworu'],
      grantee: rei,
      grant: { grantId: 'd-rei', generation: 1 },
    })
    authority.grantSpaces('d-rei')
    authority.share(inLab)
    expect(authority.publication().audience).toHaveLength(2)
  })

  it('accepts authority from any one space that holds the resource', () => {
    // Maya has a path in the workshop and none in planning.
    const authority = published()
    authority.edit('handbook-2', 'Second')
    authority.run('deliverPublication', maya, {
      key: authority.key(inWorkshop),
    })
    authority.run('sharePlacement', maya, {
      resource: handbook,
      placement: placementIn(workshop, 'copy'),
      operationId: 'second-copy',
    })
    expect(authority.publication().audience).toHaveLength(3)
  })

  it('takes the seeded initial sharer only while nothing is placed', () => {
    const authority = new Authority().grantSpaces('g-workshop', 'g-planning')
    const first = { resource: report, placement: inWorkshop }
    // Maya expands the workshop audience, but the seed names Rei.
    authority.refuse(
      'sharePlacement',
      maya,
      { ...first, operationId: 'maya' },
      'denied',
    )
    authority.refuse(
      'sharePlacement',
      { ...rei, subjectId: 'impostor' },
      { ...first, operationId: 'impostor' },
      'denied',
    )
    // Maya is the initial sharer of a handbook that is placed elsewhere.
    authority.share(inPlanning)
    authority.refuse(
      'sharePlacement',
      maya,
      { resource: handbook, placement: inWorkshop, operationId: 'late' },
      'denied',
    )
    authority.share(placementIn(workshop, 'report'), report)
    expect(authority.publication(report).audience).toHaveLength(1)
  })

  it('gives the initial sharer no read, edit or governance right', () => {
    const authority = new Authority({
      ...nervSeed,
      forkPermissions: [{ holder: rei, resource: report }],
      forkReservations: [{ holder: rei, resource: rebuild }],
    })
    expect(authority.latest(rei, report)).toBe('missing')
    for (const name of ['reviewAudience', 'archiveResource'] as const)
      authority.refuse(
        name,
        rei,
        { resource: report, operationId: 'x' },
        'denied',
      )
    authority.refuse(
      'reviewRetention',
      rei,
      { scope: { kind: 'resource', resource: report } },
      'denied',
    )
    authority.refuse(
      'sharePlacement',
      rei,
      { resource: report, placement: inWorkshop, operationId: 'no-path' },
      'denied',
    )
    authority.refuse(
      'saveEdit',
      rei,
      { ...authority.draft('report-2', 'x', report), operationId: 'edit' },
      'denied',
    )
    const seeded = authority.head(report)
    authority.refuse(
      'deliverPublication',
      rei,
      {
        key: {
          resource: report,
          revision: seeded,
          placement: inWorkshop,
          grant: { grantId: 'audience-1', generation: 1 },
        },
      },
      'denied',
    )
    authority.refuse(
      'viewPlacementStatus',
      rei,
      { resource: report, placement: inWorkshop },
      'denied',
    )
    authority.refuse(
      'forkResource',
      rei,
      {
        source: { resource: report, revision: seeded },
        destination: rebuild,
        firstToken: 'rebuild-1',
        attribution: 'private',
        operationId: 'fork',
      },
      'denied',
    )
    authority.refuse('readAudit', rei, {}, 'denied')
  })
})

describe('scenario (i): a withdrawal names no hidden resource', () => {
  const gym = spaceOf('gym')
  const departureSeed = {
    ...nervSeed,
    memberships: [
      ...nervSeed.memberships,
      { ...memberOf(toji, [[gym, ['reader']]]), groupId: 'bridge' },
    ],
  }
  const isHandbook = (key: { resourceId: string }) =>
    key.resourceId === handbook.resourceId
  /** The same seed in a world that never had the handbook. */
  const withoutHandbook = {
    ...departureSeed,
    resources: departureSeed.resources.filter(
      ({ resource }) => !isHandbook(resource),
    ),
    lifecycles: departureSeed.lifecycles.filter(
      (entry) => !isHandbook(entry.resource as typeof handbook),
    ),
    repositoryHeads: departureSeed.repositoryHeads.map((head) => ({
      ...head,
      pins: [],
    })),
    retentionPolicies: departureSeed.retentionPolicies.slice(1),
    delegationGrants: [],
    forkPermissions: [],
    initialSharers: departureSeed.initialSharers.filter(
      ({ resource }) => !isHandbook(resource),
    ),
  }
  const tojiReadsPlanning = (authority: Authority) => {
    authority.world.grant = () => ({
      ...entitlements['d-toji'],
      spaceUri: planning,
    })
    authority.grantSpaces('d-toji')
  }

  /** Toji gains a reader path, then leaves an unrelated group. */
  function departure(authority: Authority) {
    tojiReadsPlanning(authority)
    expect(authority.latest(toji)).toBe('missing')
    const outcome = workflowOperations.leaveGroup(authority.state, toji, {
      groupId: 'bridge',
    })
    return outcome.kind === 'accepted'
      ? { kind: outcome.kind, value: outcome.value }
      : { kind: outcome.kind, reason: outcome.reason }
  }

  const absent = () =>
    departure(new Authority(withoutHandbook).grantSpaces('g-planning'))
  const placed = () => {
    const authority = new Authority(departureSeed).grantSpaces('g-planning')
    authority.share(inPlanning)
    return authority
  }

  it('answers a departure like a world without the resource', () => {
    const authority = placed()
    authority.deliver(inPlanning)
    authority.run('reviewRetention', misato, {
      scope: { kind: 'resource', resource: handbook },
    })
    authority.act('deleteResource', misato, { resource: handbook })

    const answer = departure(authority)

    expect(answer).toStrictEqual(absent())
    expect(answer).toStrictEqual({
      kind: 'accepted',
      value: { groupId: 'bridge', memberDid: toji.did },
    })
  })

  it('answers a departure the same before any delivery', () => {
    expect(departure(placed())).toStrictEqual(absent())
  })

  it('hides a deleted resource from editors and status readers', () => {
    const authority = published()
    const status = { resource: handbook, placement: inWorkshop }
    authority.run('viewPlacementStatus', rei, status)
    authority.review()
    authority.run('reviewRetention', misato, {
      scope: { kind: 'resource', resource: handbook },
    })
    authority.act('deleteResource', misato, { resource: handbook })
    authority.refuse('viewPlacementStatus', rei, status, 'denied')
    authority.refuse('reviewAudience', rei, { resource: handbook }, 'denied')
  })
})

describe('identity is the whole tuple', () => {
  const impostor = {
    kind: 'human',
    did: 'did:plc:impostor',
    subjectId: misato.subjectId,
  } as const
  const deletion = { kind: 'delete-repository' }

  it('does not take a keeper subject under another DID as that keeper', () => {
    const authority = new Authority()
    appoint(authority, ritsuko)
    authority.refuse(
      'proposeKeeperAction',
      impostor,
      proposal('by-impostor', deletion),
      'denied',
    )
    authority.run(
      'proposeKeeperAction',
      ritsuko,
      proposal('by-ritsuko', deletion),
    )
    authority.refuse(
      'approveKeeperAction',
      impostor,
      keeperRequest('by-ritsuko'),
      'denied',
    )
    authority.run(
      'proposeKeeperAction',
      misato,
      proposal('by-misato', deletion),
    )
    authority.refuse(
      'cancelKeeperAction',
      impostor,
      keeperRequest('by-misato'),
      'denied',
    )
    authority.refuse(
      'reviewRetention',
      impostor,
      { scope: { kind: 'resource', resource: handbook } },
      'denied',
    )

    // Verified evidence names Misato as the presenter.
    authority.world.evidence = {
      kind: 'operator-assisted',
      mandateId: 'second-did',
      repository: logbook,
      governanceVersion: 2,
      targetDid: misatoSecond.did,
      presenter: misato,
    }
    const recovery = {
      request: {
        operationId: 'recovery-by-impostor',
        repository: logbook,
        targetDid: misatoSecond.did,
        reason: 'access-lost',
      },
    }
    authority.refuse('restoreKeeper', impostor, recovery, 'denied')
    authority.run('restoreKeeper', misato, recovery)
  })

  it('does not delegate a resource of another shared DID with the same ID', () => {
    const grant = delegationFor('magi-edit', 'edit', 'personal', rei.did)
    const delegatedFor = (sharedDid: string) =>
      published({
        ...nervSeed,
        delegationGrants: [
          {
            ...grant,
            scope: { ...grant.scope, resource: { ...handbook, sharedDid } },
          },
        ],
      })
    delegatedFor(nerv).review(magi, magiEdit)
    delegatedFor('did:plc:seele').refuse(
      'reviewAudience',
      magi,
      { resource: handbook, delegation: magiEdit },
      'denied',
    )
  })
})

describe('state checks', () => {
  /** A running state that holds one row of each collection. */
  function busy() {
    const authority = published(twoRepositories)
    appoint(authority, ritsuko)
    authority.run('inviteMember', rei, asukaOffer())
    authority.run('reviewRetention', misato, {
      scope: { kind: 'resource', resource: handbook },
    })
    authority.act('deleteResource', misato, { resource: handbook })
    return laneStatesOf(authority.state)
  }
  type States = ReturnType<typeof busy>

  const twice = <T>(rows: readonly T[]): T[] => [...rows, rows[0]]
  const firstPublication = (
    state: States,
    change: (entry: States['publications'][number]) => object,
  ) => ({
    publications: [
      { ...state.publications[0], ...change(state.publications[0]) },
      ...state.publications.slice(1),
    ],
  })
  const firstGovernance = (
    state: States,
    change: (entry: States['governance'][number]) => object,
  ) => ({
    governance: [
      { ...state.governance[0], ...change(state.governance[0]) },
      ...state.governance.slice(1),
    ],
  })
  const groups = (state: States, change: object) => ({
    access: {
      ...state.access,
      groups: { ...state.access.groups, ...change },
    },
  })

  it('accepts a running state', () => {
    expect(stateViolations(busy())).toEqual([])
  })

  it('accepts rows that differ in one part of an identity', () => {
    const state = busy()
    const [member] = state.access.groups.memberships
    const [head] = state.resources
    expect(
      stateViolations({
        ...state,
        ...groups(state, {
          memberships: [
            ...state.access.groups.memberships,
            { ...member, groupId: 'bridge' },
          ],
        }),
        resources: [
          {
            ...head,
            attachments: [
              ...head.attachments,
              { reference: 'second', content: 'x' },
            ],
          },
        ],
      }),
    ).toEqual([])
  })

  it('reports a row that fails a lane state schema', () => {
    const state = busy()
    expect(
      stateViolations({ ...state, lifecycles: [{ status: 'active' }] }),
    ).toEqual(['invalid-state'])
    expect(stateViolations(undefined)).toEqual(['invalid-state'])
  })

  it.each<[string, (state: States) => object]>([
    [
      'duplicate-group-profile',
      (s) => groups(s, { groups: twice(s.access.groups.groups) }),
    ],
    [
      'duplicate-membership',
      (s) => groups(s, { memberships: twice(s.access.groups.memberships) }),
    ],
    [
      'duplicate-entitlement',
      (s) => groups(s, { activeGrants: twice(s.access.groups.activeGrants) }),
    ],
    [
      'duplicate-invitation',
      (s) => ({
        access: { ...s.access, invitations: twice(s.access.invitations) },
      }),
    ],
    ['duplicate-governance', (s) => ({ governance: twice(s.governance) })],
    [
      'duplicate-direct-keeper',
      (s) =>
        firstGovernance(s, (g) => ({ directKeepers: twice(g.directKeepers) })),
    ],
    [
      'duplicate-recovery-mandate',
      (s) =>
        firstGovernance(s, (g) => ({
          recoveryMandates: twice(g.recoveryMandates),
        })),
    ],
    [
      'duplicate-proposal',
      (s) => firstGovernance(s, (g) => ({ proposals: twice(g.proposals) })),
    ],
    ['duplicate-publication', (s) => ({ publications: twice(s.publications) })],
    [
      'duplicate-audience-placement',
      (s) => firstPublication(s, (p) => ({ audience: twice(p.audience) })),
    ],
    [
      'duplicate-revision-token',
      (s) =>
        firstPublication(s, ({ revisions: [first] }) => ({
          revisions: [
            first,
            { ...first, revision: { ...first.revision, ordinal: 2 } },
          ],
        })),
    ],
    [
      'duplicate-revision-ordinal',
      (s) =>
        firstPublication(s, ({ revisions: [first] }) => ({
          revisions: [
            first,
            { ...first, revision: { ...first.revision, token: 'other' } },
          ],
        })),
    ],
    ['duplicate-lifecycle', (s) => ({ lifecycles: twice(s.lifecycles) })],
    [
      'duplicate-tombstone-snapshot',
      (s) => ({ tombstones: [...s.tombstones, s.tombstones[1]] }),
    ],
    [
      'duplicate-repository-head',
      (s) => ({ repositoryHeads: twice(s.repositoryHeads) }),
    ],
    [
      'duplicate-deletion-record',
      (s) => ({
        tombstones: [
          { ...s.tombstones[0], deletions: twice(s.tombstones[0].deletions) },
          s.tombstones[1],
        ],
      }),
    ],
    [
      'duplicate-retention-policy',
      (s) => ({ retentionPolicies: twice(s.retentionPolicies) }),
    ],
    [
      'duplicate-delegation-grant',
      (s) => ({ delegationGrants: twice(s.delegationGrants) }),
    ],
    [
      'duplicate-integration-authority',
      (s) => ({ integrations: twice(s.integrations) }),
    ],
    [
      'duplicate-attachment',
      (s) => ({
        resources: [
          {
            ...s.resources[0],
            attachments: twice(s.resources[0].attachments),
          },
          ...s.resources.slice(1),
        ],
      }),
    ],
  ])('reports %s', (violation, change) => {
    const state = busy()
    expect(stateViolations({ ...state, ...change(state) })).toContain(violation)
  })

  it('reports a second subject of one member DID', () => {
    const state = busy()
    const [first] = state.access.groups.memberships
    const other = {
      ...first,
      member: { ...first.member, subjectId: 'other' },
    }
    expect(
      stateViolations({
        ...state,
        ...groups(state, {
          memberships: [...state.access.groups.memberships, other],
        }),
      }),
    ).toEqual(['duplicate-group-member-did'])
  })

  it('reports a second repository of one shared DID', () => {
    const state = busy()
    const [first] = state.governance
    const other = {
      ...first,
      repository: { ...first.repository, repositoryDid: 'did:plc:other' },
    }
    expect(stateViolations({ ...state, governance: [first, other] })).toEqual([
      'duplicate-shared-did-governance',
    ])
  })
})

const destinations = [rebuild, 'rebuild-2', 'rebuild-3'].map((entry) =>
  typeof entry === 'string' ? { sharedDid: nerv, resourceId: entry } : entry,
)
const modelHolders = [kensuke, rei]
const modelSeed = {
  ...nervSeed,
  governance: [
    {
      ...nervSeed.governance[0],
      recoveryMandates: [
        ...nervSeed.governance[0].recoveryMandates,
        { mandateId: 'toji', keeper: toji, operatorAssistance: 'enabled' },
      ],
    },
  ],
  forkDestinations: destinations.map(wholeResource),
  lifecycles: [handbook, report, geofront, ...destinations].map(lifecycleFor),
  retentionPolicies: [
    ...nervSeed.retentionPolicies,
    policyFor({ kind: 'resource', resource: report }),
  ],
  forkPermissions: modelHolders.flatMap((holder) =>
    [handbook, report].map((resource) => ({ holder, resource })),
  ),
  forkReservations: modelHolders.flatMap((holder) =>
    destinations.map((resource) => ({ holder, resource })),
  ),
  initialSharers: [
    ...nervSeed.initialSharers,
    ...destinations
      .filter((resource) => resource.resourceId !== rebuild.resourceId)
      .map((resource) => ({ holder: rei, resource })),
  ],
}

interface Step {
  readonly operation: number
  readonly picks: readonly number[]
  readonly fault: number
  readonly junk: unknown
}

type Pick = <T>(rows: readonly T[]) => T | undefined
interface Generated {
  readonly actor: unknown
  readonly request: Record<string, unknown>
}
interface Context {
  readonly state: WorkflowState
  readonly world: World
  readonly pick: Pick
  /** True in most calls. The rest probe an unauthorized or stale value. */
  readonly usually: () => boolean
  readonly id: () => string
}

const people = [
  rei,
  maya,
  asuka,
  kensuke,
  shinji,
  toji,
  misato,
  ritsuko,
  misatoSecond,
]
const anyActor = [...people, magi, melchior, dummyPlug]
const readers = [rei, rei, kensuke, shinji, maya, asuka, toji]
const modelPlacements = [workshop, planning].flatMap((space) =>
  ['handbook', 'report', 'rebuild'].map((rkey) => placementIn(space, rkey)),
)

function expected<T>(context: Context, likely: T, others: readonly unknown[]) {
  return context.usually() ? likely : context.pick(others)
}

const keepersOf = (context: Context) =>
  context.state.governance[0].directKeepers
const keeper = (context: Context) =>
  expected(context, context.pick(keepersOf(context)), people)
const activeAudiences = (context: Context) =>
  context.state.publications.flatMap(({ resource, audience }) =>
    audience.map((entry) => ({ resource, ...entry })),
  )
const confirmedBindings = (context: Context) =>
  context.state.publications.flatMap(({ confirmed }) => confirmed)
const pins = (context: Context) =>
  confirmedBindings(context).map(({ resource, revision }) => ({
    resource,
    revision,
  }))
const somePin = (context: Context) =>
  expected(context, context.pick(pins(context)) ?? originalPin, [
    originalPin,
    { resource: report, revision: { token: 'report-1', ordinal: 1 } },
    { resource: rebuild, revision: original },
  ]) as typeof originalPin
const someResource = (context: Context) =>
  context.pick([handbook, handbook, report, geofront, ...destinations])
const sharedResource = (context: Context) =>
  expected(
    context,
    context.pick(activeAudiences(context))?.resource ?? handbook,
    [report, rebuild],
  )

function pendingProposals(context: Context) {
  const [governance] = context.state.governance
  return governance.proposals.filter(
    (entry) =>
      entry.status === 'pending' &&
      entry.intent.governanceVersion === governance.governanceVersion,
  )
}

function proposalCall(
  context: Context,
  actorFor: (entry: ReturnType<typeof pendingProposals>[number]) => unknown,
  ready: (entry: ReturnType<typeof pendingProposals>[number]) => boolean,
): Generated {
  const pending = pendingProposals(context)
  const preferred = pending.filter(ready)
  const entry = context.pick(preferred.length > 0 ? preferred : pending)
  return {
    actor: expected(context, entry && actorFor(entry), anyActor),
    request: {
      repository: logbook,
      proposalId: entry?.intent.proposalId ?? 'none',
      operationId: context.id(),
    },
  }
}

const personFor = (did: string | undefined) =>
  people.find((entry) => entry.did === did)

function editorCall(context: Context) {
  const actor = context.pick([rei, rei, rei, maya, asuka, magi, melchior])
  const delegation =
    actor === magi
      ? context.pick([magiEdit, magiEdit, magiPublish])
      : actor === melchior
        ? adoptedEdit
        : undefined
  return { actor, delegation }
}

function mediaCall(context: Context): Generated {
  const seeded = context.usually() ? originalPin : somePin(context)
  return {
    actor: context.pick(readers),
    request: {
      reference: seeded,
      attachmentReference: expected(context, 'diagram', ['other']),
    },
  }
}

function invitationCall(
  context: Context,
  actorFor: (recipientDid: string | undefined) => unknown,
): Generated {
  const { invitations } = context.state.access
  const open = invitations.filter(({ status }) => status === 'pending')
  const invitation = context.pick(open.length > 0 ? open : invitations)
  return {
    actor: expected(context, actorFor(invitation?.recipientDid), anyActor),
    request: { invitationId: invitation?.invitationId ?? 'none' },
  }
}

const generators: Record<
  WorkflowOperationName,
  (context: Context) => Generated
> = {
  grantSpaceAccess: (context) => {
    const active = context.state.access.groups.activeGrants.map(
      ({ grant }) => grant.grantId,
    )
    const missing = ['g-workshop', 'g-planning', 'g-extra', 'd-toji'].filter(
      (id) => !active.includes(id),
    )
    return {
      actor: expected(context, rei, anyActor),
      request: {
        reference: {
          grantId: context.pick(missing) ?? 'g-workshop',
          generation: 1,
        },
        operationId: context.id(),
      },
    }
  },
  withdrawSpaceAccess: (context) => ({
    actor: expected(context, rei, anyActor),
    request: {
      reference: context.pick(context.state.access.groups.activeGrants)
        ?.grant ?? { grantId: 'none', generation: 1 },
      operationId: context.id(),
    },
  }),
  inviteMember: (context) => ({
    actor: expected(context, rei, anyActor),
    request: {
      offer: {
        invitationId: context.id(),
        recipientDid: context.pick([asuka, toji, ritsuko, misato])?.did,
        groupId: 'pilots',
        permissions: [
          { spaceUri: workshop, role: 'contributor' },
          { spaceUri: context.pick([workshop, planning]), role: 'reader' },
        ],
        expiresAtMs: expected(context, 2_000, [500]),
      },
    },
  }),
  revokeInvitation: (context) => invitationCall(context, () => rei),
  previewInvitation: (context) => invitationCall(context, personFor),
  acceptInvitation: (context) => {
    const review = context.pick(
      context.state.records.invitationReviews.filter((entry) =>
        context.state.access.invitations.some(
          (invitation) =>
            invitation.invitationId === entry.preview.invitationId &&
            invitation.status === 'pending',
        ),
      ),
    )
    if (!review) return invitationCall(context, personFor)
    return {
      actor: expected(context, review.actor, anyActor),
      request: { invitationId: review.preview.invitationId },
    }
  },
  leaveGroup: (context) => {
    const others = context.state.access.groups.memberships
      .map(({ member }) => member)
      .filter(({ did }) => did !== rei.did)
    return {
      actor: context.pick<unknown>(context.usually() ? others : anyActor),
      request: { groupId: 'pilots' },
    }
  },
  changeMemberRoles: (context) => ({
    actor: expected(context, rei, anyActor),
    request: {
      groupId: 'pilots',
      memberDid: context.pick(context.state.access.groups.memberships)?.member
        .did,
      spaceUri: context.pick([workshop, planning]),
      roles: context.pick([
        ['reader'],
        ['reader', 'contributor'],
        ['contributor', 'publisher'],
        allRoles,
        [],
      ]),
    },
  }),
  viewGroup: (context) => ({
    actor: context.pick(anyActor),
    request: { groupId: expected(context, 'pilots', ['other']) },
  }),
  proposeKeeperAction: (context) => {
    const target = context.pick([ritsuko, toji, misato, rei, maya])
    return {
      actor: keeper(context),
      request: {
        repository: logbook,
        proposalId: context.id(),
        operationId: context.id(),
        action: context.pick([
          { kind: 'appoint-keeper', targetDid: target?.did },
          { kind: 'appoint-keeper', targetDid: target?.did },
          { kind: 'appoint-keeper', targetDid: target?.did },
          { kind: 'remove-keeper', targetDid: target?.did },
          { kind: 'transfer-stewardship', targetDid: target?.did },
          { kind: 'delete-repository' },
        ]),
        expiresAtMs: expected(context, 5_500, [10, 50_000]),
      },
    }
  },
  approveKeeperAction: (context) =>
    proposalCall(
      context,
      (entry) =>
        context.pick(
          keepersOf(context).filter(({ did }) => did !== entry.proposer.did),
        ),
      (entry) => !entry.approver,
    ),
  acceptKeeperAppointment: (context) =>
    proposalCall(
      context,
      (entry) =>
        personFor(
          'targetDid' in entry.intent.action
            ? entry.intent.action.targetDid
            : undefined,
        ),
      (entry) =>
        entry.intent.action.kind === 'appoint-keeper' && !entry.acceptance,
    ),
  cancelKeeperAction: (context) =>
    proposalCall(
      context,
      (entry) => entry.proposer,
      () => true,
    ),
  executeKeeperAction: (context) =>
    proposalCall(
      context,
      (entry) => entry.proposer,
      (entry) => !!entry.acceptance || !!entry.approver,
    ),
  restoreKeeper: (context) => {
    const [governance] = context.state.governance
    const absent = governance.recoveryMandates.filter(
      ({ keeper: named }) =>
        !governance.directKeepers.some(({ did }) => did === named.did),
    )
    const mandate = context.pick(
      absent.length > 0 ? absent : governance.recoveryMandates,
    )!
    const actor = context.pick(people)
    context.world.evidence = expected(
      context,
      {
        kind: expected(context, 'designated', ['operator-assisted']),
        mandateId: mandate.mandateId,
        repository: logbook,
        governanceVersion: governance.governanceVersion,
        targetDid: mandate.keeper.did,
        presenter: actor,
      },
      [undefined],
    )
    return {
      actor,
      request: {
        request: {
          operationId: context.id(),
          repository: logbook,
          targetDid: mandate.keeper.did,
          reason: context.pick(['access-lost', 'identity-compromised']),
        },
      },
    }
  },
  sharePlacement: (context) => {
    const resource = someResource(context)!
    const free = modelPlacements.filter(
      (placement) =>
        !activeAudiences(context).some(
          (entry) => entry.placement.placementUri === placement.placementUri,
        ),
    )
    return {
      actor: expected(context, rei, anyActor),
      request: {
        resource,
        placement: context.pick(free) ?? inWorkshop,
        operationId: context.id(),
      },
    }
  },
  unsharePlacement: (context) => {
    const entry = context.pick(activeAudiences(context))
    return {
      actor: expected(context, rei, anyActor),
      request: {
        resource: entry?.resource ?? handbook,
        placement: entry?.placement ?? inWorkshop,
        operationId: context.id(),
      },
    }
  },
  reviewAudience: (context) => {
    const { actor, delegation } = editorCall(context)
    return {
      actor,
      request: { resource: sharedResource(context), delegation },
    }
  },
  saveEdit: (context) => {
    const current = context.state.records.audienceReviews.filter((review) =>
      context.state.publications.some(
        (entry) =>
          entry.resource.resourceId === review.resource.resourceId &&
          entry.audienceVersion === review.audienceVersion,
      ),
    )
    const review = context.pick(current)
    const editor = editorCall(context)
    const actor = (review?.attribution.actor ?? editor.actor)!
    const resource = review?.resource ?? handbook
    const publication = context.state.publications.find(
      (entry) => entry.resource.resourceId === resource.resourceId,
    )!
    return {
      actor: expected(context, actor, anyActor),
      request: {
        resource,
        expectedHead: expected(context, publication.head.revision, [original]),
        audienceVersion: publication.audienceVersion,
        token: expected(context, context.id(), ['handbook-1']),
        content: context.pick(['Entry plug checklist', 'Revised', '']),
        operationId: context.id(),
        delegation:
          actor.kind === 'application'
            ? actor.appId === 'magi'
              ? magiEdit
              : adoptedEdit
            : undefined,
      },
    }
  },
  deliverPublication: (context) => {
    const ready = context.state.publications.flatMap((publication) =>
      publication.audience.flatMap((entry) =>
        publication.intents
          .filter(
            (intent) =>
              intent.status !== 'successful' &&
              intent.key.grant.grantId === entry.grant.grantId,
          )
          .slice(0, 1),
      ),
    )
    const all = context.state.publications.flatMap(({ intents }) => intents)
    const intent = context.pick(
      context.usually() && ready.length > 0 ? ready : all,
    )
    const actor = context.pick([rei, rei, rei, maya, magi, shinji])
    return {
      actor,
      request: {
        key: intent?.key ?? {
          resource: handbook,
          revision: original,
          placement: inWorkshop,
          grant: magiEdit,
        },
        delegation: actor === magi ? magiPublish : undefined,
      },
    }
  },
  viewPlacementStatus: (context) => {
    const entry = context.pick(activeAudiences(context))
    return {
      actor: expected(context, rei, anyActor),
      request: {
        resource: entry?.resource ?? handbook,
        placement: entry?.placement ?? inWorkshop,
      },
    }
  },
  readLatest: (context) => ({
    actor: context.pick(readers),
    request: { resource: somePin(context).resource },
  }),
  readRevision: (context) => ({
    actor: context.pick(readers),
    request: { reference: somePin(context) },
  }),
  readAttachment: mediaCall,
  readPreview: mediaCall,
  readLinked: (context) => ({
    actor: context.pick(readers),
    request: { target: somePin(context) },
  }),
  archiveResource: (context) => ({
    actor: expected(context, rei, anyActor),
    request: { resource: sharedResource(context), operationId: context.id() },
  }),
  restoreArchive: (context) => {
    const archivedRows = context.state.lifecycles.filter(
      ({ status }) => status === 'archived',
    )
    return {
      actor: expected(context, rei, anyActor),
      request: {
        resource: context.pick(archivedRows)?.resource ?? handbook,
        operationId: context.id(),
      },
    }
  },
  reviewRetention: (context) => ({
    actor: keeper(context),
    request: {
      scope: context.pick(modelSeed.retentionPolicies)?.scope,
    },
  }),
  deleteResource: (context) => {
    const review = context.pick(
      context.state.records.retentionReviews.filter(
        ({ disclosure }) => disclosure.policy.scope.kind === 'resource',
      ),
    )
    const scope = review?.disclosure.policy.scope
    return {
      actor: expected(context, review?.actor ?? misato, anyActor),
      request: {
        resource: scope?.kind === 'resource' ? scope.resource : handbook,
        operationId: context.id(),
      },
    }
  },
  restoreBackup: (context) => ({
    actor: expected(context, dummyPlug, anyActor),
    request: {
      capture: {
        resource: someResource(context),
        status: context.pick(['active', 'archived']),
      },
    },
  }),
  requestPrivacy: (context) => ({
    actor: context.pick(people),
    request: { resource: someResource(context) },
  }),
  forkResource: (context) => {
    const sources = pins(context).filter(({ resource }) =>
      ['handbook', 'report'].includes(resource.resourceId),
    )
    const unused = destinations.filter(
      (resource) =>
        !context.state.publications.some(
          (entry) => entry.resource.resourceId === resource.resourceId,
        ),
    )
    return {
      actor: expected(context, context.pick(modelHolders), anyActor),
      request: {
        source: context.pick(sources) ?? originalPin,
        destination: context.pick(unused) ?? rebuild,
        firstToken: context.id(),
        attribution: context.pick(['private', 'public']),
        operationId: context.id(),
      },
    }
  },
  changeRepositoryHost: (context) => {
    const [head] = context.state.repositoryHeads
    context.world.handover = expected(
      context,
      {
        kind: 'source-fenced-destination-ready',
        sharedDid: nerv,
        sourceHost: head.writableHost,
        sourceGeneration: head.generation,
        destinationHost: `https://${context.id()}.example`,
      },
      [undefined],
    )
    return { actor: keeper(context), request: { sharedDid: nerv } }
  },
  assessSuccession: (context) => ({
    actor: keeper(context),
    request: {
      original: somePin(context),
      destination: context.pick([geofront, report]),
    },
  }),
  readAudit: (context) => ({ actor: context.pick(people), request: {} }),
}

/** Setup operations run more often. Operations that end work run less often. */
const weights: Partial<Record<WorkflowOperationName, number>> = {
  grantSpaceAccess: 5,
  sharePlacement: 5,
  deliverPublication: 7,
  reviewAudience: 4,
  saveEdit: 3,
  inviteMember: 2,
  previewInvitation: 2,
  acceptInvitation: 2,
  proposeKeeperAction: 2,
  approveKeeperAction: 2,
  acceptKeeperAppointment: 2,
  executeKeeperAction: 2,
  reviewRetention: 2,
  forkResource: 2,
}
const weighted = (Object.keys(workflowOperations) as Name[]).flatMap((name) =>
  Array.from({ length: weights[name] ?? 1 }, () => name),
)

/** Break one part of a call or of the environment with plain data. */
function injectFault(
  step: Step,
  world: World,
  call: Generated,
): { actor: unknown; request: unknown } {
  const keys = Object.keys(call.request)
  const key = keys[step.picks[0] % keys.length]
  switch (step.fault) {
    case 0:
      return { ...call, actor: step.junk }
    case 1:
      return { ...call, request: step.junk }
    case 2:
      return { ...call, request: { ...call.request, [key]: step.junk } }
    case 3: {
      const target = call.request[key]
      const inner = Object.keys((target ?? {}) as object)
      const field = inner[step.picks[1] % inner.length]
      return {
        ...call,
        request: {
          ...call.request,
          [key]: { ...(target as object), [field]: step.junk },
        },
      }
    }
    case 4:
      world.nowMs = step.junk
      return call
    case 5:
      world.outcome = step.junk
      world.evidence = step.junk
      world.handover = step.junk
      world.grant = () => step.junk
      world.withdrawal = () => step.junk
      return call
    default:
      return call
  }
}

const stepArbitrary: fc.Arbitrary<Step> = fc.record({
  operation: fc.nat(),
  picks: fc.array(fc.nat(), { minLength: 12, maxLength: 12 }),
  // Six faults. The other values keep the call as generated.
  fault: fc.integer({ min: 0, max: 39 }),
  junk: fc.jsonValue({ maxDepth: 2 }),
})

type Counts = Map<Name, { ran: number; accepted: number }>

function runSequence(steps: readonly Step[], counts: Counts): void {
  const authority = new Authority(modelSeed)
  let sequence = 0
  for (const step of steps) {
    let cursor = 1
    const next = () => step.picks[cursor++ % step.picks.length]
    const world = authority.world
    Object.assign(world, newWorld())
    world.outcome = next() % 4 === 0 ? 'failed' : 'successful'
    const context: Context = {
      state: authority.state,
      world,
      pick: (rows) => rows[next() % rows.length],
      usually: () => next() % 8 !== 0,
      id: () => `model-${++sequence}`,
    }
    const name = weighted[step.operation % weighted.length]
    const call = injectFault(step, world, generators[name](context))
    const before = authority.state
    const outcome = workflowOperations[name](before, call.actor, call.request)
    const count = counts.get(name) ?? { ran: 0, accepted: 0 }
    counts.set(name, count)
    count.ran += 1
    if (outcome.kind === 'refused') {
      expect(outcome.state, name).toBe(before)
      continue
    }
    count.accepted += 1
    if (outcome.state !== before)
      expect(stateViolations(laneStatesOf(outcome.state)), name).toEqual([])
    authority.state = outcome.state
  }
}

describe('model', () => {
  it('keeps every lane state valid across random operation sequences', () => {
    const counts: Counts = new Map()
    fc.assert(
      fc.property(
        fc.array(stepArbitrary, {
          minLength: 150,
          maxLength: 150,
        }),
        (steps) => runSequence(steps, counts),
      ),
      { seed: 1_995, numRuns: 200, endOnFailure: true },
    )
    const names = Object.keys(workflowOperations) as Name[]
    if (process.env.MODEL_COUNTS)
      process.stdout.write(
        `${names
          .map((name) => {
            const { ran = 0, accepted = 0 } = counts.get(name) ?? {}
            return `${name}\t${ran}\t${accepted}`
          })
          .join('\n')}\n`,
      )
    for (const name of names) {
      expect(counts.get(name)?.ran, name).toBeGreaterThanOrEqual(100)
      expect(counts.get(name)?.accepted, name).toBeGreaterThanOrEqual(10)
    }
  }, 55_000)
})
