import {
  projectHuman,
  projectRepository,
  sameHuman,
  sameRepository,
  type CompletedGovernanceDecision,
  type CriticalAction,
  type GovernanceActor,
  type GovernanceEvent,
  type GovernanceResult,
  type HumanActor,
  type KeeperGovernance,
  type KeeperProposal,
  type ProposalIntent,
} from './types.js'

function isDirectKeeper(
  state: KeeperGovernance,
  actor: GovernanceActor,
): actor is HumanActor {
  return (
    actor.kind === 'human' &&
    state.directKeepers.some((keeper) => sameHuman(keeper, actor))
  )
}

function distinctHumans(left: HumanActor, right: HumanActor): boolean {
  return left.did !== right.did && left.subjectId !== right.subjectId
}

function incomingKeeper(
  state: KeeperGovernance,
  actor: GovernanceActor,
  action: CriticalAction,
): actor is HumanActor {
  return (
    action.kind === 'appoint-keeper' &&
    actor.kind === 'human' &&
    actor.did === action.targetDid &&
    state.directKeepers.every((keeper) => distinctHumans(keeper, actor))
  )
}

function currentContext(
  state: KeeperGovernance,
  intent: ProposalIntent,
): boolean {
  return (
    sameRepository(state.repository, intent.repository) &&
    state.governanceVersion === intent.governanceVersion
  )
}

function sameAction(left: CriticalAction, right: CriticalAction): boolean {
  if (left.kind === 'delete-repository' || right.kind === 'delete-repository') {
    return left.kind === right.kind
  }
  return left.kind === right.kind && left.targetDid === right.targetDid
}

function pendingProposal(
  state: KeeperGovernance,
  intent: ProposalIntent,
  nowMs: number,
): KeeperProposal | undefined {
  if (!currentContext(state, intent) || !Number.isSafeInteger(nowMs))
    return undefined

  return state.proposals.find(
    (proposal) =>
      proposal.intent.proposalId === intent.proposalId &&
      proposal.status === 'pending' &&
      proposal.intent.governanceVersion === intent.governanceVersion &&
      sameRepository(proposal.intent.repository, intent.repository) &&
      sameAction(proposal.intent.action, intent.action) &&
      nowMs < proposal.expiresAtMs,
  )
}

function projectIntent(intent: ProposalIntent): ProposalIntent {
  const { action } = intent
  return {
    proposalId: intent.proposalId,
    repository: projectRepository(intent.repository),
    governanceVersion: intent.governanceVersion,
    action:
      action.kind === 'delete-repository'
        ? { kind: action.kind }
        : { kind: action.kind, targetDid: action.targetDid },
  }
}

function recordEvent(
  state: KeeperGovernance,
  proposal: KeeperProposal,
  kind: GovernanceEvent['kind'],
): GovernanceResult<GovernanceEvent> {
  const otherProposals = state.proposals.filter(
    ({ intent }) => intent.proposalId !== proposal.intent.proposalId,
  )
  return {
    kind: 'applied',
    state: { ...state, proposals: [...otherProposals, proposal] },
    effect: { kind, intent: projectIntent(proposal.intent) },
  }
}

// Actor values come from the authenticated caller boundary.
export function propose(
  state: KeeperGovernance,
  intent: ProposalIntent,
  actor: GovernanceActor,
  nowMs: number,
  expiresAtMs: number,
): GovernanceResult<GovernanceEvent> {
  if (!currentContext(state, intent) || !isDirectKeeper(state, actor))
    return { kind: 'denied', state }
  if (
    !Number.isSafeInteger(nowMs) ||
    !Number.isSafeInteger(expiresAtMs) ||
    !Number.isSafeInteger(state.maxProposalLifetimeMs) ||
    expiresAtMs <= nowMs ||
    expiresAtMs - nowMs > state.maxProposalLifetimeMs
  ) {
    return { kind: 'denied', state }
  }
  if (
    state.proposals.some(
      (proposal) => proposal.intent.proposalId === intent.proposalId,
    )
  ) {
    return { kind: 'denied', state }
  }
  if (
    state.phase === 'initial-bootstrap' &&
    (state.directKeepers.length !== 1 ||
      intent.action.kind !== 'appoint-keeper' ||
      intent.action.targetDid === actor.did)
  ) {
    return { kind: 'denied', state }
  }

  const proposal: KeeperProposal = {
    intent: projectIntent(intent),
    proposer: projectHuman(actor),
    expiresAtMs,
    status: 'pending',
  }
  return recordEvent(state, proposal, 'governance-proposed')
}

export function approve(
  state: KeeperGovernance,
  intent: ProposalIntent,
  actor: GovernanceActor,
  nowMs: number,
): GovernanceResult<GovernanceEvent> {
  const proposal = pendingProposal(state, intent, nowMs)
  if (
    !proposal ||
    proposal.approver ||
    state.phase !== 'ordinary' ||
    !isDirectKeeper(state, actor) ||
    !distinctHumans(actor, proposal.proposer)
  ) {
    return { kind: 'denied', state }
  }
  return recordEvent(
    state,
    { ...proposal, approver: projectHuman(actor) },
    'governance-approved',
  )
}

export function acceptAppointment(
  state: KeeperGovernance,
  intent: ProposalIntent,
  actor: GovernanceActor,
  nowMs: number,
): GovernanceResult<GovernanceEvent> {
  const proposal = pendingProposal(state, intent, nowMs)
  if (
    !proposal ||
    proposal.acceptance ||
    !incomingKeeper(state, actor, proposal.intent.action)
  ) {
    return { kind: 'denied', state }
  }
  return recordEvent(
    state,
    { ...proposal, acceptance: projectHuman(actor) },
    'appointment-accepted',
  )
}

export function cancel(
  state: KeeperGovernance,
  intent: ProposalIntent,
  actor: GovernanceActor,
  nowMs: number,
): GovernanceResult<GovernanceEvent> {
  const proposal = pendingProposal(state, intent, nowMs)
  if (
    !proposal ||
    !isDirectKeeper(state, actor) ||
    !sameHuman(actor, proposal.proposer)
  ) {
    return { kind: 'denied', state }
  }
  return recordEvent(
    state,
    { ...proposal, status: 'cancelled' },
    'governance-cancelled',
  )
}

function hasQuorum(state: KeeperGovernance, proposal: KeeperProposal): boolean {
  if (!isDirectKeeper(state, proposal.proposer)) return false
  if (state.phase === 'initial-bootstrap') {
    return (
      state.directKeepers.length === 1 &&
      proposal.intent.action.kind === 'appoint-keeper'
    )
  }

  const { approver } = proposal
  return (
    !!approver &&
    isDirectKeeper(state, approver) &&
    distinctHumans(approver, proposal.proposer)
  )
}

export function execute(
  state: KeeperGovernance,
  intent: ProposalIntent,
  nowMs: number,
): GovernanceResult<CompletedGovernanceDecision> {
  const proposal = pendingProposal(state, intent, nowMs)
  if (!proposal || !hasQuorum(state, proposal)) return { kind: 'denied', state }

  const { action } = proposal.intent
  const governanceVersion = state.governanceVersion + 1
  if (!Number.isSafeInteger(governanceVersion)) return { kind: 'denied', state }

  let directKeepers = state.directKeepers
  if (action.kind === 'appoint-keeper') {
    if (
      !proposal.acceptance ||
      !incomingKeeper(state, proposal.acceptance, action)
    ) {
      return { kind: 'denied', state }
    }
    directKeepers = [...directKeepers, proposal.acceptance]
  }
  if (action.kind === 'remove-keeper') {
    directKeepers = directKeepers.filter(({ did }) => did !== action.targetDid)
    if (directKeepers.length === state.directKeepers.length)
      return { kind: 'denied', state }
    // The minimum keeper count is an open policy decision.
    const canFormQuorum = directKeepers.some((keeper) =>
      directKeepers.some((other) => distinctHumans(keeper, other)),
    )
    if (!canFormQuorum) {
      return { kind: 'policy-decision-required', state }
    }
  }

  return {
    kind: 'applied',
    state: {
      ...state,
      phase: 'ordinary',
      governanceVersion,
      directKeepers,
      proposals: state.proposals.map((entry) =>
        entry === proposal ? { ...entry, status: 'executed' } : entry,
      ),
    },
    effect: {
      kind: 'governance-executed',
      intent: projectIntent(proposal.intent),
    },
  }
}
