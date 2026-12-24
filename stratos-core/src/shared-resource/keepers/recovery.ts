import {
  projectHuman,
  projectRepository,
  sameHuman,
  sameRepository,
  type GovernanceActor,
  type GovernanceResult,
  type HumanActor,
  type KeeperGovernance,
  type RepositoryScope,
} from './types.js'

export type RecoveryReason = 'access-lost' | 'identity-compromised'

export interface RecoveryRequest {
  readonly operationId: string
  readonly repository: RepositoryScope
  readonly targetDid: string
  readonly reason?: RecoveryReason
}

// A verifier supplies this value after checking the evidence for the named mandate.
export interface VerifiedRecoveryEvidence {
  readonly kind: 'designated' | 'operator-assisted'
  readonly mandateId: string
  readonly repository: RepositoryScope
  readonly governanceVersion: number
  readonly targetDid: string
  readonly presenter: HumanActor
}

export interface KeeperRestoration {
  readonly audit: {
    readonly kind: 'keeper-restored'
    readonly operationId: string
    readonly repository: RepositoryScope
    readonly method: VerifiedRecoveryEvidence['kind']
    readonly reason: RecoveryReason
  }
  readonly notification: {
    readonly kind: 'keeper-restored'
    readonly operationId: string
    readonly repository: RepositoryScope
    readonly recipientDid: string
  }
}

function matchesRecoveryContext(
  state: KeeperGovernance,
  request: RecoveryRequest,
  evidence: VerifiedRecoveryEvidence,
): boolean {
  return (
    state.phase === 'ordinary' &&
    sameRepository(state.repository, request.repository) &&
    sameRepository(evidence.repository, request.repository) &&
    evidence.governanceVersion === state.governanceVersion &&
    evidence.targetDid === request.targetDid
  )
}

export function restoreKeeper(
  state: KeeperGovernance,
  request: RecoveryRequest,
  actor: GovernanceActor,
  evidence: VerifiedRecoveryEvidence | undefined,
): GovernanceResult<KeeperRestoration> {
  const { reason } = request
  if (
    !evidence ||
    actor.kind !== 'human' ||
    !sameHuman(actor, evidence.presenter) ||
    (reason !== 'access-lost' && reason !== 'identity-compromised') ||
    request.operationId === '' ||
    !matchesRecoveryContext(state, request, evidence)
  ) {
    return { kind: 'denied', state }
  }

  const matchingMandates = state.recoveryMandates.filter(
    ({ mandateId }) => mandateId === evidence.mandateId,
  )
  if (matchingMandates.length !== 1) return { kind: 'denied', state }

  const [mandate] = matchingMandates
  if (
    mandate.keeper.did !== request.targetDid ||
    (evidence.kind === 'operator-assisted' &&
      mandate.operatorAssistance !== 'enabled') ||
    state.directKeepers.some(({ did }) => did === request.targetDid)
  ) {
    return { kind: 'denied', state }
  }

  const governanceVersion = state.governanceVersion + 1
  if (!Number.isSafeInteger(governanceVersion)) return { kind: 'denied', state }
  const repository = projectRepository(state.repository)

  return {
    kind: 'applied',
    state: {
      ...state,
      governanceVersion,
      directKeepers: [...state.directKeepers, projectHuman(mandate.keeper)],
    },
    effect: {
      audit: {
        kind: 'keeper-restored',
        operationId: request.operationId,
        repository,
        method: evidence.kind,
        reason,
      },
      notification: {
        kind: 'keeper-restored',
        operationId: request.operationId,
        repository,
        recipientDid: mandate.keeper.did,
      },
    },
  }
}
