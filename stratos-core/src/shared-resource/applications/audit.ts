import { StratosError } from '../../shared/errors.js'
import { formatSpaceUri, parseRecordUri } from '../../spaces/domain.js'
import {
  isPositiveSafeInteger,
  sameResource,
  type Actor,
  type ApplicationActor,
  type Grant,
  type Placement,
  type ResourceKey,
  type Revision,
} from './types.js'

interface NonApplicationAuditActor {
  kind: 'human' | 'service'
  did: string
}

type AuditAttribution<NonApplicationActor> =
  | { actor: ApplicationActor; issuerDid: string }
  | { actor: NonApplicationActor; issuerDid?: never }

interface AuditContext {
  representedDid: string
  operationId: string
}

type AuditOutcome =
  | { operation: 'edit'; resource: ResourceKey; revision: Revision }
  | {
      operation: 'publication'
      resource: ResourceKey
      revision: Revision
      placement: Placement
      grant: Grant
      attempt: number
      result: 'confirmed' | 'failed' | 'withheld'
    }
  | {
      operation: 'grant-change'
      resource: ResourceKey
      spaceUri: string
      grant: Grant
      result: 'added' | 'removed'
    }
  | {
      operation: 'keeper-approval'
      result: 'recorded' | 'denied'
    }
  | {
      operation: 'recovery'
      reason: 'keeper-unavailable' | 'quorum-unavailable'
      result: 'approved' | 'denied'
    }
  | {
      operation: 'repository-lifecycle'
      transition: 'depart' | 'delete'
      result: 'applied' | 'denied'
    }
  | {
      operation: 'resource-lifecycle'
      resource: ResourceKey
      transition: 'archive' | 'restore' | 'delete' | 'fork'
      result: 'applied' | 'denied'
    }

export type AuditInput = AuditContext &
  AuditOutcome &
  AuditAttribution<Exclude<Actor, ApplicationActor>>

export type AuditFact = AuditContext &
  AuditOutcome &
  AuditAttribution<NonApplicationAuditActor>

export class InvalidAuditFactError extends StratosError {
  constructor() {
    super(
      'Audit fact has an inconsistent scope or invalid tuple',
      'InvalidAuditFact',
    )
  }
}

export type AuditReadScope = { representedDid: string } & (
  | { kind: 'keeper' }
  | { kind: 'space-manager'; spaceUri: string }
  | { kind: 'resource-manager'; resource: ResourceKey }
)

function copyAttribution(
  fact: AuditAttribution<NonApplicationAuditActor>,
): AuditAttribution<NonApplicationAuditActor> {
  if (fact.issuerDid !== undefined) {
    return {
      actor: { kind: fact.actor.kind, appId: fact.actor.appId },
      issuerDid: fact.issuerDid,
    }
  }
  return { actor: { kind: fact.actor.kind, did: fact.actor.did } }
}

function copyResource({ sharedDid, resourceId }: ResourceKey): ResourceKey {
  return { sharedDid, resourceId }
}

function copyRevision({ token, ordinal }: Revision): Revision {
  return { token, ordinal }
}

function copyGrant({ grantId, generation }: Grant): Grant {
  return { grantId, generation }
}

function copyFact(fact: AuditFact): AuditFact {
  const context = {
    ...copyAttribution(fact),
    representedDid: fact.representedDid,
    operationId: fact.operationId,
  }
  switch (fact.operation) {
    case 'edit':
      return {
        ...context,
        operation: fact.operation,
        resource: copyResource(fact.resource),
        revision: copyRevision(fact.revision),
      }
    case 'publication':
      return {
        ...context,
        operation: fact.operation,
        resource: copyResource(fact.resource),
        revision: copyRevision(fact.revision),
        placement: {
          spaceUri: fact.placement.spaceUri,
          placementUri: fact.placement.placementUri,
        },
        grant: copyGrant(fact.grant),
        attempt: fact.attempt,
        result: fact.result,
      }
    case 'grant-change':
      return {
        ...context,
        operation: fact.operation,
        resource: copyResource(fact.resource),
        spaceUri: fact.spaceUri,
        grant: copyGrant(fact.grant),
        result: fact.result,
      }
    case 'keeper-approval':
      return { ...context, operation: fact.operation, result: fact.result }
    case 'recovery':
      return {
        ...context,
        operation: fact.operation,
        reason: fact.reason,
        result: fact.result,
      }
    case 'repository-lifecycle':
      return {
        ...context,
        operation: fact.operation,
        transition: fact.transition,
        result: fact.result,
      }
    case 'resource-lifecycle':
      return {
        ...context,
        operation: fact.operation,
        resource: copyResource(fact.resource),
        transition: fact.transition,
        result: fact.result,
      }
  }
}

// Each publication fact describes one placement attempt for the original edit's revision.
export function createAuditFact(input: AuditInput): AuditFact {
  if (!isValidAuditFact(input)) throw new InvalidAuditFactError()
  return copyFact(input)
}

function hasConsistentPlacement(placement: Placement): boolean {
  const record = parseRecordUri(placement.placementUri)
  if (!record.ok) return false
  const space = formatSpaceUri(record.value)
  return space.ok && space.value === placement.spaceUri
}

function isValidAuditFact(fact: AuditFact): boolean {
  if (
    fact.actor.kind === 'application'
      ? typeof fact.issuerDid !== 'string'
      : fact.issuerDid !== undefined
  )
    return false

  switch (fact.operation) {
    case 'edit':
      return (
        fact.resource.sharedDid === fact.representedDid &&
        isPositiveSafeInteger(fact.revision.ordinal)
      )
    case 'publication':
      return (
        fact.resource.sharedDid === fact.representedDid &&
        isPositiveSafeInteger(fact.revision.ordinal) &&
        isPositiveSafeInteger(fact.grant.generation) &&
        hasConsistentPlacement(fact.placement)
      )
    case 'grant-change':
      return (
        fact.resource.sharedDid === fact.representedDid &&
        isPositiveSafeInteger(fact.grant.generation)
      )
    case 'resource-lifecycle':
      return fact.resource.sharedDid === fact.representedDid
    case 'keeper-approval':
    case 'recovery':
    case 'repository-lifecycle':
      return true
  }
}

function canReadFact(scope: AuditReadScope, fact: AuditFact): boolean {
  if (scope.representedDid !== fact.representedDid) return false

  switch (fact.operation) {
    case 'edit':
    case 'resource-lifecycle':
      return (
        scope.kind === 'resource-manager' &&
        sameResource(scope.resource, fact.resource)
      )
    case 'publication':
      return (
        scope.kind === 'space-manager' &&
        scope.spaceUri === fact.placement.spaceUri
      )
    case 'grant-change':
      return scope.kind === 'space-manager' && scope.spaceUri === fact.spaceUri
    case 'keeper-approval':
    case 'recovery':
    case 'repository-lifecycle':
      return scope.kind === 'keeper'
  }
}

// Scopes come from current audit authority. Content and other read rights do not supply a scope.
export function viewAudit(
  facts: readonly AuditFact[],
  scopes: readonly AuditReadScope[],
): AuditFact[] {
  return facts
    .filter(
      (fact) =>
        isValidAuditFact(fact) &&
        scopes.some((scope) => canReadFact(scope, fact)),
    )
    .map(copyFact)
}
