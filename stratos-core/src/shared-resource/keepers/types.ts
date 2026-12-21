export interface HumanActor {
  readonly kind: 'human'
  readonly did: string
  readonly subjectId: string
}

export type GovernanceActor =
  | HumanActor
  | { readonly kind: 'application'; readonly appId: string }
  | { readonly kind: 'service'; readonly did: string }

export interface RepositoryScope {
  readonly sharedDid: string
  readonly repositoryDid: string
}

export type CriticalAction =
  | { readonly kind: 'appoint-keeper'; readonly targetDid: string }
  | { readonly kind: 'remove-keeper'; readonly targetDid: string }
  | { readonly kind: 'transfer-stewardship'; readonly targetDid: string }
  | { readonly kind: 'delete-repository' }

export interface ProposalIntent {
  readonly proposalId: string
  readonly repository: RepositoryScope
  readonly governanceVersion: number
  readonly action: CriticalAction
}

export interface KeeperProposal {
  readonly intent: ProposalIntent
  readonly expiresAtMs: number
  readonly proposer: HumanActor
  readonly approver?: HumanActor
  readonly acceptance?: HumanActor
  readonly status: 'pending' | 'cancelled' | 'executed'
}

export interface RecoveryMandate {
  readonly mandateId: string
  readonly keeper: HumanActor
  readonly operatorAssistance: 'enabled' | 'disabled'
}

export interface KeeperGovernance {
  readonly repository: RepositoryScope
  readonly governanceVersion: number
  readonly phase: 'initial-bootstrap' | 'ordinary'
  readonly maxProposalLifetimeMs: number
  readonly directKeepers: readonly HumanActor[]
  readonly proposals: readonly KeeperProposal[]
  readonly recoveryMandates: readonly RecoveryMandate[]
}

export interface CompletedGovernanceDecision {
  readonly kind: 'governance-executed'
  readonly intent: ProposalIntent
}

export interface GovernanceEvent {
  readonly kind:
    | 'governance-proposed'
    | 'governance-approved'
    | 'appointment-accepted'
    | 'governance-cancelled'
  readonly intent: ProposalIntent
}

export interface NoGovernanceEffect {
  readonly kind: 'denied' | 'policy-decision-required'
  readonly state: KeeperGovernance
}

export type GovernanceResult<Effect> =
  | NoGovernanceEffect
  | {
      readonly kind: 'applied'
      readonly state: KeeperGovernance
      readonly effect: Effect
    }

export function sameRepository(
  left: RepositoryScope,
  right: RepositoryScope,
): boolean {
  return (
    left.sharedDid === right.sharedDid &&
    left.repositoryDid === right.repositoryDid
  )
}

export function projectRepository(
  repository: RepositoryScope,
): RepositoryScope {
  return {
    sharedDid: repository.sharedDid,
    repositoryDid: repository.repositoryDid,
  }
}

export function projectHuman(actor: HumanActor): HumanActor {
  return { kind: 'human', did: actor.did, subjectId: actor.subjectId }
}

export function sameHuman(left: HumanActor, right: HumanActor): boolean {
  return left.did === right.did && left.subjectId === right.subjectId
}
