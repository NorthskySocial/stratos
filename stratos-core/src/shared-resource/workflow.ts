/**
 * The offline shared-resource workflow: one in-memory authority that composes
 * the six lanes. It is an internal, tested entry point and not a service.
 *
 * Each operation takes the state, an authenticated actor and a plain-data
 * request. A refusal returns the identical state. The workflow builds every
 * authority value from lane state. External evidence comes from the
 * environment given at start, never from a request.
 */
import { z } from 'zod'
import { parseRecordUri } from '../spaces/domain.js'
import { allowsDelegatedAction } from './applications/authority.js'
import type {
  CurrentAuthorityScope,
  DelegatedAction,
} from './applications/authority.js'
import { createAuditFact, viewAudit } from './applications/audit.js'
import type { AuditFact, AuditReadScope } from './applications/audit.js'
import { sameGrant } from './applications/types.js'
import {
  addEntitlement,
  canManageMembership,
  changeMembershipRoles,
  currentAccessPaths,
  emptyGroupState,
  leaveGroup as leaveMembership,
  viewGroup as viewGroupProfile,
  withdrawEntitlement,
} from './groups/grants.js'
import {
  acceptInvitation as acceptOffer,
  issueInvitation,
  previewInvitation as previewOffer,
  revokeInvitation as revokeOffer,
} from './groups/invitations.js'
import type {
  GroupView,
  HumanActor,
  InvitationPreview,
  InvitationState,
  MembershipNotice,
  SpaceEntitlement,
} from './groups/types.js'
import {
  buildPublicationView,
  readAttachment as readAttachmentContent,
  readExactRevision,
  readLatestRevision,
  readLinkedRevision,
  readPreview as readAttachmentPreview,
} from './identity/resolution.js'
import type { ResolutionInputs, VisibleRevision } from './identity/types.js'
import {
  acceptAppointment,
  approve,
  cancel,
  execute,
  propose,
} from './keepers/proposals.js'
import { restoreKeeper as restoreNamedKeeper } from './keepers/recovery.js'
import type { KeeperRestoration } from './keepers/recovery.js'
import {
  sameHuman,
  sameRepository,
  type GovernanceEvent,
  type GovernanceResult,
  type KeeperGovernance,
  type ProposalIntent,
  type RepositoryScope,
} from './keepers/types.js'
import {
  assessSuccession as assessLaneSuccession,
  changeRepositoryHost as changeHost,
  forkResource as createFork,
} from './lifecycle/portability.js'
import type {
  ForkedResource,
  RepositoryHead,
  SuccessionOutcome,
} from './lifecycle/portability.js'
import {
  archiveResource as archive,
  consumeAccessChange,
  deleteRepository,
  deleteResource as deleteOneResource,
  discloseRetention,
  lifecyclePolicy,
  requestPersonalPrivacy,
  restoreArchive as restoreArchived,
  restoreCapturedResource,
} from './lifecycle/transitions.js'
import type { RetentionDisclosure } from './lifecycle/transitions.js'
import type {
  DeletionRecord,
  DeletionScope,
  MemberReadPath,
  PersonalPrivacyRequest,
  ResourceKey,
  ResourceLifecycle,
  TombstoneSnapshot,
} from './lifecycle/types.js'
import {
  checkDelivery,
  recordDelivery,
  sameAudienceGrant,
  type DeliveryResult,
  samePlacement,
  sameResource,
  sameRevision,
  viewPlacementStatus as viewStatus,
  type PlacementDeliveryStatus,
} from './publication/delivery.js'
import {
  saveEdit as saveDraft,
  sharePlacement as addAudience,
  startPublication,
  unsharePlacement as removeAudience,
} from './publication/edits.js'
import type {
  Actor,
  Attribution,
  AudienceGrant,
  AudienceReview,
  ConfirmedPublication,
  DeliveryKey,
  Grant,
  Placement,
  PublicationState,
  Revision,
} from './publication/types.js'
import * as seam from './schema.js'

/**
 * External evidence. The workflow calls these and parses every answer. They
 * stand for services that this offline model does not have.
 */
export interface Environment {
  readonly readNowMs: () => unknown
  /** The space authority decides each space grant for the authenticated actor. */
  readonly authorizeSpaceGrant: (actor: HumanActor, reference: Grant) => unknown
  readonly authorizeGrantWithdrawal: (
    actor: HumanActor,
    entitlement: SpaceEntitlement,
  ) => unknown
  readonly attemptDelivery: (key: DeliveryKey) => unknown
  readonly verifyRecovery: (actor: Actor, request: unknown) => unknown
  readonly readHostHandover: (sharedDid: string) => unknown
}

export interface SpaceGrantChange {
  readonly actor: HumanActor
  readonly operationId: string
  readonly reference: Grant
  readonly spaceUri: string
  readonly result: 'added' | 'removed'
}

export interface ForkRecord {
  readonly resource: ResourceKey
  /** Private lineage. Reads never return it. */
  readonly privateProvenance: ForkedResource['privateProvenance']
  readonly publicAttribution?: ForkedResource['publicAttribution']
}

export interface RecoveryRecord {
  readonly actor: Actor
  readonly restoration: KeeperRestoration
}

/** The only answer of a departure. It names no resource. */
export interface Departure {
  readonly groupId: string
  readonly memberDid: string
}

/** The lane 005 result after a withdrawal. No operation returns it. */
export interface RemainingAccess {
  readonly actor: HumanActor
  readonly paths: readonly MemberReadPath[]
}

/** What the workflow showed or did. Lanes store none of it. */
export interface WorkflowRecords {
  readonly invitationReviews: readonly {
    readonly actor: HumanActor
    readonly preview: InvitationPreview
  }[]
  readonly audienceReviews: readonly AudienceReview[]
  readonly retentionReviews: readonly {
    readonly actor: HumanActor
    readonly disclosure: Extract<
      RetentionDisclosure,
      { kind: 'retention-disclosed' }
    >
  }[]
  readonly operationIds: readonly string[]
  readonly audienceGrantCount: number
  readonly spaceGrantChanges: readonly SpaceGrantChange[]
  readonly notices: readonly MembershipNotice[]
  readonly recoveries: readonly RecoveryRecord[]
  readonly forks: readonly ForkRecord[]
  readonly remainingAccess: readonly RemainingAccess[]
  readonly shares: readonly {
    readonly grant: Grant
    readonly operationId: string
  }[]
  readonly privacyRequests: readonly PersonalPrivacyRequest[]
}

export interface WorkflowState {
  readonly environment: Environment
  readonly seed: seam.Seed
  readonly access: InvitationState
  readonly governance: readonly KeeperGovernance[]
  readonly publications: readonly PublicationState[]
  readonly lifecycles: readonly ResourceLifecycle[]
  readonly tombstones: readonly TombstoneSnapshot[]
  readonly repositoryHeads: readonly RepositoryHead[]
  readonly auditFacts: readonly AuditFact[]
  readonly records: WorkflowRecords
}

export type RefusalReason =
  | 'invalid-request'
  | 'denied'
  | 'missing'
  | 'unavailable-dependency'
  | 'duplicate-operation'
  | 'review-required'
  | 'conflict'
  | 'frozen'
  | 'invalid-revision'
  | 'invalid-grant'
  | 'stale-grant'
  | 'invalid-version'
  | 'discarded-stale'
  | 'out-of-order'
  | 'already-delivered'
  | 'unknown-intent'
  | 'rejected'
  | 'unchanged'
  | 'policy-decision-required'
  | 'retention-unavailable'

export type Outcome<Value = unknown> =
  | {
      readonly kind: 'accepted'
      readonly state: WorkflowState
      readonly value: Value
    }
  | {
      readonly kind: 'refused'
      readonly state: WorkflowState
      readonly reason: RefusalReason
    }

export type Operation<Value = unknown> = (
  state: WorkflowState,
  actor: unknown,
  request: unknown,
) => Outcome<Value>

function accepted<Value>(state: WorkflowState, value: Value): Outcome<Value> {
  return { kind: 'accepted', state, value }
}

function refused<Value = never>(
  state: WorkflowState,
  reason: RefusalReason,
): Outcome<Value> {
  return { kind: 'refused', state, reason }
}

/** Parse a value and use it. A value that fails supplies nothing. */
function query<A, R>(
  schema: z.ZodType<A>,
  value: unknown,
  use: (parsed: A) => R,
): R | undefined {
  const parsed = schema.safeParse(value)
  return parsed.success ? use(parsed.data) : undefined
}

/** Parse a value at a crossing. A failure refuses with the identical state. */
function enter<A, V>(
  state: WorkflowState,
  schema: z.ZodType<A>,
  value: unknown,
  use: (parsed: A) => Outcome<V>,
): Outcome<V> {
  return query(schema, value, use) ?? refused(state, 'invalid-request')
}

interface Call<A, R> {
  readonly state: WorkflowState
  readonly actor: A
  readonly request: R
  readonly nowMs: number
}

function operation<A, R, V>(
  actorSchema: z.ZodType<A>,
  requestSchema: z.ZodType<R>,
  run: (call: Call<A, R>) => Outcome<V>,
): Operation<V> {
  return (state, actor, request) =>
    enter(state, actorSchema, actor, (parsedActor) =>
      enter(state, requestSchema, request, (parsedRequest) =>
        enter(
          state,
          seam.instantSchema,
          state.environment.readNowMs(),
          (nowMs) =>
            run({
              state,
              actor: parsedActor,
              request: parsedRequest,
              nowMs,
            }),
        ),
      ),
    )
}

/** An operation that records audit facts runs once per operation ID. */
function once<V>(
  state: WorkflowState,
  operationId: string,
  run: () => Outcome<V>,
): Outcome<V> {
  if (state.records.operationIds.includes(operationId))
    return refused(state, 'duplicate-operation')
  const outcome = run()
  if (outcome.kind === 'refused') return outcome
  return accepted(
    withRecords(outcome.state, {
      operationIds: [...outcome.state.records.operationIds, operationId],
    }),
    outcome.value,
  )
}

function withRecords(
  state: WorkflowState,
  change: Partial<WorkflowRecords>,
): WorkflowState {
  return { ...state, records: { ...state.records, ...change } }
}

function replace<T>(rows: readonly T[], previous: T, next: T): readonly T[] {
  return rows.map((row) => (row === previous ? next : row))
}

/** Add lane 006 facts. A fact that fails the seam refuses the operation. */
function audited<V>(
  original: WorkflowState,
  next: WorkflowState,
  inputs: readonly unknown[],
  value: V,
): Outcome<V> {
  return enter(
    original,
    z.array(seam.createAuditFactArgs),
    inputs.map((input) => ({ input })),
    (calls) =>
      accepted(
        {
          ...next,
          auditFacts: [
            ...next.auditFacts,
            ...calls.map(({ input }) => createAuditFact(input)),
          ],
        },
        value,
      ),
  )
}

function publicationOf(
  state: WorkflowState,
  resource: ResourceKey,
): PublicationState | undefined {
  return state.publications.find((entry) =>
    sameResource(entry.resource, resource),
  )
}

function lifecycleOf(
  state: WorkflowState,
  resource: ResourceKey,
): ResourceLifecycle | undefined {
  return state.lifecycles.find((entry) =>
    sameResource(entry.resource, resource),
  )
}

function tombstonesOf(
  state: WorkflowState,
  sharedDid: string,
): TombstoneSnapshot | undefined {
  return state.tombstones.find((entry) => entry.sharedDid === sharedDid)
}

function governanceOf(
  state: WorkflowState,
  repository: RepositoryScope,
): KeeperGovernance | undefined {
  return state.governance.find((entry) =>
    sameRepository(entry.repository, repository),
  )
}

function isKeeper(
  state: WorkflowState,
  actor: HumanActor,
  sharedDid: string,
): boolean {
  return state.governance.some(
    (entry) =>
      entry.repository.sharedDid === sharedDid &&
      entry.directKeepers.some((keeper) => sameHuman(keeper, actor)),
  )
}

function scopeDid(scope: DeletionScope): string {
  return scope.kind === 'resource' ? scope.resource.sharedDid : scope.sharedDid
}

function hasPath(
  state: WorkflowState,
  actor: Actor,
  spaceUri: string,
  action: 'read' | 'contribute' | 'publish' | 'expand-audience',
): boolean {
  return (
    currentAccessPaths(state.access.groups, actor, spaceUri, action).length > 0
  )
}

function managesSpace(
  state: WorkflowState,
  actor: HumanActor,
  spaceUri: string,
): boolean {
  return state.access.groups.groups.some(({ groupId }) =>
    canManageMembership(state.access.groups, actor, groupId, spaceUri),
  )
}

function namesFixture(
  fixtures: seam.Seed['forkPermissions'],
  actor: HumanActor,
  resource: ResourceKey,
): boolean {
  return fixtures.some(
    (entry) =>
      sameHuman(entry.holder, actor) && sameResource(entry.resource, resource),
  )
}

/**
 * A share needs an audience path in the target space and authority over the
 * resource. That authority is an audience path where the resource is already
 * placed. A resource with no placement takes its seeded initial sharer.
 */
function mayShare(
  state: WorkflowState,
  actor: HumanActor,
  publication: PublicationState,
  target: Placement,
): boolean {
  const expands = ({ spaceUri }: Placement) =>
    hasPath(state, actor, spaceUri, 'expand-audience')
  const holdsResource =
    publication.audience.length > 0
      ? publication.audience.some(({ placement }) => expands(placement))
      : namesFixture(state.seed.initialSharers, actor, publication.resource)
  return holdsResource && expands(target)
}

function managesResource(
  state: WorkflowState,
  actor: HumanActor,
  publication: PublicationState,
): boolean {
  return publication.audience.some(({ placement }) =>
    managesSpace(state, actor, placement.spaceUri),
  )
}

/** One subject per DID. Two subjects for a DID supply no identity. */
function issuerIdentity(
  state: WorkflowState,
  did: string,
): HumanActor | undefined {
  const { memberships, activeGrants } = state.access.groups
  const known = [
    ...memberships.map(({ member }) => member),
    ...activeGrants
      .filter((entry) => entry.kind === 'direct')
      .map(({ grantee }) => grantee),
  ].filter((human) => human.did === did)
  const subjects = new Set(known.map(({ subjectId }) => subjectId))
  return subjects.size === 1 ? known[0] : undefined
}

function currentIssuerAuthority(
  state: WorkflowState,
  scope: CurrentAuthorityScope,
): boolean {
  if (scope.authority.kind === 'adopted')
    return scope.authority.organizationDid === scope.resource.sharedDid
  const issuer = issuerIdentity(state, scope.issuerDid)
  return (
    !!issuer &&
    hasPath(
      state,
      issuer,
      scope.spaceUri,
      scope.action === 'edit' ? 'contribute' : 'publish',
    )
  )
}

function delegationOf(state: WorkflowState, reference: Grant | undefined) {
  return state.seed.delegationGrants.find(
    (entry) => !!reference && sameGrant(entry.grant, reference),
  )
}

interface Editor {
  readonly actor: Actor
  readonly delegation: Grant | undefined
  readonly nowMs: number
}

/** Lane 006 decides a delegated action for one placement. */
function delegatedAllows(
  state: WorkflowState,
  editor: Editor,
  resource: ResourceKey,
  placement: Placement,
  action: DelegatedAction,
): boolean {
  const grant = delegationOf(state, editor.delegation)
  const record = parseRecordUri(placement.placementUri)
  const request = {
    representedDid: resource.sharedDid,
    resource,
    collection: record.ok ? record.value.collection : undefined,
    spaceUris: [placement.spaceUri],
    action,
    actor: editor.actor,
    grant: editor.delegation,
    issuerDid: grant?.issuerDid,
    nowMs: editor.nowMs,
  }
  const integration = state.seed.integrations.find(
    (entry) => entry.integrationId === grant?.integrationId,
  )
  return (
    query(seam.allowsDelegatedActionArgs, { request }, (args) =>
      allowsDelegatedAction(args.request, grant, integration, (scope) =>
        query(
          seam.currentAuthorityPortResultSchema,
          currentIssuerAuthority(state, scope),
          (decision) => decision,
        ),
      ),
    ) === true
  )
}

function mayAct(
  state: WorkflowState,
  editor: Editor,
  resource: ResourceKey,
  placement: Placement,
  action: DelegatedAction,
): boolean {
  return editor.actor.kind === 'application'
    ? delegatedAllows(state, editor, resource, placement, action)
    : hasPath(
        state,
        editor.actor,
        placement.spaceUri,
        action === 'edit' ? 'contribute' : 'publish',
      )
}

function attributionOf(
  state: WorkflowState,
  editor: Editor,
  resource: ResourceKey,
): unknown {
  const delegation =
    editor.actor.kind === 'application'
      ? delegationOf(state, editor.delegation)
      : undefined
  return {
    representedDid: resource.sharedDid,
    actor: editor.actor,
    issuerDid: delegation?.issuerDid,
  }
}

/**
 * An editor needs edit authority in every active audience space. Only then can
 * the editor see every audience that receives the edit.
 */
function editorAttribution(
  state: WorkflowState,
  editor: Editor,
  publication: PublicationState,
): Attribution | undefined {
  const { audience, resource } = publication
  const authorized =
    audience.length > 0 &&
    audience.every(({ placement }) =>
      mayAct(state, editor, resource, placement, 'edit'),
    )
  return authorized
    ? query(
        seam.attributionSchema,
        attributionOf(state, editor, resource),
        (attribution) => attribution,
      )
    : undefined
}

function editorId(actor: Actor): string {
  return actor.kind === 'application' ? actor.appId : actor.did
}

function sameEditor(left: Actor, right: Actor): boolean {
  if (left.kind === 'human')
    return (
      right.kind === 'human' &&
      left.did === right.did &&
      left.subjectId === right.subjectId
    )
  return left.kind === right.kind && editorId(left) === editorId(right)
}

function lifecycleDecision(state: WorkflowState, resource: ResourceKey) {
  return query(seam.lifecyclePolicyArgs, { resource }, () =>
    lifecyclePolicy(
      resource,
      lifecycleOf(state, resource),
      tombstonesOf(state, resource.sharedDid),
    ),
  )
}

/** Lane 005 decides for one key. Lane 004 needs the key in the decision. */
function boundLifecycle(state: WorkflowState, resource: ResourceKey) {
  return { resource, ...lifecycleDecision(state, resource) }
}

/** A deleted resource answers like a missing one. */
function isServed(state: WorkflowState, resource: ResourceKey): boolean {
  return boundLifecycle(state, resource).serving === 'eligible'
}

function audienceSnapshot(publication: PublicationState) {
  return {
    resource: publication.resource,
    audienceVersion: publication.audienceVersion,
    grants: publication.audience.map(({ grant }) => grant),
  }
}

function memberReadPaths(
  state: WorkflowState,
  actor: HumanActor,
  publication: PublicationState,
): MemberReadPath[] {
  return publication.audience.flatMap(({ placement, grant }) =>
    currentAccessPaths(
      state.access.groups,
      actor,
      placement.spaceUri,
      'read',
    ).map((path) => ({
      resource: publication.resource,
      subjectId: actor.subjectId,
      spaceUri: placement.spaceUri,
      entitlementId: path.grant.grantId,
      grant,
    })),
  )
}

const spaceGrantRequest = z.object({
  reference: seam.grantSchema,
  operationId: z.string().min(1),
})

/** Record the change and one lane 006 fact for each affected resource. */
function recordSpaceGrant(
  original: WorkflowState,
  next: WorkflowState,
  change: SpaceGrantChange,
): Outcome<SpaceGrantChange> {
  const recorded = withRecords(next, {
    spaceGrantChanges: [...next.records.spaceGrantChanges, change],
  })
  const facts = recorded.publications
    .filter(({ audience }) =>
      audience.some(({ placement }) => placement.spaceUri === change.spaceUri),
    )
    .map(({ resource }) => ({
      actor: change.actor,
      representedDid: resource.sharedDid,
      operationId: change.operationId,
      operation: 'grant-change',
      resource,
      spaceUri: change.spaceUri,
      grant: change.reference,
      result: change.result,
    }))
  return audited(original, recorded, facts, change)
}

function withGroups(
  state: WorkflowState,
  groups: InvitationState['groups'],
): WorkflowState {
  return { ...state, access: { ...state.access, groups } }
}

const grantSpaceAccess = operation(
  seam.humanActorSchema,
  spaceGrantRequest,
  ({ state, actor, request: { reference, operationId } }) =>
    once(state, operationId, () =>
      enter(
        state,
        seam.entitlementDecisionSchema,
        state.environment.authorizeSpaceGrant(actor, reference),
        (decision) =>
          enter(state, seam.addEntitlementArgs, { reference }, (args) => {
            const change = addEntitlement(
              state.access.groups,
              args.reference,
              () => decision,
            )
            if (change.kind !== 'added' || !decision)
              return refused(state, 'denied')
            return recordSpaceGrant(state, withGroups(state, change.state), {
              actor,
              operationId,
              reference,
              spaceUri: decision.spaceUri,
              result: 'added',
            })
          }),
      ),
    ),
)

const withdrawSpaceAccess = operation(
  seam.humanActorSchema,
  spaceGrantRequest,
  ({ state, actor, request: { reference, operationId } }) =>
    once(state, operationId, () =>
      enter(state, seam.withdrawEntitlementArgs, { reference }, (args) => {
        const decided: SpaceEntitlement[] = []
        const change = withdrawEntitlement(
          state.access.groups,
          args.reference,
          (entitlement) => {
            decided.push(entitlement)
            return query(
              seam.withdrawalDecisionSchema,
              state.environment.authorizeGrantWithdrawal(actor, entitlement),
              (decision) => decision,
            )
          },
        )
        const withdrawn = decided.at(0)
        if (change.kind !== 'withdrawn' || !withdrawn)
          return refused(state, 'denied')
        return recordSpaceGrant(state, withGroups(state, change.state), {
          actor,
          operationId,
          reference,
          spaceUri: withdrawn.spaceUri,
          result: 'removed',
        })
      }),
    ),
)

const invitationRequest = z.object({ invitationId: z.string().min(1) })

const inviteMember = operation(
  seam.humanActorSchema,
  z.object({ offer: seam.issueInvitationArgs.shape.offer }),
  ({ state, actor, request, nowMs }) =>
    enter(
      state,
      seam.issueInvitationArgs,
      { inviter: actor, offer: request.offer, nowMs },
      (args) => {
        const change = issueInvitation(
          state.access,
          args.inviter,
          args.offer,
          args.nowMs,
        )
        return change.kind === 'issued'
          ? accepted(
              { ...state, access: change.state },
              args.offer.invitationId,
            )
          : refused(state, 'denied')
      },
    ),
)

const revokeInvitation = operation(
  seam.humanActorSchema,
  invitationRequest,
  ({ state, actor, request }) =>
    enter(
      state,
      seam.revokeInvitationArgs,
      { manager: actor, invitationId: request.invitationId },
      (args) => {
        const change = revokeOffer(
          state.access,
          args.manager,
          args.invitationId,
        )
        return change.kind === 'revoked'
          ? accepted({ ...state, access: change.state }, args.invitationId)
          : refused(state, 'denied')
      },
    ),
)

function otherReviews(
  state: WorkflowState,
  actor: HumanActor,
  invitationId: string,
) {
  return state.records.invitationReviews.filter(
    (entry) =>
      !sameHuman(entry.actor, actor) ||
      entry.preview.invitationId !== invitationId,
  )
}

const previewInvitation = operation(
  seam.humanActorSchema,
  invitationRequest,
  ({ state, actor, request: { invitationId }, nowMs }) =>
    enter(
      state,
      seam.previewInvitationArgs,
      { recipient: actor, invitationId, nowMs },
      (args) => {
        const preview = previewOffer(
          state.access,
          args.recipient,
          args.invitationId,
          args.nowMs,
        )
        if (!preview) return refused<InvitationPreview>(state, 'denied')
        return accepted(
          withRecords(state, {
            invitationReviews: [
              ...otherReviews(state, actor, invitationId),
              { actor, preview },
            ],
          }),
          preview,
        )
      },
    ),
)

const acceptInvitation = operation(
  seam.humanActorSchema,
  invitationRequest,
  ({ state, actor, request: { invitationId }, nowMs }) => {
    const review = state.records.invitationReviews.find(
      (entry) =>
        sameHuman(entry.actor, actor) &&
        entry.preview.invitationId === invitationId,
    )
    if (!review) return refused(state, 'review-required')
    return enter(
      state,
      seam.acceptInvitationArgs,
      { recipient: actor, invitationId, reviewed: review.preview, nowMs },
      (args) => {
        const result = acceptOffer(
          state.access,
          args.recipient,
          args.invitationId,
          args.reviewed,
          args.nowMs,
        )
        if (result.kind !== 'accepted') return refused(state, result.kind)
        return accepted(
          withRecords(
            { ...state, access: result.state },
            { notices: [...state.records.notices, ...result.intents] },
          ),
          result.intents,
        )
      },
    )
  },
)

const leaveGroup = operation(
  seam.humanActorSchema,
  z.object({ groupId: seam.findGroupArgs.shape.groupId }),
  ({ state, actor, request }) =>
    enter(
      state,
      seam.leaveGroupArgs,
      { actor, groupId: request.groupId },
      (args) => {
        const groups = leaveMembership(
          state.access.groups,
          args.actor,
          args.groupId,
        )
        if (groups === state.access.groups) return refused(state, 'unchanged')
        const next = withGroups(state, groups)
        return consumeDeparture(state, next, actor, {
          groupId: args.groupId,
          memberDid: args.actor.did,
        })
      },
    ),
)

const departureSchema = z.object({
  held: z.array(seam.memberReadPathSchema),
  changes: z.array(seam.consumeAccessChangeArgs),
})

/** The paths of one resource that a departure withdraws. */
function departureFrom(
  before: WorkflowState,
  after: WorkflowState,
  actor: HumanActor,
  publication: PublicationState,
) {
  const held = memberReadPaths(before, actor, publication)
  const kept = memberReadPaths(after, actor, publication)
  const changes = held
    .filter(
      (path) =>
        !kept.some(
          (other) =>
            other.entitlementId === path.entitlementId &&
            sameGrant(other.grant, path.grant),
        ),
    )
    .map((withdrawnPath) => ({
      resource: publication.resource,
      current: audienceSnapshot(publication),
      paths: held,
      change: { kind: 'member-departed', withdrawnPath },
    }))
  return { held, changes }
}

function withRemainingAccess(
  state: WorkflowState,
  actor: HumanActor,
  paths: readonly MemberReadPath[],
): WorkflowState {
  return withRecords(state, {
    remainingAccess: [...state.records.remainingAccess, { actor, paths }],
  })
}

/**
 * Lane 005 consumes each withdrawn path against the current audience. A path
 * is no proof of a readable resource, so the caller gets none.
 */
function consumeDeparture(
  before: WorkflowState,
  after: WorkflowState,
  actor: HumanActor,
  departure: Departure,
): Outcome<Departure> {
  return enter(
    before,
    z.array(departureSchema),
    before.publications.map((publication) =>
      departureFrom(before, after, actor, publication),
    ),
    (departures) => {
      const paths = departures.flatMap(({ held, changes }) =>
        changes.reduce<readonly MemberReadPath[]>(
          (remaining, { resource, current, change }) =>
            consumeAccessChange(resource, current, remaining, change).paths,
          held,
        ),
      )
      return accepted(withRemainingAccess(after, actor, paths), departure)
    },
  )
}

const changeMemberRoles = operation(
  seam.humanActorSchema,
  z.object({
    groupId: seam.findGroupArgs.shape.groupId,
    memberDid: z.string().min(1),
    spaceUri: z.string().min(1),
    roles: seam.changeMembershipRolesArgs.shape.roles,
  }),
  ({ state, actor, request }) => {
    const row = state.access.groups.memberships.find(
      (entry) =>
        entry.groupId === request.groupId &&
        entry.member.did === request.memberDid,
    )
    if (!row) return refused(state, 'denied')
    return enter(
      state,
      seam.changeMembershipRolesArgs,
      { ...request, manager: actor, member: row.member },
      (args) => {
        const result = changeMembershipRoles(
          state.access.groups,
          args.manager,
          args.groupId,
          args.member,
          args.spaceUri,
          args.roles,
          // The notice threshold is open, so every change notifies. Lane 002
          // parses the decision.
          () => true,
        )
        // A caller without authority learns nothing about membership.
        if (result.kind !== 'changed')
          return refused(
            state,
            result.kind === 'unchanged' ? result.kind : 'denied',
          )
        return accepted(
          withRecords(withGroups(state, result.state), {
            notices: [...state.records.notices, ...result.intents],
          }),
          result.intents,
        )
      },
    )
  },
)

const viewGroup = operation(
  seam.actorSchema,
  z.object({ groupId: seam.findGroupArgs.shape.groupId }),
  ({ state, actor, request }) =>
    enter(
      state,
      seam.viewGroupArgs,
      { viewer: actor, groupId: request.groupId },
      (args) => {
        const view = viewGroupProfile(
          state.access.groups,
          args.viewer,
          args.groupId,
        )
        return view
          ? accepted<GroupView>(state, view)
          : refused(state, 'missing')
      },
    ),
)

const proposalRequest = z.object({
  repository: seam.repositoryScopeSchema,
  proposalId: z.string().min(1),
  operationId: z.string().min(1),
})

function withGovernance(
  state: WorkflowState,
  previous: KeeperGovernance,
  next: KeeperGovernance,
): WorkflowState {
  return { ...state, governance: replace(state.governance, previous, next) }
}

function keeperFact(
  actor: Actor,
  repository: RepositoryScope,
  operationId: string,
) {
  return {
    actor,
    representedDid: repository.sharedDid,
    operationId,
    operation: 'keeper-approval',
    result: 'recorded',
  }
}

const proposeKeeperAction = operation(
  seam.actorSchema,
  proposalRequest.extend({
    action: seam.criticalActionSchema,
    expiresAtMs: seam.instantSchema,
  }),
  ({ state, actor, request, nowMs }) =>
    once(state, request.operationId, () => {
      const governance = governanceOf(state, request.repository)
      if (!governance) return refused(state, 'denied')
      const intent = {
        proposalId: request.proposalId,
        repository: governance.repository,
        governanceVersion: governance.governanceVersion,
        action: request.action,
      }
      return enter(
        state,
        seam.proposeArgs,
        { intent, actor, nowMs, expiresAtMs: request.expiresAtMs },
        (args) => {
          const result = propose(
            governance,
            args.intent,
            args.actor,
            args.nowMs,
            args.expiresAtMs,
          )
          if (result.kind !== 'applied') return refused(state, result.kind)
          return audited(
            state,
            withGovernance(state, governance, result.state),
            [keeperFact(actor, governance.repository, request.operationId)],
            result.effect,
          )
        },
      )
    }),
)

type ProposalStep = (
  state: KeeperGovernance,
  intent: ProposalIntent,
  actor: Actor,
  nowMs: number,
) => GovernanceResult<GovernanceEvent>

/** The intent of a proposal is the stored one. A proposal ID is never reused. */
function storedProposal(
  state: WorkflowState,
  request: { repository: RepositoryScope; proposalId: string },
) {
  const governance = governanceOf(state, request.repository)
  const proposal = governance?.proposals.find(
    ({ intent }) => intent.proposalId === request.proposalId,
  )
  return governance && proposal
    ? { governance, intent: proposal.intent }
    : undefined
}

type StepFacts = (
  actor: Actor,
  repository: RepositoryScope,
  operationId: string,
) => readonly unknown[]

const approvalFacts: StepFacts = (actor, repository, operationId) => [
  keeperFact(actor, repository, operationId),
]
const noFacts: StepFacts = () => []

function proposalStep(
  step: ProposalStep,
  factsFor: StepFacts,
): Operation<GovernanceEvent> {
  return operation(
    seam.actorSchema,
    proposalRequest,
    ({ state, actor, request, nowMs }) =>
      once(state, request.operationId, () => {
        const stored = storedProposal(state, request)
        if (!stored) return refused(state, 'denied')
        return enter(
          state,
          seam.approveArgs,
          { intent: stored.intent, actor, nowMs },
          (args) => {
            const result = step(
              stored.governance,
              args.intent,
              args.actor,
              args.nowMs,
            )
            if (result.kind !== 'applied') return refused(state, result.kind)
            const next = withGovernance(state, stored.governance, result.state)
            const { repository } = stored.governance
            const facts = factsFor(actor, repository, request.operationId)
            return audited(state, next, facts, result.effect)
          },
        )
      }),
  )
}

const approveKeeperAction = proposalStep(approve, approvalFacts)
const acceptKeeperAppointment = proposalStep(acceptAppointment, noFacts)
const cancelKeeperAction = proposalStep(cancel, noFacts)

function retentionPolicyFor(state: WorkflowState, scope: DeletionScope) {
  return state.seed.retentionPolicies.find((policy) =>
    seam.sameScope(policy.scope, scope),
  )
}

function reviewedRetention(
  state: WorkflowState,
  actor: HumanActor,
  scope: DeletionScope,
) {
  return state.records.retentionReviews.find(
    (entry) =>
      sameHuman(entry.actor, actor) &&
      seam.sameScope(entry.disclosure.policy.scope, scope),
  )?.disclosure
}

function withDeletion(
  state: WorkflowState,
  previous: TombstoneSnapshot | undefined,
  next: TombstoneSnapshot,
): WorkflowState {
  return {
    ...state,
    tombstones: state.tombstones.map((entry) =>
      entry === previous ? next : entry,
    ),
  }
}

/** Lane 005 applies the repository deletion that lane 003 decided. */
function applyRepositoryDeletion(
  original: WorkflowState,
  next: WorkflowState,
  actor: HumanActor,
  intent: ProposalIntent,
  operationId: string,
): Outcome<DeletionRecord> {
  const { sharedDid } = intent.repository
  const scope = { kind: 'repository', sharedDid } as const
  const snapshot = tombstonesOf(original, sharedDid)
  return enter(
    original,
    seam.deleteRepositoryArgs,
    {
      sharedDid,
      decision: {
        kind: 'executed',
        decisionId: intent.proposalId,
        sharedDid,
        action: intent.action,
      },
      reviewed: reviewedRetention(original, actor, scope),
    },
    (args) => {
      const outcome = deleteRepository(
        args.sharedDid,
        args.decision,
        snapshot,
        args.reviewed,
        retentionPolicyFor(original, scope),
      )
      if (outcome.kind !== 'deletion-accepted')
        return refused(original, 'retention-unavailable')
      return audited(
        original,
        withDeletion(next, snapshot, outcome.current),
        [
          {
            actor,
            representedDid: sharedDid,
            operationId,
            operation: 'repository-lifecycle',
            transition: 'delete',
            result: 'applied',
          },
        ],
        outcome.record,
      )
    },
  )
}

const executeKeeperAction = operation(
  seam.humanActorSchema,
  proposalRequest,
  ({ state, actor, request, nowMs }) =>
    once(state, request.operationId, () => {
      const stored = storedProposal(state, request)
      if (!stored || !isKeeper(state, actor, request.repository.sharedDid))
        return refused(state, 'denied')
      return enter(
        state,
        seam.executeArgs,
        { intent: stored.intent, nowMs },
        (args): Outcome => {
          const result = execute(stored.governance, args.intent, args.nowMs)
          if (result.kind !== 'applied') return refused(state, result.kind)
          const next = withGovernance(state, stored.governance, result.state)
          return enter(
            state,
            seam.governanceDecisionSchema,
            result.effect,
            ({ intent }) =>
              intent.action.kind === 'delete-repository'
                ? applyRepositoryDeletion(
                    state,
                    next,
                    actor,
                    intent,
                    request.operationId,
                  )
                : accepted<unknown>(next, result.effect),
          )
        },
      )
    }),
)

function distinctKeeperPair(governance: KeeperGovernance): boolean {
  return governance.directKeepers.some((keeper) =>
    governance.directKeepers.some(
      (other) =>
        other.did !== keeper.did && other.subjectId !== keeper.subjectId,
    ),
  )
}

const restoreKeeper = operation(
  seam.actorSchema,
  z.object({ request: seam.recoveryRequestSchema }),
  ({ state, actor, request: { request } }) =>
    once(state, request.operationId, () => {
      const governance = governanceOf(state, request.repository)
      if (!governance) return refused(state, 'denied')
      return enter(
        state,
        seam.restoreKeeperArgs,
        {
          request,
          actor,
          evidence: state.environment.verifyRecovery(actor, request),
        },
        (args) => {
          const result = restoreNamedKeeper(
            governance,
            args.request,
            args.actor,
            args.evidence,
          )
          if (result.kind !== 'applied') return refused(state, result.kind)
          const next = withRecords(
            withGovernance(state, governance, result.state),
            {
              recoveries: [
                ...state.records.recoveries,
                { actor, restoration: result.effect },
              ],
            },
          )
          return audited(
            state,
            next,
            [
              {
                actor,
                representedDid: governance.repository.sharedDid,
                operationId: request.operationId,
                operation: 'recovery',
                reason: distinctKeeperPair(governance)
                  ? 'keeper-unavailable'
                  : 'quorum-unavailable',
                result: 'approved',
              },
            ],
            result.effect,
          )
        },
      )
    }),
)

const placementRequest = z.object({
  resource: seam.resourceKeySchema,
  placement: seam.placementSchema,
})
const audienceRequest = placementRequest.extend({
  operationId: z.string().min(1),
})

function withPublication(
  state: WorkflowState,
  previous: PublicationState,
  next: PublicationState,
): WorkflowState {
  return {
    ...state,
    publications: replace(state.publications, previous, next),
  }
}

function placementAuthority(
  resource: ResourceKey,
  placement: Placement,
  operationName: 'share' | 'unshare' | 'view-status',
) {
  return { resource, placement, operation: operationName }
}

/** A new grant context. A generation is never reused for a placement. */
function nextAudienceGrant(
  state: WorkflowState,
  publication: PublicationState,
  placement: Placement,
): AudienceGrant {
  const used = publication.intents
    .filter(({ key }) => samePlacement(key.placement, placement))
    .map(({ key }) => key.grant.generation)
  return {
    placement,
    grant: {
      grantId: `audience-${state.records.audienceGrantCount + 1}`,
      generation: Math.max(0, ...used) + 1,
    },
  }
}

function grantFact(
  actor: HumanActor,
  resource: ResourceKey,
  audience: AudienceGrant,
  operationId: string,
  result: 'added' | 'removed',
) {
  return {
    actor,
    representedDid: resource.sharedDid,
    operationId,
    operation: 'grant-change',
    resource,
    spaceUri: audience.placement.spaceUri,
    grant: audience.grant,
    result,
  }
}

const sharePlacement = operation(
  seam.humanActorSchema,
  audienceRequest,
  ({ state, actor, request: { resource, placement, operationId } }) =>
    once(state, operationId, () => {
      const publication = publicationOf(state, resource)
      if (!publication || !mayShare(state, actor, publication, placement))
        return refused(state, 'denied')
      return enter(
        state,
        seam.sharePlacementArgs,
        {
          audience: nextAudienceGrant(state, publication, placement),
          authority: placementAuthority(resource, placement, 'share'),
          lifecycle: boundLifecycle(state, resource),
        },
        (args) => {
          const change = addAudience(
            publication,
            args.audience,
            args.authority,
            args.lifecycle,
          )
          if (!('state' in change)) return refused(state, change.kind)
          const next = withRecords(
            withPublication(state, publication, change.state),
            {
              audienceGrantCount: state.records.audienceGrantCount + 1,
              shares: [
                ...state.records.shares,
                { grant: args.audience.grant, operationId },
              ],
            },
          )
          return audited(
            state,
            next,
            [grantFact(actor, resource, args.audience, operationId, 'added')],
            args.audience,
          )
        },
      )
    }),
)

const unsharePlacement = operation(
  seam.humanActorSchema,
  audienceRequest,
  ({ state, actor, request: { resource, placement, operationId } }) =>
    once(state, operationId, () => {
      const publication = publicationOf(state, resource)
      const active = publication?.audience.find((entry) =>
        samePlacement(entry.placement, placement),
      )
      if (
        !publication ||
        !active ||
        !hasPath(state, actor, placement.spaceUri, 'expand-audience')
      )
        return refused(state, 'denied')
      return enter(
        state,
        seam.unsharePlacementArgs,
        {
          audience: active,
          authority: placementAuthority(resource, placement, 'unshare'),
        },
        (args) => {
          const change = removeAudience(
            publication,
            args.audience,
            args.authority,
          )
          if (!('state' in change)) return refused(state, change.kind)
          return enter(
            state,
            seam.consumeAccessChangeArgs,
            {
              resource,
              current: audienceSnapshot(change.state),
              paths: memberReadPaths(state, actor, publication),
              change: {
                kind: 'grant-revoked',
                resource,
                grant: active.grant,
              },
            },
            (access) => {
              const { paths } = consumeAccessChange(
                access.resource,
                access.current,
                access.paths,
                access.change,
              )
              return audited(
                state,
                withRemainingAccess(
                  withPublication(state, publication, change.state),
                  actor,
                  paths,
                ),
                [grantFact(actor, resource, active, operationId, 'removed')],
                // Other grants of the resource are not the caller's to see.
                { resource, placement },
              )
            },
          )
        },
      )
    }),
)

const delegationField = { delegation: seam.grantSchema.optional() }

const reviewAudience = operation(
  seam.actorSchema,
  z.object({ resource: seam.resourceKeySchema, ...delegationField }),
  ({ state, actor, request: { resource, delegation }, nowMs }) => {
    const publication = publicationOf(state, resource)
    const attribution =
      publication &&
      editorAttribution(state, { actor, delegation, nowMs }, publication)
    if (!publication || !attribution || !isServed(state, resource))
      return refused(state, 'denied')
    return enter(
      state,
      seam.audienceReviewSchema,
      {
        resource,
        attribution,
        audienceVersion: publication.audienceVersion,
        reviewed: publication.audience,
      },
      (review) => {
        const others = state.records.audienceReviews.filter(
          (entry) =>
            !sameResource(entry.resource, resource) ||
            !sameEditor(entry.attribution.actor, actor),
        )
        return accepted(
          withRecords(state, { audienceReviews: [...others, review] }),
          review,
        )
      },
    )
  },
)

const saveEdit = operation(
  seam.actorSchema,
  seam.editDraftSchema.extend({
    resource: seam.resourceKeySchema,
    operationId: z.string().min(1),
    ...delegationField,
  }),
  ({ state, actor, request, nowMs }) =>
    once(state, request.operationId, () => {
      const { resource, delegation, operationId } = request
      const publication = publicationOf(state, resource)
      const attribution =
        publication &&
        editorAttribution(state, { actor, delegation, nowMs }, publication)
      if (!publication || !attribution) return refused(state, 'denied')
      return enter(
        state,
        seam.saveEditArgs,
        {
          draft: request,
          decisions: {
            authority: { resource, attribution },
            lifecycle: boundLifecycle(state, resource),
            review: state.records.audienceReviews.find(
              (entry) =>
                sameResource(entry.resource, resource) &&
                sameEditor(entry.attribution.actor, actor),
            ),
          },
        },
        (args) => {
          const result = saveDraft(publication, args.draft, args.decisions)
          if (result.kind !== 'accepted') return refused(state, result.kind)
          const { revision } = result.state.head
          return audited(
            state,
            withPublication(state, publication, result.state),
            [
              {
                ...attribution,
                operationId,
                operation: 'edit',
                resource,
                revision,
              },
            ],
            revision,
          )
        },
      )
    }),
)

/**
 * Publication facts carry the operation ID of the edit that made the revision.
 * A head that no edit made carries the operation ID of its share. Each audience
 * grant ID is allocated once, so the grant alone names the share.
 */
function correlationOf(state: WorkflowState, key: DeliveryKey) {
  const edits = state.auditFacts.filter(
    (fact) =>
      fact.operation === 'edit' &&
      sameResource(fact.resource, key.resource) &&
      sameRevision(fact.revision, key.revision),
  )
  const shares = state.records.shares.filter(({ grant }) =>
    sameGrant(grant, key.grant),
  )
  return [...edits, ...shares].map(({ operationId }) => operationId).at(0)
}

function attemptNumber(state: WorkflowState, key: DeliveryKey): number {
  const earlier = state.auditFacts.filter(
    (fact) =>
      fact.operation === 'publication' &&
      sameResource(fact.resource, key.resource) &&
      sameRevision(fact.revision, key.revision) &&
      sameAudienceGrant(fact, key),
  )
  return earlier.length + 1
}

const deliverPublication = operation(
  seam.actorSchema,
  z.object({ key: seam.deliveryKeySchema, ...delegationField }),
  ({ state, actor, request: { key, delegation }, nowMs }) => {
    const publication = publicationOf(state, key.resource)
    const editor = { actor, delegation, nowMs }
    const publishes = (placement: Placement) =>
      mayAct(state, editor, key.resource, placement, 'publish')
    // A publisher of an unrelated space learns nothing about the resource.
    if (
      !publication ||
      !publication.audience.some(({ placement }) => publishes(placement)) ||
      !publishes(key.placement)
    )
      return refused(state, 'denied')
    const lifecycle = boundLifecycle(state, key.resource)
    return enter(state, seam.checkDeliveryArgs, { key, lifecycle }, (check) => {
      const eligibility = checkDelivery(publication, check.key, check.lifecycle)
      if (eligibility !== 'ready') return refused(state, eligibility)
      return enter(
        state,
        seam.recordDeliveryArgs,
        {
          key,
          lifecycle,
          outcome: state.environment.attemptDelivery(check.key),
        },
        (args) => {
          // checkDelivery said ready, so the lane records the outcome.
          const result = recordDelivery(
            publication,
            args.key,
            args.outcome,
            args.lifecycle,
          ) as Extract<DeliveryResult, { state: PublicationState }>
          return audited(
            state,
            withPublication(state, publication, result.state),
            [
              {
                ...(attributionOf(state, editor, key.resource) as object),
                ...args.key,
                operationId: correlationOf(state, args.key),
                operation: 'publication',
                attempt: attemptNumber(state, args.key),
                result: result.kind === 'successful' ? 'confirmed' : 'failed',
              },
            ],
            result.kind,
          )
        },
      )
    })
  },
)

const viewPlacementStatus = operation(
  seam.humanActorSchema,
  placementRequest,
  ({ state, actor, request: { resource, placement } }) => {
    const publication = publicationOf(state, resource)
    if (
      !publication ||
      !hasPath(state, actor, placement.spaceUri, 'expand-audience') ||
      !isServed(state, resource)
    )
      return refused(state, 'denied')
    return enter(
      state,
      seam.viewPlacementStatusArgs,
      {
        placement,
        authority: placementAuthority(resource, placement, 'view-status'),
      },
      (args) => {
        const status = viewStatus(publication, args.placement, args.authority)
        return status.length > 0
          ? accepted<readonly PlacementDeliveryStatus[]>(state, status)
          : refused(state, 'denied')
      },
    )
  },
)

function revisionAttachments(
  state: WorkflowState,
  resource: ResourceKey,
  revision: Revision,
) {
  // Only a seeded head has attachments. An edit and a fork carry none.
  const seeded = state.seed.resources.find(
    (entry) =>
      sameResource(entry.resource, resource) &&
      sameRevision(entry.head.revision, revision),
  )
  return seeded?.attachments ?? []
}

function contentCandidates(
  state: WorkflowState,
  publication: PublicationState,
) {
  const { resource, confirmed, revisions } = publication
  return confirmed.flatMap((binding) =>
    revisions
      .filter(({ revision }) => sameRevision(revision, binding.revision))
      .map(({ content }) => ({
        ...binding,
        body: content,
        attachments: revisionAttachments(state, resource, binding.revision),
      })),
  )
}

function readerGrants(
  state: WorkflowState,
  actor: HumanActor,
  publication: PublicationState,
) {
  return publication.audience.filter(({ placement }) =>
    hasPath(state, actor, placement.spaceUri, 'read'),
  )
}

const readPortsSchema = z.object({
  facts: seam.publicationFactsSchema,
  lifecycle: seam.lifecyclePortResultSchema,
  grants: seam.currentGrantsPortResultSchema,
  candidates: seam.candidatesPortResultSchema,
})

/**
 * The lane 001 ports for one reader and one publication. Confirmed facts come
 * only from lane 004 deliveries.
 */
function resolutionInputs(
  state: WorkflowState,
  actor: HumanActor,
  publication: PublicationState,
  confirmed: readonly ConfirmedPublication[],
): ResolutionInputs | undefined {
  const { resource, revisions } = publication
  return query(
    readPortsSchema,
    {
      facts: {
        accepted: revisions.map(({ revision }) => ({ resource, revision })),
        confirmed,
      },
      lifecycle: lifecycleDecision(state, resource),
      grants: readerGrants(state, actor, publication),
      candidates: contentCandidates(state, publication),
    },
    ({ facts, lifecycle, grants, candidates }) => ({
      ...buildPublicationView(facts),
      readLifecycle: () => lifecycle,
      readCurrentGrants: () => grants,
      readCandidates: () => candidates,
    }),
  )
}

/** Run one lane 001 read. Unauthorized and missing give the same answer. */
function read<A extends { readerDid: string }, V>(
  call: { state: WorkflowState; actor: HumanActor },
  resource: ResourceKey,
  schema: z.ZodType<A>,
  args: object,
  use: (inputs: ResolutionInputs, parsed: A) => V | undefined,
): Outcome<V> {
  const { state, actor } = call
  const publication = publicationOf(state, resource)
  const inputs =
    publication &&
    resolutionInputs(state, actor, publication, publication.confirmed)
  const value = query(
    schema,
    { ...args, readerDid: actor.did },
    (parsed) => inputs && use(inputs, parsed),
  )
  return value === undefined
    ? refused(state, 'missing')
    : accepted(state, value)
}

function found<T>(
  result: { kind: 'found'; value: T } | { kind: string },
): T | undefined {
  return 'value' in result ? result.value : undefined
}

const readLatest = operation(
  seam.humanActorSchema,
  z.object({ resource: seam.resourceKeySchema }),
  (call) =>
    read(
      call,
      call.request.resource,
      seam.readLatestRevisionArgs,
      call.request,
      (inputs, args): VisibleRevision | undefined =>
        found(readLatestRevision(inputs, args.readerDid, args.resource)),
    ),
)

const readRevision = operation(
  seam.humanActorSchema,
  z.object({ reference: seam.revisionReferenceSchema }),
  (call) =>
    read(
      call,
      call.request.reference.resource,
      seam.readExactRevisionArgs,
      call.request,
      (inputs, args): VisibleRevision | undefined =>
        found(readExactRevision(inputs, args.readerDid, args.reference)),
    ),
)

const attachmentRequest = z.object({
  reference: seam.revisionReferenceSchema,
  attachmentReference: z.string().min(1),
})

function mediaRead(lane: typeof readAttachmentContent): Operation<string> {
  return operation(seam.humanActorSchema, attachmentRequest, (call) =>
    read(
      call,
      call.request.reference.resource,
      seam.readAttachmentArgs,
      call.request,
      (inputs, args) =>
        found(
          lane(
            inputs,
            args.readerDid,
            args.reference,
            args.attachmentReference,
          ),
        ),
    ),
  )
}

const readAttachment = mediaRead(readAttachmentContent)
const readPreview = mediaRead(readAttachmentPreview)

const readLinked = operation(
  seam.humanActorSchema,
  z.object({ target: seam.revisionReferenceSchema }),
  (call) => {
    const outcome = read(
      call,
      call.request.target.resource,
      seam.readLinkedRevisionArgs,
      call.request,
      (inputs, args) =>
        found(readLinkedRevision(inputs, args.readerDid, args.target)),
    )
    // A link gives one generic warning and no private metadata.
    return outcome.kind === 'accepted'
      ? outcome
      : refused(call.state, 'unavailable-dependency')
  },
)

const resourceRequest = z.object({
  resource: seam.resourceKeySchema,
  operationId: z.string().min(1),
})

function resourceFact(
  actor: HumanActor,
  resource: ResourceKey,
  operationId: string,
  transition: 'archive' | 'restore' | 'delete' | 'fork',
) {
  return {
    actor,
    representedDid: resource.sharedDid,
    operationId,
    operation: 'resource-lifecycle',
    resource,
    transition,
    result: 'applied',
  }
}

/** Archive and restore need a manager role where a placement is active. */
function archiveContext(
  state: WorkflowState,
  actor: HumanActor,
  resource: ResourceKey,
) {
  const publication = publicationOf(state, resource)
  const lifecycle = lifecycleOf(state, resource)
  return publication && lifecycle && managesResource(state, actor, publication)
    ? { publication, lifecycle }
    : undefined
}

function withLifecycle(
  state: WorkflowState,
  previous: ResourceLifecycle,
  next: ResourceLifecycle,
): WorkflowState {
  return { ...state, lifecycles: replace(state.lifecycles, previous, next) }
}

const archivePermission = (resource: ResourceKey) => ({
  resource,
  action: 'manage-archive',
})

const archiveResource = operation(
  seam.humanActorSchema,
  resourceRequest,
  ({ state, actor, request: { resource, operationId } }) =>
    once(state, operationId, () => {
      const context = archiveContext(state, actor, resource)
      if (!context) return refused(state, 'denied')
      return enter(
        state,
        seam.archiveResourceArgs,
        { permission: archivePermission(resource) },
        (args) => {
          const outcome = archive(
            context.lifecycle,
            args.permission,
            tombstonesOf(state, resource.sharedDid),
          )
          if (outcome.kind === 'unchanged') return refused(state, outcome.kind)
          return audited(
            state,
            withLifecycle(state, context.lifecycle, outcome.state),
            [resourceFact(actor, resource, operationId, 'archive')],
            outcome.state,
          )
        },
      )
    }),
)

const restoreArchive = operation(
  seam.humanActorSchema,
  resourceRequest,
  ({ state, actor, request: { resource, operationId } }) =>
    once(state, operationId, () => {
      const context = archiveContext(state, actor, resource)
      if (!context) return refused(state, 'denied')
      return enter(
        state,
        seam.restoreArchiveArgs,
        {
          permission: archivePermission(resource),
          grants: audienceSnapshot(context.publication),
        },
        (args) => {
          const outcome = restoreArchived(
            context.lifecycle,
            args.permission,
            tombstonesOf(state, resource.sharedDid),
            args.grants,
          )
          if (outcome.kind === 'unchanged') return refused(state, outcome.kind)
          return audited(
            state,
            withLifecycle(state, context.lifecycle, outcome.state),
            [resourceFact(actor, resource, operationId, 'restore')],
            outcome.state,
          )
        },
      )
    }),
)

const reviewRetention = operation(
  seam.humanActorSchema,
  z.object({ scope: seam.deletionScopeSchema }),
  ({ state, actor, request: { scope } }) => {
    if (!isKeeper(state, actor, scopeDid(scope)))
      return refused(state, 'denied')
    return enter(state, seam.discloseRetentionArgs, { scope }, (args) => {
      const disclosure = discloseRetention(
        args.scope,
        retentionPolicyFor(state, args.scope),
      )
      if (disclosure.kind !== 'retention-disclosed')
        return refused(state, disclosure.kind)
      const others = state.records.retentionReviews.filter(
        (entry) =>
          !sameHuman(entry.actor, actor) ||
          !seam.sameScope(entry.disclosure.policy.scope, scope),
      )
      return accepted(
        withRecords(state, {
          retentionReviews: [...others, { actor, disclosure }],
        }),
        disclosure,
      )
    })
  },
)

const deleteResource = operation(
  seam.humanActorSchema,
  resourceRequest,
  ({ state, actor, request: { resource, operationId } }) =>
    once(state, operationId, () => {
      if (!isKeeper(state, actor, resource.sharedDid))
        return refused(state, 'denied')
      const scope = { kind: 'resource', resource } as const
      const snapshot = tombstonesOf(state, resource.sharedDid)
      return enter(
        state,
        seam.deleteResourceArgs,
        {
          resource,
          permission: { resource, action: 'delete-resource' },
          reviewed: reviewedRetention(state, actor, scope),
        },
        (args) => {
          const outcome = deleteOneResource(
            args.resource,
            args.permission,
            snapshot,
            args.reviewed,
            retentionPolicyFor(state, scope),
          )
          if (outcome.kind !== 'deletion-accepted')
            return refused(state, outcome.kind)
          return audited(
            state,
            withDeletion(state, snapshot, outcome.current),
            [resourceFact(actor, resource, operationId, 'delete')],
            outcome.record,
          )
        },
      )
    }),
)

const restoreBackup = operation(
  seam.serviceActorSchema,
  seam.restoreCapturedResourceArgs,
  ({ state, request }) => {
    const restored = restoreCapturedResource(
      request.capture,
      tombstonesOf(state, request.capture.resource.sharedDid),
      lifecycleOf(state, request.capture.resource),
    )
    // A replay changes nothing. Current state is the only state it can yield.
    return restored ? accepted(state, restored) : refused(state, 'missing')
  },
)

const requestPrivacy = operation(
  seam.humanActorSchema,
  z.object({ resource: seam.resourceKeySchema }),
  ({ state, actor, request }) =>
    enter(
      state,
      seam.requestPersonalPrivacyArgs,
      { resource: request.resource, subjectId: actor.subjectId },
      (args) => {
        const privacy = requestPersonalPrivacy(args.resource, args.subjectId)
        return accepted(
          withRecords(state, {
            privacyRequests: [...state.records.privacyRequests, privacy],
          }),
          privacy,
        )
      },
    ),
)

type Selection = z.output<typeof seam.forkSourceSchema>['selected']

/** What the actor can read now of one exact revision, found through lane 001. */
function readableSelection(
  state: WorkflowState,
  actor: HumanActor,
  pin: Selection['pin'],
) {
  const publication = publicationOf(state, pin.resource)
  if (!publication) return undefined
  // Lane 001 serves every attachment of a revision that it serves.
  const attachmentIds = revisionAttachments(
    state,
    pin.resource,
    pin.revision,
  ).map(({ reference }) => reference)
  for (const binding of publication.confirmed) {
    const inputs = resolutionInputs(state, actor, publication, [binding])
    const visible = inputs && found(readExactRevision(inputs, actor.did, pin))
    if (!visible) continue
    return {
      confirmed: binding,
      selected: { pin, state: visible.body, attachmentIds },
      readable: {
        ...binding,
        attachmentIds,
        // The actor reads the source now, so the actor can name it.
        sourceAttributionVisible: true,
      },
    }
  }
  return undefined
}

function forkArguments(
  state: WorkflowState,
  actor: HumanActor,
  request: z.output<typeof forkRequest>,
  selection: NonNullable<ReturnType<typeof readableSelection>>,
) {
  const { source, destination, firstToken, attribution } = request
  const { forkPermissions, forkReservations } = state.seed
  return {
    source: {
      lifecycle: lifecycleOf(state, source.resource),
      tombstones: tombstonesOf(state, source.resource.sharedDid),
      selected: selection.selected,
      confirmed: selection.confirmed,
      readable: selection.readable,
      permission: namesFixture(forkPermissions, actor, source.resource)
        ? { resource: source.resource, action: 'fork' }
        : undefined,
    },
    destination: {
      resource: destination,
      firstToken,
      reservation: namesFixture(forkReservations, actor, destination)
        ? { resource: destination, action: 'create-fork' }
        : undefined,
      tombstones: tombstonesOf(state, destination.sharedDid),
    },
    attribution,
  }
}

const forkRequest = z.object({
  source: seam.resourcePinSchema,
  destination: seam.resourceKeySchema,
  firstToken: z.string().min(1),
  attribution: seam.forkResourceArgs.shape.attribution,
  operationId: z.string().min(1),
})

/** Start the destination publication from the fork's own state. */
function publishFork(
  original: WorkflowState,
  actor: HumanActor,
  fork: ForkedResource,
  operationId: string,
): Outcome<ForkedResource> {
  const { resource, revision } = fork.pin
  return enter(
    original,
    seam.startPublicationArgs,
    { resource, head: { revision, content: fork.state } },
    (args) => {
      const next = withRecords(
        {
          ...original,
          publications: [
            ...original.publications,
            startPublication(args.resource, args.head),
          ],
        },
        {
          forks: [
            ...original.records.forks,
            {
              resource,
              privateProvenance: fork.privateProvenance,
              publicAttribution: fork.publicAttribution,
            },
          ],
        },
      )
      return audited(
        original,
        next,
        [resourceFact(actor, resource, operationId, 'fork')],
        fork,
      )
    },
  )
}

const forkResource = operation(
  seam.humanActorSchema,
  forkRequest,
  ({ state, actor, request }) =>
    once(state, request.operationId, () => {
      const reserved = state.seed.forkDestinations.some(({ resource }) =>
        sameResource(resource, request.destination),
      )
      const selection = readableSelection(state, actor, request.source)
      // A destination is accepted only while it has no publication.
      if (!selection || !reserved || publicationOf(state, request.destination))
        return refused(state, 'denied')
      return enter(
        state,
        seam.forkResourceArgs,
        forkArguments(state, actor, request, selection),
        (args) => {
          const { source, destination } = args
          // The lane requires each key. An absent value supplies no authority.
          const fork = createFork(
            {
              ...source,
              tombstones: source.tombstones,
              confirmed: source.confirmed,
              readable: source.readable,
              permission: source.permission,
            },
            {
              ...destination,
              reservation: destination.reservation,
              tombstones: destination.tombstones,
            },
            args.attribution,
          )
          return fork.kind === 'fork-created'
            ? publishFork(state, actor, fork, request.operationId)
            : refused(state, 'denied')
        },
      )
    }),
)

const changeRepositoryHost = operation(
  seam.humanActorSchema,
  z.object({ sharedDid: z.string().min(1) }),
  ({ state, actor, request: { sharedDid } }) => {
    const head = state.repositoryHeads.find(
      (entry) => entry.sharedDid === sharedDid,
    )
    if (!head || !isKeeper(state, actor, sharedDid))
      return refused(state, 'denied')
    return enter(
      state,
      seam.changeRepositoryHostArgs,
      { handover: state.environment.readHostHandover(sharedDid) },
      (args) => {
        const outcome = changeHost(head, args.handover)
        if (outcome.kind !== 'host-changed') return refused(state, 'unchanged')
        const { writableHost, generation } = outcome.head
        return accepted(
          {
            ...state,
            repositoryHeads: replace(state.repositoryHeads, head, outcome.head),
          },
          // A keeper holds no content right, so the pins stay inside.
          { sharedDid, writableHost, generation },
        )
      },
    )
  },
)

const assessSuccession = operation(
  seam.humanActorSchema,
  z.object({
    original: seam.resourcePinSchema,
    destination: seam.resourceKeySchema,
  }),
  ({ state, actor, request }) => {
    if (!isKeeper(state, actor, request.original.resource.sharedDid))
      return refused(state, 'denied')
    // No lane creates a succession acceptance, so none is ever supplied.
    return enter(
      state,
      seam.assessSuccessionArgs,
      { ...request, evidence: {} },
      (args) =>
        accepted<SuccessionOutcome>(
          state,
          assessLaneSuccession(args.original, args.destination, args.evidence),
        ),
    )
  },
)

function auditScopes(
  state: WorkflowState,
  actor: HumanActor,
): AuditReadScope[] {
  const dids = [
    ...new Set([
      ...state.governance.map(({ repository }) => repository.sharedDid),
      ...state.publications.map(({ resource }) => resource.sharedDid),
    ]),
  ]
  const spaces = [
    ...new Set(
      state.access.groups.activeGrants.map(({ spaceUri }) => spaceUri),
    ),
  ].filter((spaceUri) => managesSpace(state, actor, spaceUri))
  return [
    ...dids
      .filter((did) => isKeeper(state, actor, did))
      .map((representedDid) => ({
        representedDid,
        kind: 'keeper' as const,
      })),
    ...dids.flatMap((representedDid) =>
      spaces.map((spaceUri) => ({
        representedDid,
        kind: 'space-manager' as const,
        spaceUri,
      })),
    ),
    ...state.publications
      .filter((publication) => managesResource(state, actor, publication))
      .map(({ resource }) => ({
        representedDid: resource.sharedDid,
        kind: 'resource-manager' as const,
        resource,
      })),
  ]
}

const readAudit = operation(
  seam.humanActorSchema,
  z.object({}),
  ({ state, actor }) =>
    enter(
      state,
      seam.viewAuditArgs,
      { scopes: auditScopes(state, actor) },
      ({ scopes }) =>
        scopes.length > 0
          ? accepted<readonly AuditFact[]>(
              state,
              viewAudit(state.auditFacts, scopes),
            )
          : refused(state, 'denied'),
    ),
)

/** The tested entry point. Each operation is one user-level action. */
export const workflowOperations = {
  grantSpaceAccess,
  withdrawSpaceAccess,
  inviteMember,
  revokeInvitation,
  previewInvitation,
  acceptInvitation,
  leaveGroup,
  changeMemberRoles,
  viewGroup,
  proposeKeeperAction,
  approveKeeperAction,
  acceptKeeperAppointment,
  cancelKeeperAction,
  executeKeeperAction,
  restoreKeeper,
  sharePlacement,
  unsharePlacement,
  reviewAudience,
  saveEdit,
  deliverPublication,
  viewPlacementStatus,
  readLatest,
  readRevision,
  readAttachment,
  readPreview,
  readLinked,
  archiveResource,
  restoreArchive,
  reviewRetention,
  deleteResource,
  restoreBackup,
  requestPrivacy,
  forkResource,
  changeRepositoryHost,
  assessSuccession,
  readAudit,
}

export type WorkflowOperationName = keyof typeof workflowOperations

export type WorkflowStart =
  | { readonly kind: 'started'; readonly state: WorkflowState }
  | { readonly kind: 'refused'; readonly reason: seam.SeedRefusalReason }

/** Admit the seed once. Only operations change the state after that. */
export function startWorkflow(
  seed: unknown,
  environment: Environment,
): WorkflowStart {
  const admission = seam.admitSeed(seed)
  if (admission.kind === 'refused') return admission
  const admitted = admission.seed
  return {
    kind: 'started',
    state: {
      environment,
      seed: admitted,
      access: {
        groups: {
          ...emptyGroupState(),
          groups: admitted.groups,
          memberships: admitted.memberships,
        },
        invitations: [],
      },
      governance: admitted.governance,
      // The seed schema holds the same shapes that startPublication takes.
      publications: admitted.resources.map(({ resource, head }) =>
        startPublication(resource, head),
      ),
      lifecycles: admitted.lifecycles,
      tombstones: admitted.tombstones,
      repositoryHeads: admitted.repositoryHeads,
      auditFacts: [],
      records: {
        invitationReviews: [],
        audienceReviews: [],
        retentionReviews: [],
        operationIds: [],
        audienceGrantCount: 0,
        spaceGrantChanges: [],
        notices: [],
        recoveries: [],
        forks: [],
        privacyRequests: [],
        shares: [],
        remainingAccess: [],
      },
    },
  }
}
